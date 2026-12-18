import { bindAgy, isAgy, readAgy, type AgyBinding } from './agy'
import { branches, identity, type TreeSource, type TreeContext, type Origin } from './tree'
import { settled } from './links'
import { cleanUserPrompt } from './prompts'
import type { Branch } from './protocol'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { grokFile } from './grok'
import { dirname, join, posix, win32 } from 'node:path'
import { readTitles, readItems } from './titles'
import type { OrcaWorkerApi, Disposable } from 'orca/worker'
import { locate, locateGrok, providerRoot, readDelta } from './reader'
import type { Cursor } from './reader'
import type { SessionSnapshot, WorkspaceSnapshot, Milestone, MilestoneStatus, HistoryTurn, SnapshotPart } from './protocol'

interface Agent {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId?: string | null
  task?: { title: string } | null
}

interface Context {
  workspaceId?: string
  displayName: string
  branch: string
  terminals: { id: string }[]
}

const family=(name:string|null)=>isAgy(name??'')?'antigravity':name?.toLowerCase().match(/claude|codex|grok/)?.[0]||''

export function sessionsFor(ctx: Context, agents: Agent[]) {
  const rows = new Map<string, Agent>()
  if (!ctx.workspaceId) return rows
  const terminals = new Set(ctx.terminals.map(t => t.id))
  const bound = new Set(agents.filter(a => a.sessionId).map(a => a.terminalId))
  for (const agent of agents) {
    const { terminalId, sessionId } = agent
    if (terminalId && !terminals.has(terminalId)) continue
    if (!sessionId && (!terminalId || bound.has(terminalId))) continue
    // Agent aliases share a provider directory. Titles, activity and focus are not identities.
    const provider = isAgy(agent.agent??'')?'antigravity':providerRoot('', agent.agent ?? '') ?? agent.agent?.toLowerCase()
    const key = JSON.stringify(sessionId ? [ctx.workspaceId, provider, sessionId] :
      [ctx.workspaceId, 'terminal', terminalId, null])
    const prior = rows.get(key)
    if (!prior || prior.stateStartedAt < agent.stateStartedAt) rows.set(key, agent)
  }
  return rows
}

interface Entry {
  agy?:AgyBinding
  items?: {stamp:string; until:number; rows:Milestone[]}
  ordinal: number
  origin?: Origin
  pages?: Map<number,TreeSource>
  historyKey?: string
  cursor?: Cursor
  watcher?: fs.FSWatcher
  finalRead?: number
  snapshot?: SessionSnapshot
  failures: number
  retryAt: number
  due: number
}

function fallback(snapshot: SessionSnapshot, agent: Agent, cursor?: Cursor) {
  const turn = cursor?.parser.turn
  const title = snapshot.promptTitle || snapshot.taskTitle ||
    (agent.state === 'working' ? '正在执行当前会话任务' : '当前会话任务')
  const status: MilestoneStatus = agent.state === 'working' ? 'active' :
    agent.state === 'done' ? 'done' : 'blocked'
  const start = turn?.startedAt ?? (status !== 'done' && agent.stateStartedAt || undefined)
  snapshot.unplanned = true
  if (!snapshot.promptTitle && !snapshot.taskTitle) snapshot.implicitTask = true
  snapshot.milestones = [{
    id: 'current_task', title, status,
    ...(snapshot.homeChat && !snapshot.promptTitle && !cleanUserPrompt(agent.task?.title) ? {homeChat:true} : {}),
    ...(start ? { startedAt: start } : {}),
    ...(start && status === 'done' && agent.stateStartedAt >= start ? { endedAt: agent.stateStartedAt } : {}),
    ...(turn?.tokens ? { tokens: turn.tokens } : {}),
    subtasks: []
  }]
  if (status!=='done') snapshot.action=turn?.action
}

let dispose: (() => void) | undefined
export function deactivate() {
  dispose?.()
  dispose = undefined
}

export default function activate(orca: OrcaWorkerApi) {
  return start(orca, os.homedir())
}

// Orca passes its active userData root to a trusted worker, including isolated
// profiles. Never look in a different profile if an explicit root is invalid.
export function orcaDataDir(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  const windows = platform === 'win32'
  if (!windows && platform !== 'darwin' && platform !== 'linux') return
  const path = windows ? win32 : posix
  const absolute = (value: string) => !value.includes('\0') && (windows
    ? /^[A-Za-z]:[\\/]/.test(value) : path.isAbsolute(value))
  const override = env.ORCA_USER_DATA_PATH
  if (override !== undefined) {
    if (!absolute(override)) return
    const dir = path.normalize(override)
    return dir === path.parse(dir).root ? undefined : dir
  }
  if (!absolute(home)) return
  if (windows) {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming')
    return absolute(appData) ? path.join(appData, 'orca') : undefined
  }
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'orca')
  const config = env.XDG_CONFIG_HOME
  return path.join(config && absolute(config) ? config : path.join(home, '.config'), 'orca')
}

const runtime = { readDelta, watch: fs.watch, setTimeout, clearTimeout, now: Date.now }
export function start(orca: OrcaWorkerApi, home: string, io: typeof runtime & { locate?: typeof locate; metadataDir?: string } = runtime) {
  deactivate()
  // hrtime shares the host monotonic clock across worker process restarts.
  const epoch = process.hrtime.bigint().toString()
  let generation = 0
  let sequence = 0
  let workspace: string | null = null
  let ordinal = 0
  let revision = 0
  const metadataDir = io.metadataDir ?? (home === os.homedir()
    ? orcaDataDir(home, process.platform, process.env) : undefined)
  let titles = new Map<string,string>()
  let homeChats = new Set<string>()
  let chats=new Map<string,string>()
  let titleStamp = ''
  let checkTitlesAt = 0
  let signature = ''
  let needsDelivery = false
  let closed = false
  let paused = false
  let attached = false
  let busy = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let preview: ReturnType<typeof setTimeout> | undefined
  const entries = new Map<string, Entry>()
  const childEntries=new Map<string,Entry>()
  let nested=new Set<string>()
  const changed = new Set<string>()
  const subscriptions: Disposable[] = []

  function clearTimers() {
    io.clearTimeout(timer)
    io.clearTimeout(debounce)
    io.clearTimeout(preview)
    timer = debounce = preview = undefined
  }

  function remove(key: string) {
    const entry = entries.get(key)
    entries.delete(key)
    changed.delete(key)
    entry?.watcher?.close()
  }

  function prune(keep:Set<string>) {
    for (const [key,entry] of childEntries) if (!keep.has(key)) {
      childEntries.delete(key)
      changed.delete(key)
      entry.watcher?.close()
    }
  }

  function reset() {
    prune(new Set())
    nested.clear()
    chats.clear()
    for (const key of entries.keys()) remove(key)
    ordinal = 0
    workspace = null
    titles.clear()
    homeChats.clear()
    titleStamp = ''
    signature = ''
  }

  function schedule() {
    if (paused || closed || busy || debounce || !changed.size) return
    debounce = io.setTimeout(() => {
      debounce = undefined
      void refresh(false, undefined, true)
    }, 180)
  }

  function listen(key: string, entry: Entry, next?: Cursor) {
    if (!next || next.file !== entry.cursor?.file || next.identity !== entry.cursor?.identity) {
      entry.watcher?.close()
      entry.watcher = undefined
    }
    if (!next || entry.watcher || next.file.endsWith('agent-session-domain.db')) return
    try {
      const database=!!next.prompts
      const w = io.watch(database?dirname(next.file):next.file, (_,name) => {
        if (database && name && name!=='session.sqlite' && name!=='session.sqlite-wal') return
        if ((entries.get(key)??childEntries.get(key)) !== entry || entry.watcher !== w) return
        changed.add(key)
        schedule()
      })
      entry.watcher = w
      const clear = () => { if (entry.watcher === w) entry.watcher = undefined }
      w.on('error', () => { clear(); w.close() })
      w.on('close', clear)
    } catch { /* The bounded fallback timer also retries watch setup. */ }
  }

  function describe(key: string, entry: Entry, agent: Agent, label: string, cursor?: Cursor) {
    const parsed = cursor?.parser.result()
    const snapshot: SessionSnapshot = {
      sessionKey: key, ordinal: entry.ordinal,
      turnNumber:(cursor?.parser.history?.number??0)+1,tokens:cursor?.parser.turn.tokens,
      promptTitle: cursor?.parser.displayPrompt, previousCount: cursor?.parser.history?.number ?? 0,
      historyKey: entry.historyKey,
      ...cursor?.parser.modelInfo(agent.agent ?? ''),
      agentName: agent.agent, agentState: agent.state,
      sessionTitle: cleanUserPrompt(agent.title) || null,
      ...(homeChats.has(key) ? {homeChat:true} : {}),
      taskTitle: cleanUserPrompt(agent.task?.title) || cleanUserPrompt(agent.title) || null,
      sourceLabel: parsed?.sourceLabel ?? label,
      milestones: parsed?.milestones ?? []
    }
    if (parsed && entry.agy && agent.state!=='done') snapshot.action=cursor?.parser.turn.action
    if (!parsed) fallback(snapshot, agent, cursor)
    return snapshot
  }

  function treeContext(source:TreeSource,valid:()=>boolean,keep:Set<string>,hidden:Set<string>,watch:boolean):TreeContext {
    return {home,base:metadataDir,valid,nested:hidden,count:0,seen:new Set([identity(source.origin)]),
      async cursor(edge) {
        const file=edge.agyRoot?join(edge.agyRoot.dir,'brain',edge.id):edge.file!
        const top=Array.from(entries.values()).find(e=>e.cursor?.file===file && e.origin && identity(e.origin)===identity(edge))
        if (top && !edge.side) return top.cursor
        const key='child:'+JSON.stringify([file,edge.side,edge.parentThread])
        keep.add(key)
        let child=childEntries.get(key)
        if (!child && watch) {
          child={ordinal:0,due:0,retryAt:0,failures:0}
          childEntries.set(key,child)
        }
        const finished=!!edge.link.grokCall && (edge.parentEnded || settled(edge.link.state))
        if (child && finished && child.finalRead===Infinity) return child.cursor
        if (child?.finalRead && !finished) { child.finalRead=undefined; child.due=0 }
        if (child && !changed.has(key) && child.due>io.now() && !(child.watcher && (finished || settled(edge.link.state)))) return child.cursor
        if (watch) changed.delete(key)
        let next:Cursor|undefined
        try {
          next=edge.agyRoot ? await readAgy({id:edge.id,roots:[edge.agyRoot],parent:edge.parentThread},child?.cursor,valid)
            : await io.readDelta(file,child?.cursor,valid,undefined,undefined,edge.side)
        } catch { /* summary only */ }
        if (!valid()) return
        if (watch && child && child===childEntries.get(key)) {
          // Recheck once after the receipt so a delayed WAL commit can land.
          if (finished) child.finalRead=child.finalRead==null?io.now()+4000:Infinity
          listen(key,child,finished || settled(edge.link.state)?undefined:next)
          child.cursor=next
          child.due=child.finalRead??(io.now()+(settled(edge.link.state)?20000:4000))
        }
        return next
      }}
  }

  // Seek only completed user turns in the current file generation. New appends share its index.
  async function history(input: {sessionKey: string; historyKey: string; from: number; limit?: number}, signal?: AbortSignal) {
    const entry = entries.get(input.sessionKey)
    const cursor = entry?.cursor
    if (entry && input.from===0 && input.historyKey===entry.historyKey) {
      entry.pages=undefined
      changed.add(input.sessionKey)
      schedule()
      return []
    }
    if (!entry || !cursor || !Number.isSafeInteger(input.from) || input.from < 1) return null
    const valid = () => !closed && !paused && !signal?.aborted && entries.get(input.sessionKey) === entry &&
      entry.historyKey === input.historyKey && entry.cursor?.parser.lineage === cursor.parser.lineage
    let range = cursor.parser.history
    while (range && range.number > input.from) range = range.previous
    if (!valid() || range?.number !== input.from) return null
    const limit = Math.min(6, Math.max(1, input.limit ?? 6))
    const page: HistoryTurn[] = []
    const pages=entry.pages??=new Map<number,TreeSource>()
    let size = 0
    try {
      while (range && page.length < limit && valid()) {
        const slice={...range,identity:cursor.identity,modified:cursor.modified,prompts:cursor.prompts}
        const binding=entry.agy && workspace ? await bindAgy(home,metadataDir,workspace,entry.agy.id):undefined
        if (entry.agy && (!binding || binding.chat!==entry.agy.chat)) return null
        const result = binding ? await readAgy(binding,undefined,valid,slice):
          await io.readDelta(cursor.file, undefined, valid, undefined,slice)
        if (!result || !valid()) return null
        const parsed = result.parser.result()
        const items=!parsed && metadataDir && entry.origin?.chat && !result.parser.worker &&
          (!cursor.parser.thread || cursor.parser.thread===entry.origin.id) ?
          await readItems(metadataDir,entry.origin.chat,result.parser.links):[]
        if (!valid()) return null
        const turn: HistoryTurn = {
          number: range.number, title: items.length===1?items[0].title:result.parser.displayPrompt || '未命名任务',
          ...(entry.origin?.provider==='codex'?range.model:result.parser.modelInfo(entry.origin?.provider??'')),
          sourceLabel: parsed?.sourceLabel ?? (items.length?'Orca 事项':'未拆分计划'),
          action: parsed && !binding?undefined:result.parser.turn.action,
          milestones: parsed?.milestones ?? [], tokens: result.parser.turn.tokens
        }
        if (items.length) {
          turn.itemStatuses=items.map(({title,status})=>({title,status}))
          const label={active:'进行中',done:'已完成',pending:'待办',blocked:'等待中',cancelled:'已取消',failed:'失败',skipped:'已跳过'}
          turn.sourceLabel='Orca 事项 · '+items.map(m=>(items.length>1?m.title+' ':'')+label[m.status]).join('、')
        }
        if (items.length!==1 && !result.parser.displayPrompt) turn.untitled=true
        if (entry.origin && result.parser.links.nodes.size && pages===entry.pages) {
          const source={origin:{...entry.origin,file:cursor.file,agyRoot:cursor.agyRoot,dispatch:result.parser.worker?.dispatch},
            refs:Array.from(result.parser.links.nodes.values()),milestones:turn.milestones}
          Object.assign(turn,await branches(treeContext(source,valid,new Set(),new Set(),false),source))
          if (!valid() || pages!==entry.pages) return null
          pages.set(turn.number,source)
          changed.add(input.sessionKey)
          schedule()
        }
        // Large trees arrive in the sequenced snapshot channel. Keep the history reply below IPC limits.
        if (turn.children && Buffer.byteLength(JSON.stringify(turn))>220000) {
          turn.children=[]
          turn.childTokens=undefined
        }
        size += Buffer.byteLength(JSON.stringify(turn))
        if (size > 220000 && page.length) break
        page.push(turn)
        range = range.previous
      }
    } catch { return null }
    return valid() ? page : null
  }

  async function refresh(force = false, signal?: AbortSignal, incremental = false): Promise<WorkspaceSnapshot | SnapshotPart | null> {
    if (closed || paused) return null
    needsDelivery ||= force
    const request = ++generation
    const current = () => !closed && !paused && request === generation
    const valid = () => current() && !signal?.aborted
    busy = true
    clearTimers()
    let ctx: Context | null = null
    let agents: Agent[] = []
    let failed = false
    try {
      ctx = await orca.host.call('workspace.readContext')
      if (valid() && workspace !== (ctx?.workspaceId ?? null)) {
        const hadSessions = entries.size > 0
        reset()
        workspace = ctx?.workspaceId ?? null
        if (hadSessions && workspace) {
          orca.panels.post('milestone.updated', { epoch, seq: ++sequence, updatedAt: io.now(),
            workspaceId: workspace, workspaceName: ctx?.displayName || '', branch: ctx?.branch || '',
            message: '正在读取当前工作区…', sessions: [] })
        }
      }
      if (valid() && ctx?.workspaceId) {
        if (orca.api && orca.api.minor < 10) throw Error('Host API 1.10 required')
        const result = await orca.host.call('agents.list', { workspaceId: ctx.workspaceId })
        agents = result.agents ?? []
      }
    } catch { failed = true }
    if (!valid()) return cancel()
    const rows = ctx ? sessionsFor(ctx, agents) : new Map<string, Agent>()
    for (const key of entries.keys()) if (!rows.has(key)) remove(key)
    for (const key of rows.keys()) {
      if (!entries.has(key)) entries.set(key, { ordinal: ++ordinal, failures: 0, retryAt: 0, due: 0 })
    }

    if (metadataDir && workspace && rows.size) {
      const bindings = Array.from(rows, ([key,a]) => ({ key, id:a.sessionId || '',
        provider:a.agent?.toLowerCase().match(/claude|codex|grok/)?.[0] || '' })).filter(b=>b.id && b.provider)
      const stamp = JSON.stringify(bindings.map(b=>b.key).sort())
      if (force || stamp !== titleStamp || io.now() >= checkTitlesAt) {
        const fresh=new Map<string,string>()
        const homes = new Set<string>()
        const resolved = await readTitles(metadataDir,workspace,bindings,fresh,homes)
        if (!valid()) return cancel()
        chats=fresh
        titles = resolved
        homeChats = homes
        titleStamp = stamp
        checkTitlesAt = io.now() + 15000
      }
    } else {
      chats.clear()
      titles.clear()
      homeChats.clear()
      titleStamp = ''
    }
    for (const [key, agent] of rows) {
      if (isAgy(agent.agent??'')) {
        const entry=entries.get(key)!
        const binding=workspace && agent.sessionId ? await bindAgy(home,metadataDir,workspace,agent.sessionId):undefined
        if (!valid()) return cancel()
        if (JSON.stringify(entry.agy)!==JSON.stringify(binding)) {
          changed.add(key)
          entry.retryAt=0
          entry.snapshot=undefined
          entry.pages=undefined
          listen(key,entry)
          entry.cursor=undefined
          entry.historyKey=undefined
        }
        entry.agy=binding
        titles.delete(key)
        chats.delete(key)
        if (binding?.chat) chats.set(key,binding.chat)
        if (binding?.name) titles.set(key,binding.name)
      }
      const title = cleanUserPrompt(titles.get(key)) || cleanUserPrompt(agent.title) || cleanUserPrompt(agent.task?.title) ||
        (agent.agent || 'AI') + ' · ' + (agent.sessionId?.slice(-6) || '#' + entries.get(key)!.ordinal)
      const taskTitle=cleanUserPrompt(agent.task?.title)
      rows.set(key, {...agent, task:taskTitle?{title:taskTitle}:null,title:title.slice(0,512)})
      const entry=entries.get(key)!
      if (entry.origin?.chat!==chats.get(key)) {
        entry.items=undefined
        entry.pages=undefined
        entry.snapshot=undefined
        entry.historyKey=entry.cursor ? epoch+':'+ ++revision:undefined
        changed.add(key)
      }
      entry.origin={id:agent.sessionId||'',chat:chats.get(key),
        provider:family(agent.agent)}
    }

    function publish() {
      const suppressed=new Set<string>()
      for(const [key,e] of entries) if (e.origin && nested.has(identity(e.origin))) suppressed.add(key)
      if (suppressed.size===entries.size) suppressed.clear()
      const snapshot: WorkspaceSnapshot = {
        epoch, seq: ++sequence, updatedAt: io.now(),
        workspaceId: ctx?.workspaceId ?? null, workspaceName: ctx?.displayName || '',
        branch: ctx?.branch || '',
        ...(failed ? { message: '暂时无法读取工作区 · 等待重试' } : {}),
        sessions: Array.from(entries, ([key, entry]) => entry.snapshot ??
          describe(key, entry, rows.get(key)!, '正在读取会话记录…')).filter(s=>!suppressed.has(s.sessionKey))
      }
      const sig = JSON.stringify({ ...snapshot, updatedAt: 0, seq: 0 })
      if (needsDelivery || sig !== signature) {
        needsDelivery = false
        signature = sig
        // The worker bridge caps a post at 256 KiB. Never split the logical generation.
        if (Buffer.byteLength(sig) > 230000) {
          const json = JSON.stringify(snapshot)
          const parts = Math.ceil(json.length / 36000)
          let part: SnapshotPart | undefined
          for (let index = 0; index < parts; index++) {
            part = {epoch, seq: snapshot.seq, index, parts, data: json.slice(index * 36000, (index + 1) * 36000)}
            orca.panels.post('milestone.updated', part)
          }
          return part!
        }
        orca.panels.post('milestone.updated', snapshot)
      }
      return snapshot
    }

    // Remove old workspaces before slow file discovery; show ready siblings during long reads.
    let streaming = false
    if (rows.size > 1) preview = io.setTimeout(() => {
      if (valid() && !Array.from(entries.values()).some(e=>e.cursor?.parser.links.nodes.size)) { streaming = true; publish() }
    }, 200)
    const queue = entries.entries()
    async function consume() {
      while (valid()) {
        const item = queue.next()
        if (item.done) return
        const [key, entry] = item.value
        const agent = rows.get(key)!
        const id = agent.sessionId
        const root = id && providerRoot(home, agent.agent ?? '')
        if (incremental && entry.snapshot && !changed.has(key) && entry.due > io.now() &&
          entry.snapshot.agentState === agent.state && entry.snapshot.sessionTitle === agent.title &&
          !!entry.snapshot.homeChat === homeChats.has(key) &&
          entry.snapshot.taskTitle === (agent.task?.title || agent.title)) continue
        changed.delete(key)
        let next: Cursor | undefined
        let snapshot: SessionSnapshot | undefined
        if ((entry.agy || root) && id && (force || io.now() >= entry.retryAt)) {
          try {
            if (entry.agy) {
              next=await readAgy(entry.agy,entry.cursor,valid)
              if (!next?.parser.turn.promptTitle) next=undefined
            }
            const daemonFile=entry.origin?.provider==='grok'?await grokFile(home,id):undefined
            if (daemonFile && valid()) {
              try { next=await io.readDelta(daemonFile,entry.cursor,valid) } catch { /* Try the bound JSONL. */ }
            }
            if (root && !next && valid()) {
              const file=(!entry.cursor?.prompts && entry.cursor?.file) ||
                (entry.origin?.provider==='grok' && !io.locate
                  ? await locateGrok(home,id,valid)
                  : await (io.locate ?? locate)(root,id,valid))
              if (file && valid()) next=await io.readDelta(file,entry.cursor,valid)
            }
            if (entry.origin?.provider==='codex' && next?.parser.thread && next.parser.thread!==id) next=undefined
            if (next) {
              snapshot=describe(key,entry,agent,'当前任务 · 未拆分计划',next)
              const p=next.parser, chat=entry.origin?.chat
              if (metadataDir && chat && !p.worker && snapshot.unplanned && p.turn.promptTitle &&
                  (!p.thread || p.thread===id) && (p.links.items.size || p.links.nodes.size)) {
                const stamp=JSON.stringify([chat,...p.links.items,...Array.from(p.links.nodes.values(),n=>[n.id,n.taskId])])
                if (force || entry.items?.stamp!==stamp || io.now()>=entry.items.until) {
                  const rows=await readItems(metadataDir,chat,p.links)
                  if (!valid()) return
                  entry.items={stamp,until:io.now()+15000,rows}
                }
                const items=entry.items.rows
                if (items.length) {
                  snapshot.sourceLabel='Orca 事项'
                  snapshot.milestones=items.map(m=>({...m}))
                  if (items.length===1) {
                    const m=snapshot.milestones[0]
                    snapshot.promptTitle=m.title
                    m.tokens=p.turn.tokens
                    if (m.status==='active' && agent.state!=='done') m.startedAt=p.turn.startedAt
                  }
                  if (items.every(m=>m.status==='cancelled'||m.status==='done')) snapshot.action=undefined
                }
              }
            }
          } catch { next = undefined }
        }
        if (!valid()) return
        const now = io.now()
        if ((root || entry.agy) && !next) {
          if (now >= entry.retryAt) {
            entry.failures = Math.min(5, entry.failures + 1)
            entry.retryAt = now + Math.min(30000, 1000 * 2 ** entry.failures)
          }
        } else entry.failures = entry.retryAt = 0
        listen(key, entry, next)
        if (entry.cursor?.parser.lineage !== next?.parser.lineage) {
          entry.historyKey = next ? epoch + ':' + ++revision : undefined
          entry.pages=undefined
        }
        if (snapshot) snapshot.historyKey = entry.historyKey
        entry.cursor = next
        entry.snapshot = snapshot ?? describe(key, entry, agent,
          root ? '会话记录暂不可用 · 等待重试' : '当前任务 · 暂无可读记录')
        entry.due = entry.retryAt || now + (agent.state === 'working' ? 4000 : 20000)
        if (streaming && !Array.from(entries.values()).some(e=>e.cursor?.parser.links.nodes.size)) publish()
      }
    }
    await Promise.all(Array.from({length: Math.min(entries.size, 4)}, consume))
    if (!valid()) return cancel()
    io.clearTimeout(preview)
    preview = undefined
    const keep=new Set<string>()
    const hidden=new Set<string>()
    let tracking=false
    // Resolve coordinators first, so a listed worker cannot recursively hide its own parent.
    const ordered=Array.from(entries.values()).sort((a,b)=>
      Number(!!a.cursor?.parser.worker)-Number(!!b.cursor?.parser.worker))
    for (const entry of ordered) {
      if (entry.origin && hidden.has(identity(entry.origin))) continue
      const p=entry.cursor?.parser
      const snap=entry.snapshot
      if (!p || !snap || !entry.origin) continue
      const origin={...entry.origin,file:entry.cursor?.file,agyRoot:entry.cursor?.agyRoot,dispatch:p.worker?.dispatch}
      const resolve=async(source:TreeSource) => {
        const result=await branches(treeContext(source,valid,keep,hidden,true),source)
        const live=(branch:Branch):boolean=>!!branch.children?.some(n=>!settled(n.state)||live(n))
        if (!source.parentEnded || source.origin.provider!=='grok') tracking ||= live(result)
        return result
      }
      const branch=p.links.nodes.size?await resolve({origin,parentEnded:snap.agentState==='done',refs:Array.from(p.links.nodes.values()),milestones:snap.milestones}):{}
      if (!valid()) return cancel()
      let historyUpdates:Record<number,Branch>|undefined
      const pages=entry.pages
      if (pages?.size) {
        historyUpdates={}
        for(const [n,source] of pages) {
          if (entry.pages!==pages) break
          historyUpdates[n]=await resolve({...source,parentEnded:true,origin:{...origin,dispatch:source.origin.dispatch}})
          if (!valid()) return cancel()
        }
      }
      entry.snapshot={...snap,children:branch.children,childTokens:branch.childTokens,historyUpdates}
    }
    prune(keep)
    nested=hidden
    busy = false
    let delay = failed ? 2000 : tracking ? 4000 : 20000
    for (const child of childEntries.values()) if (child.finalRead) delay=Math.min(delay,child.finalRead-io.now())
    for (const entry of entries.values()) delay = Math.min(delay, entry.due - io.now())
    timer = io.setTimeout(() => {
      if (!current()) return
      if (attached) void refresh(false, undefined, true)
      else { clearTimers(); reset() }
    }, Math.max(1000, delay))
    schedule()
    return publish()

    function cancel() {
      if (current()) {
        busy = false
        clearTimers()
        timer = io.setTimeout(() => { if (current()) void refresh() }, 2000)
      }
      return null
    }
  }

  subscriptions.push(
    orca.panels.handle('milestone.history', (input, context) => history(input, context?.signal)),
    orca.panels.handle('milestone.health', () => ({ ready: !closed, api: orca.api.minor })),
    orca.panels.handle('milestone.load', (_, context) => {
      if (closed) return null
      attached = true
      paused = false
      return refresh(true, context?.signal)
    }),
    orca.panels.handle('milestone.pause', () => {
      attached = false
      paused = true
      generation++
      clearTimers()
      reset()
      return true
    }),
    orca.commands.register('refresh', async () => { await refresh(true) }),
    orca.events.on('workspace.changed', async () => { checkTitlesAt = 0; await refresh() }),
    orca.events.on('agent.status.changed', async () => { await refresh() })
  )
  dispose = () => {
    closed = true
    generation++
    clearTimers()
    reset()
    for (const sub of subscriptions) sub?.dispose()
  }
}
