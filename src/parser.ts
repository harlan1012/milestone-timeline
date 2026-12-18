import { Links, orcaArgs, safeId } from './links'
import { cleanUserPrompt, workerPrompt } from './prompts'
export { cleanUserPrompt } from './prompts'
import type { Milestone, MilestoneStatus, Subtask, SubtaskStatus } from './protocol'

export interface ParsedProgress {
  sourceLabel: string
  milestones: Milestone[]
}

export interface CurrentTurnFallback {
  promptTitle: string | null
  startedAt?: number
  latestTool?: string
  action?: string
  tokens?: number
}

// Only fixed labels cross the bridge. Do not evaluate scripts or inspect their embedded text.
export function actionLabel(name:string, input:unknown):string {
  const tool=name.split(/\.|__/).pop()!.toLowerCase()
  if (/^(read|read_file|readfile|view_file)$/.test(tool)) return '读取文件'
  if (/^(grep|glob|search_code|codebase_search|search_files)$/.test(tool)) return '搜索代码'
  if (/^(edit|write|multiedit|apply_patch|write_file|edit_file)$/.test(tool)) return '修改文件'
  if (/^(wait|wait_agent|wait_for_subagent|taskoutput|get_task_output)$/.test(tool)) return '等待子任务'
  if (/^(spawn_agent|spawn_subagent|task|agent)$/.test(tool)) return '派发子任务'
  if (tool==='run_command') return actionLabel('exec', object(input)?input.CommandLine:input)
  if (tool==='invoke_subagent') return '派发子任务'
  if (tool==='manage_subagents') return '管理子任务'
  if (tool==='search_web') return '搜索网页'
  if (tool==='list_dir') return '查看目录'
  if (tool==='ask_question') return '请求确认'
  if (tool==='update_focus') return '更新当前任务'
  if (/^(update_steps|update_plan|todowrite)$/.test(tool)) return '更新计划'
  if (tool==='run_tests') return '运行测试'
  if (!/^(exec|exec_command|shell_command|bash|powershell|run_terminal_cmd|shell)$/.test(tool)) return '调用工具'
  let data=input
  if (typeof data==='string' && data.trimStart().startsWith('{')) {
    try { data=JSON.parse(data) } catch { return '执行命令' }
  }
  const raw=object(data)?data.cmd??data.command:data
  if (typeof raw!=='string') return '执行命令'
  const cmd=raw.trim()
  const args=orcaArgs(cmd)
  if (args) {
    if (/^plugin\s+test(?:\s|$)/i.test(args)) return '运行测试'
    if (/^orchestration\s+(?:worker-start|dispatch)(?:\s|$)/i.test(args)) return '派发子任务'
    if (/^orchestration\s+check\s/i.test(args) && /\s--wait(?:\s|=|$)/i.test(args)) return '等待子任务'
  }
  if (/[\r\n;&|]/.test(cmd)) return '执行命令'
  if (/^(?:get-content|cat|more|head|tail)\s/i.test(cmd)) return '读取文件'
  if (/^(?:rg|grep|select-string|git\s+grep)\s/i.test(cmd)) return '搜索代码'
  if (/^(?:set-content|add-content|apply_patch)\s/i.test(cmd)) return '修改文件'
  if (/^(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?test|node\s+--test|(?:python3?|py)\s+-m\s+pytest|pytest|vitest|jest|(?:go|cargo|dotnet)\s+test)(?:\s|$)/i.test(cmd)) return '运行测试'
  if (/^gh\s+(?:repo|release)\s+view(?:\s|$)/i.test(cmd)) return '检查发布状态'
  return '执行命令'
}

interface RawTodo {
  key: string
  title: string
  status: SubtaskStatus | 'failed' | 'skipped' | 'cancelled'
  startedAt?: number
  endedAt?: number
  tokens?: number
}

function readTimestamp(record: unknown): number | null {
  if (!record || typeof record !== 'object') return null
  const raw = (record as Record<string, unknown>).timestamp
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    return Number.isNaN(parsed) ? null : parsed
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 1e11) return raw
  return null
}

function rollupSpan(
  items: Array<{ startedAt?: number; endedAt?: number; status: string; tokens?: number }>
): { startedAt?: number; endedAt?: number; tokens?: number } {
  let startedAt: number | undefined
  let endedAt: number | undefined
  let tokens = 0
  let allDone = items.length > 0
  for (const item of items) {
    if (item.startedAt != null) {
      startedAt = startedAt == null ? item.startedAt : Math.min(startedAt, item.startedAt)
    }
    if (item.status !== 'done') allDone = false
    if (item.endedAt != null) {
      endedAt = endedAt == null ? item.endedAt : Math.max(endedAt, item.endedAt)
    }
    if (typeof item.tokens === 'number' && item.tokens > 0) {
      tokens += item.tokens
    }
  }
  return {
    ...(startedAt != null ? { startedAt } : {}),
    ...(allDone && endedAt != null ? { endedAt } : {}),
    ...(tokens > 0 ? { tokens } : {})
  }
}

function normalizeStatus(raw: unknown): SubtaskStatus {
  const s = typeof raw === 'string' ? raw.toLowerCase().trim() : ''
  if (s === 'completed' || s === 'done' || s === 'finished') return 'done'
  if (s === 'in_progress' || s === 'in-progress' || s === 'active' || s === 'running') {
    return 'active'
  }
  return 'pending'
}

function deriveMilestoneStatus(subtasks: Subtask[], fallback: MilestoneStatus = 'pending'): MilestoneStatus {
  if (subtasks.length === 0) return fallback
  if (subtasks.every((s) => s.status === 'done')) return 'done'
  if (subtasks.some((s) => s.status === 'active')) return 'active'
  if (subtasks.some((s) => s.status === 'done')) return 'active'
  return 'pending'
}

function todosToMilestones(todos: RawTodo[]): Milestone[] {
  const milestones: Milestone[] = []
  const groupMap = new Map<string, Milestone>()

  for (let i = 0; i < todos.length; i++) {
    const t = todos[i]
    const match = t.title.match(
      /^(?:\[([^\]]+)\]|(Phase\s*\d+|M\d+|阶段\s*[一二三四五六七八九十\d]+)\s*[:：\-])\s*(.+)$/i
    )
    if (match && (t.status==='active' || t.status==='pending' || t.status==='done')) {
      const groupName = (match[1] || match[2]).trim()
      const subTitle = match[3].trim()
      let group = groupMap.get(groupName)
      if (!group) {
        group = {
          id: `ms_${milestones.length}`,
          title: groupName,
          status: 'pending',
          subtasks: []
        }
        groupMap.set(groupName, group)
        milestones.push(group)
      }
      group.subtasks.push({
        id: t.key,
        title: subTitle,
        status: t.status,
        ...(t.startedAt != null ? { startedAt: t.startedAt } : {}),
        ...(t.endedAt != null ? { endedAt: t.endedAt } : {}),
        ...(t.tokens && t.tokens > 0 ? { tokens: t.tokens } : {})
      })
    } else {
      milestones.push({
        id: t.key,
        title: t.title,
        status: t.status,
        subtasks: [],
        ...(t.startedAt != null ? { startedAt: t.startedAt } : {}),
        ...(t.endedAt != null ? { endedAt: t.endedAt } : {}),
        ...(t.tokens && t.tokens > 0 ? { tokens: t.tokens } : {})
      })
    }
  }

  for (const m of milestones) {
    if (m.subtasks.length > 0) {
      m.status = deriveMilestoneStatus(m.subtasks)
      const span = rollupSpan(m.subtasks)
      if (span.startedAt != null) m.startedAt = span.startedAt
      if (span.endedAt != null) m.endedAt = span.endedAt
      if (span.tokens != null && span.tokens > 0) m.tokens = span.tokens
    }
  }

  return milestones
}

function extractFromMarkdown(text: string): Milestone[] {
  const lines = text.split(/\r?\n/)
  const milestones: Milestone[] = []
  let current: Milestone | null = null
  let count = 0

  for (let i = 0; i < lines.length && i < 1024; i++) {
    const line = lines[i].trim()
    if (!line) continue

    const headingMatch = line.match(
      /^#{2,4}\s+(?:(?:Phase|Step|Milestone|阶段|里程碑)\s*[\d一二三四五六七八九十]*[：:\-.\s]*)?(.+)$/i
    )
    if (headingMatch) {
      const title = cleanUserPrompt(headingMatch[1].replace(/\*\*/g, ''))
      if (title.length > 0 && title.length <= 80) {
        current = {
          id: `md_ms_${milestones.length}`,
          title,
          status: 'pending',
          subtasks: []
        }
        milestones.push(current)
      }
      continue
    }

    const checkMatch = line.match(/^[-*]\s+\[([ xX~])\]\s+(.+)$/)
    if (checkMatch) {
      if (++count > 128) break
      const mark = checkMatch[1].toLowerCase()
      const status: SubtaskStatus = mark === 'x' ? 'done' : mark === '~' ? 'active' : 'pending'
      const title = checkMatch[2].replace(/\*\*/g, '').trim().slice(0, 240)
      if (!current) {
        current = {
          id: `md_ms_${milestones.length}`,
          title: '当前任务清单',
          implicitTitle: true,
          status: 'pending',
          subtasks: []
        }
        milestones.push(current)
      }
      current.subtasks.push({
        id: `md_st_${i}`,
        title,
        status
      })
    }
  }

  const withSubtasks = milestones.filter((m) => m.subtasks.length > 0)
  for (const m of withSubtasks) {
    m.status = deriveMilestoneStatus(m.subtasks)
  }
  return withSubtasks
}

// Only inspect provider envelopes, never recurse into tool arguments, results or quoted logs.
type Row = Record<string, any>
const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)
const number = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0

function metadata(value: unknown) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text || text.length > 256 || /[\x00-\x1f<>]/.test(text) || /^(unknown|synthetic)$/i.test(text)) return undefined
  return text
}

function tokens(u: Row | undefined) {
  if (!u) return 0
  return number(u.total_tokens) || (number(u.input_tokens) || number(u.prompt_tokens)) +
    (number(u.output_tokens) || number(u.completion_tokens)) +
    number(u.cache_read_input_tokens) + number(u.cache_creation_input_tokens)
}

function textOf(message: Row) {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content.filter((p: Row) =>
    typeof p?.text === 'string' && (!p.type || ['text','input_text','output_text'].includes(p.type))
  ).map((p: Row) => p.text).join('\n')
}

// Immutable offsets only. Forks share the completed prefix, never past conversation text.
export interface TurnRange {
  readonly number: number
  readonly start: number
  readonly end: number
  readonly cumulative?: number
  readonly previous?: TurnRange
  readonly dispatch?: string
  readonly model?: {model:string; effort?:string}
}

const agyStates = new Map<string,RawTodo['status']>([
  ['inprogress','active'],['running','active'],['active','active'],['pending','pending'],['todo','pending'],
  ['notstarted','pending'],['completed','done'],['done','done'],['skipped','skipped'],['failed','failed'],
  ['cancelled','cancelled'],['canceled','cancelled']
])
function decoded(value:unknown):any {
  if (typeof value!=='string') return value
  try { return JSON.parse(value) } catch { return undefined }
}
function successful(row:Row) {
  return !row.error && !row.is_error && row.success!==false &&
    [row.state,row.status].every(s=>s==null || /^(done|completed|success|succeeded)$/i.test(s))
}
type Receipt = {kind:'plan'; prior:RawTodo[]; scope:string; version:number} |
  {kind:'spawn'; name:string; at?:number; step?:string} | {kind:'shell'; id:string}

export class Transcript {
  readonly lineage = {}
  history?: TurnRange
  links = new Links()
  worker?: ReturnType<typeof workerPrompt>
  thread?: string
  parentThread?: string
  endedAt?: number
  endState?: 'done'|'cancelled'
  private nextTurn = false
  private promptStart = 0
  private promptBaseline?: number
  private cumulative?: number
  private side?: {session:string; id:string}
  constructor(cumulative?: number, side?: {session:string; id:string}) { this.cumulative = cumulative; this.side=side }
  turn: CurrentTurnFallback = { promptTitle: null }
  // A title can mark the start of a turn without being user-facing text.
  get displayPrompt() { return this.worker?.implicitTitle ? null : this.turn.promptTitle }
  private todos: RawTodo[] = []
  private source = ''
  private markdown: Milestone[] = []
  private seen = new Map<string, number>()
  private recent: string[] = []
  private slot = 0
  private lastAnonymousUsage = ''
  private turnId?: string
  // Codex can write context before its prompt and then mirror the prompt in event_msg.
  private turnModel?: {model:string; effort?:string}
  private context?: { model: string; effort?: string }
  private awaitingPrompt = false
  private answered = false
  private mirror?: { kind: string; title: string }
  private assistantModel?: string

  modelInfo(agent: string) {
    if (/codex/i.test(agent)) return this.context
    if (/claude|grok|antigravity|^agy$/i.test(agent) && this.assistantModel) return { model: this.assistantModel }
    return undefined
  }

  private serial = 0
  private active?: RawTodo

  // An in-flight read must not mutate the last committed generation.
  fork() {
    const copy = Object.assign(new Transcript(), this)
    copy.links = this.links.fork()
    copy.turn = { ...this.turn }
    copy.todos = this.todos.map(t => ({ ...t }))
    copy.active = copy.todos.find(t => t.status === 'active')
    if (this.receipts) copy.receipts = new Map(this.receipts)
    copy.seen = new Map(this.seen)
    copy.recent = this.recent.slice()
    return copy
  }

  private plan(list: unknown[], source: string, at?: number, agy = false) {
    const pools = new Map<string, RawTodo[]>()
    for (const t of this.todos) {
      const key = t.key.startsWith('id:') ? t.key : 'name:' + t.title
      const pool = pools.get(key) ?? []
      pool.push(t)
      pools.set(key, pool)
    }
    const next: RawTodo[] = []
    for (const entry of list) {
      if (!object(entry)) continue
      const raw = [entry.content, entry.step, entry.title, entry.subject].find(x => typeof x === 'string' && x.trim())
      if (!raw) continue
      const title = cleanUserPrompt(raw).slice(0, 240).replace(/[\x00-\x1f]/g, ' ')
      if (!title) continue
      const status: RawTodo['status'] = agy ? entry.status : normalizeStatus(entry.status)
      const id = entry.id ?? entry.task_id ?? entry.taskId
      const explicit = typeof id === 'number' || (typeof id === 'string' && id) ? 'id:' + String(id).slice(0, 96) : ''
      const pool = pools.get(explicit || 'name:' + title)
      // In occurrence order, keeping completed siblings attached across reorderings.
      let prev: RawTodo | undefined
      if (pool?.length) {
        let index = pool.findIndex(t => t.status === status)
        if (index < 0 && status === 'done') index = pool.findIndex(t => t.status === 'active')
        if (index < 0 && status === 'active') index = pool.findIndex(t => t.status === 'pending')
        prev = pool.splice(Math.max(0, index), 1)[0]
      }
      const key = explicit || prev?.key || 'step:' + ++this.serial
      const reset = !prev || status === 'pending' || (prev.status !== 'active' && prev.status !== status)
      const t: RawTodo = reset ? { key, title, status } : { ...prev, key, title, status }
      if (status !== 'pending') t.startedAt ??= at
      if (status !== 'pending' && status !== 'active') t.endedAt ??= at
      next.push(t)
      if (next.length >= 128) break
    }
    if (list.length && !next.length) return
    this.todos = next
    this.active = next.find(t => t.status === 'active')
    this.markdown = []
    this.source = source
  }

  // Isolated entry point. No nested tool output, Markdown or generic chat envelopes.
  private agyIndex = -1
  private scope = ''
  private version = 0
  private receipts?: Map<number,Receipt>

  private steps(input:Row, at?:number, receipt?:number) {
    const list = decoded(input.steps)
    if (!Array.isArray(list) || list.length>128) return
    if (input.planId!=null && !metadata(input.planId)) return
    const scope = metadata(input.planId) ?? ''
    if (!list.length && scope && scope!==this.scope) return
    const ids = new Set<string>()
    const normalized:Row[]=[]
    for (const row of list) {
      if (!object(row)) return
      const title = cleanUserPrompt(row.title??row.content)
      const status = agyStates.get(String(row.status??'pending').toLowerCase().replace(/[-_ ]/g,''))
      if (!title || !status) return // Reject the entire damaged snapshot.
      const id = row.id??row.step_id??row.stepId??row.task_id??row.taskId
      if (id!=null) {
        if ((!Number.isSafeInteger(id) && !metadata(id)) || String(id).length>96 || ids.has(String(id))) return
        ids.add(String(id))
      }
      normalized.push({id,status,title})
    }
    if (receipt!=null) this.receipts?.set(receipt,{kind:'plan',prior:this.todos,scope:this.scope,version:this.version+1})
    this.version++
    if (scope!==this.scope) this.todos=[]
    this.scope=scope
    this.plan(normalized,'Antigravity · update_steps',at,true)
    this.turn.action='更新计划'
  }

  private agyUser(content:unknown, at:number|undefined, offset:number) {
    if (typeof content!=='string') return
    let text=content.trim()
    if (text.startsWith('<USER_REQUEST>')) {
      const end=text.indexOf('</USER_REQUEST>')
      if (end<0) return
      text=text.slice(14,end).trim()
    }
    if (/^<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE|USER_REQUEST|NOTIFICATION|TOOL_RESPONSE|TOOL_OUTPUT|CONTEXT|USER_INPUT|REMINDER|AGENT_MESSAGE)\b/i.test(text)) return
    while (text.startsWith('<orca_context>')) {
      const end=text.indexOf('</orca_context>')
      if (end<0) return
      text=text.slice(end+15).trimStart()
    }
    // The first-run preamble can precede both a creation notice and a real reply.
    if (/^\[Orca: you are in your first run\b/i.test(text)) {
      const end=/^- [^\r\n]*Explain a feature when it comes up\.\s*$/m.exec(text)
      if (!end || !/^## First run\r?$/m.test(text.slice(0,end.index))) return
      text=text.slice(end.index+end[0].length).trim()
    }
    if (/^Orca: you were just created\./i.test(text)) return
    if (/^\[Orca: your owner just handed you|^\[Your (?:rules|linked skills)\b/i.test(text)) return
    if (text.startsWith('The saved chat history below provides context for the new user message')) {
      const end='Use the current user message for instructions.'
      const pos=text.lastIndexOf(end)
      if (pos<0) return
      text=text.slice(pos+end.length).trim()
    }
    const worker=workerPrompt(text)
    const title=worker?.title || cleanUserPrompt(text)
    if (!title) return
    this.reset(title,at,offset)
    this.worker=worker
    this.scope=''
    this.version=0
    this.receipts=undefined
  }

  agyLine(line:string,offset=0) {
    const r=decoded(line)
    if (!object(r) || r.isMeta || r.isSubagent || r.parent_tool_use_id || r.isSidechain) return
    const index=typeof r.step_index==='string' && /^\d+$/.test(r.step_index)?Number(r.step_index):r.step_index
    if (!Number.isSafeInteger(index) || index<0 || index<=this.agyIndex) return
    const at=readTimestamp({timestamp:r.created_at})??undefined
    if (index===0 && successful(r) && r.type==='SYSTEM_MESSAGE' && r.source==='SYSTEM' && typeof r.content==='string') {
      const sender=/\[Message\][^\n]*\bsender=([a-f0-9-]{36})(?=\s|$)/i.exec(r.content)?.[1]
      if (sender) {
        this.parentThread=sender
        this.turn.promptTitle='子任务'
        this.agyIndex=index
      }
      return
    }
    if (r.type==='GENERIC' && r.source==='MODEL') {
      const ref=this.receipts?.get(index)
      if (!ref || /^(pending|running)$/i.test(r.status)) return
      this.receipts!.delete(index)
      if (!successful(r) || (r.exit_code!=null && r.exit_code!==0)) {
        if (ref.kind==='plan') {
          // A response may contain several updates. Remove a failed snapshot
          // from the rollback chain even when a newer call is still pending.
          if (this.version===ref.version) {
            this.version--
            this.todos=ref.prior
            this.scope=ref.scope
            this.active=this.todos.find(t=>t.status==='active')
          } else {
            for (const [key,next] of this.receipts!) {
              if (next.kind==='plan' && next.version===ref.version+1)
                this.receipts!.set(key,{...next,prior:ref.prior,scope:ref.scope})
            }
          }
        }
        return
      }
      if (typeof r.content!=='string') return
      if (ref.kind==='shell') this.links.output(ref.id,r.content,at)
      if (ref.kind==='spawn' && r.status==='DONE') {
        const marker=/^Created the following subagent:\s*$/m.exec(r.content)
        const receipt=marker && decoded(/^\s*(\{[^{}]*\})/.exec(r.content.slice(marker.index+marker[0].length))?.[1])
        const id=receipt?.conversationId
        if (safeId(id) && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) && id!==this.thread &&
            this.links.nodes.size<128 && !this.links.nodes.has(id)) {
          this.links.nodes.set(id,{kind:'antigravity',id,name:ref.name,state:'working',startedAt:ref.at,step:ref.step})
        }
      }
      return
    }
    if (!successful(r)) return
    if (['USER_INPUT','USER_REQUEST','REQUEST'].includes(r.type) && ['USER_EXPLICIT','USER'].includes(r.source)) {
      this.agyIndex=index
      this.agyUser(r.content,at,offset)
      return
    }
    if (r.type==='SYSTEM_MESSAGE' && r.source==='SYSTEM' && typeof r.content==='string') {
      const id=/\bSubagent ([\da-f-]{36}) has gone idle\./i.exec(r.content)?.[1]
      const child=id && this.links.nodes.get(id)
      if (child) { child.state='waiting'; child.endedAt=at }
      return
    }
    if (r.type!=='PLANNER_RESPONSE' || r.source!=='MODEL' || !this.turn.promptTitle) return
    this.agyIndex=index
    this.assistantModel=metadata(r.model)??this.assistantModel
    // agy reports uncached input and cache reads separately, once per planner step.
    this.account({}, {}, {id:'agy:'+index,usage:{total_tokens:
      number(r.input_tokens)+number(r.cache_read_tokens)+number(r.output_tokens)}},at)
    this.receipts=new Map()
    if (!Array.isArray(r.tool_calls)) return
    for (const [i,call] of r.tool_calls.slice(0,128).entries()) {
      if (!object(call) || !successful(call) || typeof call.name!=='string') continue
      const args=decoded(call.args??call.input)
      const receipt=index+i+1
      if (call.name==='update_steps') {
        if (object(args)) this.steps(args,at,receipt)
        continue
      }
      this.turn.action=actionLabel(call.name,args)
      if (call.name==='invoke_subagent' && object(args)) {
        const name=cleanUserPrompt(args.Role)||cleanUserPrompt(args.TypeName)
        this.receipts.set(receipt,{kind:'spawn',name,at,step:this.active?.key})
      }
      if (call.name==='run_command' && typeof args?.CommandLine==='string') {
        const id='agy_'+receipt
        this.links.call({id,input:{command:args.CommandLine}},'exec',at)
        this.receipts.set(receipt,{kind:'shell',id})
      }
    }
  }

  // A separate stream for Orca's current, visible root journal items only.
  acpItem(item:Row,offset:number) {
    const b=item.body
    if (!object(b) || !successful(b)) return
    const at=readTimestamp({timestamp:item.observedAt})??undefined
    if (b.kind==='message' && b.role==='user' && Array.isArray(b.blocks)) {
      this.agyUser(b.blocks.filter((p:Row)=>p?.type==='text' && typeof p.text==='string').map((p:Row)=>p.text).join('\n'),at,offset)
      return
    }
    if (!this.turn.promptTitle) return
    if (b.kind==='tool-call' && b.state==='completed' && b.name==='update_steps' && object(b.input)) {
      this.steps(b.input,at)
      return
    }
    const frame=b.providerFrame
    if (frame?.provider!=='antigravity' || frame.payload?.truncated!==false) return
    const p=decoded(frame.payload.head)
    if (!object(p) || p.sessionUpdate!==frame.kind) return
    if (frame.kind==='plan') this.steps({planId:'acp-plan-default',steps:p.entries},at)
    if (frame.kind==='plan_removed' && metadata(p.planId)) this.steps({planId:'acp-plan:'+p.planId.trim(),steps:[]},at)
    if (frame.kind==='plan_update' && metadata(p.plan?.planId)) {
      const plan=p.plan
      this.steps({planId:'acp-plan:'+plan.planId.trim(),steps:plan.type==='items'?plan.entries:
        ['markdown','file'].includes(plan.type)?[]:undefined},at)
    }
  }

  private call(call: Row, at?: number) {
    let name = call.function?.name ?? call.name
    if (name==='CallDynamicTool' && call.type==='tool_use' && object(call.input) &&
        typeof call.input.toolName==='string' && object(call.input.arguments)) {
      name=call.input.toolName
      call={...call,name,input:call.input.arguments}
    }
    if (typeof name !== 'string') return
    this.lastAnonymousUsage = ''
    this.answered = true
    this.awaitingPrompt = false
    this.turn.latestTool = name.slice(0, 100)
    this.turn.action = actionLabel(name,call.input??call.arguments??call.function?.arguments)
    if (call.id || call.call_id) this.links.call(call,name,at)
    const todo = /^(?:[\w-]+\.)?todowrite$/i.test(name)
    if (!todo && !/update_plan$/i.test(name)) return
    let input = call.input ?? call.arguments ?? call.function?.arguments
    if (typeof input === 'string') {
      try { input = JSON.parse(input) } catch { return }
    }
    const list = todo ? input?.todos : input?.plan
    if (Array.isArray(list)) this.plan(list, todo ? 'AI 会话 · TodoWrite' : 'AI 会话 · update_plan', at)
  }

  private account(r: Row, p: Row, m: Row, at?: number) {
    const info = p.info
    const total = tokens(info?.total_token_usage)
    let n = tokens(info?.last_token_usage) || tokens(m.usage) || tokens(p.usage) || tokens(r.usage)
    if (!n && !total) return
    if (total) {
      const prior = this.cumulative
      if (prior != null && total === prior) return
      this.cumulative = total
      if (prior != null && total > prior) n = n ? Math.min(n, total - prior) : total - prior
    } else {
      const id = m.id ?? r.requestId ?? p.response_id ?? p.id ?? r.uuid ?? r.id
      const key = typeof id === 'string' || typeof id === 'number' ?
        'msg:' + String(id).slice(0, 128) : at ? 'time:' + at + '/' + n : ''
      if (!key && info?.last_token_usage) {
        const fingerprint = JSON.stringify([n, number(info.last_token_usage.input_tokens), number(info.last_token_usage.output_tokens)])
        if (fingerprint === this.lastAnonymousUsage) return
        this.lastAnonymousUsage = fingerprint
      }
      if (key) {
        const old = this.seen.get(key) ?? 0
        if (n <= old) return
        if (!old) {
          if (this.recent.length === 256) this.seen.delete(this.recent[this.slot])
          this.recent[this.slot] = key
          this.slot = (this.slot + 1) % 256
        }
        this.seen.set(key, n)
        n -= old
      }
    }
    if (!n) return
    this.turn.tokens = (this.turn.tokens ?? 0) + n
    if (this.active) this.active.tokens = (this.active.tokens ?? 0) + n
  }

  line(line: string, offset = 0) {
    if (!line || line.length > 1048576) return
    // Fast reject uninteresting diagnostics/tool output without materializing their payloads.
    if (!this.links.pending.size && !/"(?:collab_agent_spawn_begin|collab_agent_spawn_end|collab_waiting_end|session_meta|turn_aborted|task_complete|subagent_completed|subagent_end|subagent_launched|message|role|usage|info|turn_context|tool_use|function_call|custom_tool_call|user_message|task_started|tool_calls|assistant|user)"|\\u/.test(line)) return
    let r: Row
    try { r = JSON.parse(line) } catch { return }
    if (!object(r)) return
    const p = object(r.payload) ? r.payload : r
    const m = object(p.message) ? p.message : p
    const role = m.role ?? p.role ?? r.role ?? m.type ?? r.type
    const at = (r.timestamp ? readTimestamp(r) : readTimestamp(p)) ?? undefined
    if (r.type==='session_meta') {
      if (safeId(p.id)) this.thread=p.id
      const parent=p.source?.subagent?.thread_spawn?.parent_thread_id
      if (safeId(parent)) this.parentThread=parent
      return
    }
    if (this.side) {
      if (r.sessionId!==this.side.session || r.agentId!==this.side.id || !r.isSidechain) return
      this.thread=r.agentId
    } else if (r.isSidechain || r.isSideChain || r.parent_tool_use_id || r.isSubagent ||
        p.isSidechain || p.parent_tool_use_id || p.isSubagent) return
    if (this.turnId && p.turn_id && this.turnId !== p.turn_id &&
      !['task_started','user_message'].includes(p.type) && r.type!=='turn_context') return
    if (p.type==='task_complete'||p.type==='turn_aborted') {
      this.endedAt=at
      this.endState=p.type==='task_complete'?'done':'cancelled'
      return
    }
    if (role==='system'||role==='developer'||r.role==='tool_result'||r.type==='tool_result') return
    if (!this.side && (m.isSidechain || m.parent_tool_use_id || m.isSubagent)) return
    if (p.sender_thread_id && this.thread && p.sender_thread_id!==this.thread) return
    if (p.type==='subagent_completed'||p.type==='subagent_end'||p.type==='subagent_launched') {
      this.links.event(p,at)
      return // Child usage and tools do not belong to the parent.
    }
    if (this.links.pending.size) {
      if (p.type==='function_call_output'||p.type==='custom_tool_call_output') {
        this.links.output(p.call_id,p.output,at)
        return
      }
      if (role==='tool') this.links.output(m.tool_call_id,m.content,at)
      if (role==='user' && Array.isArray(m.content)) for (const part of m.content) {
        if (part?.type==='tool_result') this.links.output(part.tool_use_id,part.content,at,
          m.content.filter((x:Row)=>x?.type==='tool_result').length===1?r.toolUseResult:undefined,part.is_error)
      }
    }
    if (r.type==='event_msg' && this.thread && p.sender_thread_id===this.thread && safeId(p.call_id) &&
        p.type==='collab_agent_spawn_begin' && !this.links.pending.has(p.call_id))
      this.links.call({call_id:p.call_id,input:{message:p.prompt}},'spawn_agent',at)
    if (r.type==='event_msg') this.links.event(p,at)
    if (r.type === 'turn_context' && object(r.payload)) {
      const id = typeof p.turn_id === 'string' ? p.turn_id.slice(0, 128) : undefined
      if (id && id !== this.turnId) {
        if (this.turnId) this.nextTurn=true
        this.turnId = id
      }
      const model = metadata(p.model)
      this.context = model ? { model, effort: metadata(p.effort) } : undefined
      if (!this.nextTurn && this.turn.promptTitle) this.turnModel = this.context
      this.awaitingPrompt = this.nextTurn || (!this.turn.promptTitle && !this.answered)
      return
    }
    if (p.type === 'task_started') {
      this.turnId = typeof p.turn_id === 'string' ? p.turn_id.slice(0, 128) : undefined
      // Control-only turns must not displace the active request or its children.
      this.nextTurn=true
      this.context=undefined
      this.mirror=undefined
      return
    }
    if (role === 'user' || p.type === 'user_message') {
      if (r.isMeta || p.isMeta || r.toolUseResult || p.toolUseResult || (Array.isArray(m.content) && m.content.some((x: Row) => x?.type === 'tool_result'))) return
      const text = p.type === 'user_message' && typeof p.message === 'string' ? p.message : textOf(m)
      if (this.links.nodes.size) this.links.notify(text,at)
      const worker = workerPrompt(text)
      const title = worker?.title || cleanUserPrompt(text)
      if (title && !/^<(?:environment_context|permissions instructions|INSTRUCTIONS|system-reminder)>/i.test(title)) {
        const id = typeof p.turn_id === 'string' ? p.turn_id.slice(0, 128) : undefined
        const same = !id || !this.turnId || id === this.turnId
        const kind = p.type === 'user_message' ? 'event' : r.type === 'response_item' ? 'response' : ''
        const mirror = kind && this.mirror?.title === title && this.mirror.kind !== kind && !this.answered
        if (same && mirror) { this.mirror = undefined; return }
        const context = same && this.awaitingPrompt ? this.context : undefined
        if (id || (this.turn.promptTitle && !this.nextTurn)) this.turnId = id
        this.reset(title, at, offset)
        this.worker=worker
        this.turnModel = this.context = context
        if (kind) this.mirror = { kind, title }
      }
      return
    }
    if (this.turnId && p.turn_id && this.turnId !== p.turn_id) return
    if (r.type==='tool' || r.role==='tool' || m.type==='tool_result' || (!this.side && (m.isSidechain || m.parent_tool_use_id || r.agentId || m.agentId))) return
    if (r.toolUseResult || p.toolUseResult || r.isMeta || p.isMeta || role === 'tool' || role === 'tool_result' || role === 'function_call_output') return
    if (role === 'assistant' && (!r.role || r.role === 'assistant') && (!p.role || p.role === 'assistant') &&
        !r.isMeta && !r.toolUseResult && !m.parent_tool_use_id &&
        (this.side || (!m.isSidechain && !m.agentId && !r.agentId && !p.agentId)) && (!r.type || ['assistant','message','response_item'].includes(r.type))) {
      this.answered = true
      const model = metadata(m.model)
      if (model) this.assistantModel = model
      this.mirror = undefined
      this.awaitingPrompt = false
    }
    if (m.usage || p.info || p.usage || r.usage) this.account(r, p, m, at)
    if (role === 'assistant' || (role == null && Array.isArray(m.content))) {
      if (!m.tool_calls && (!m.content || !m.content.length)) return
      if (role === 'assistant' && !this.todos.length) {
        const text = textOf(m)
        if (/[-*]\s+\[[ xX~]\]/.test(text)) {
          const items = extractFromMarkdown(text.slice(0, 32000))
          if (items.length) this.markdown = items
        }
      }
      if (Array.isArray(m.content)) for (const part of m.content) {
        if (part?.type === 'tool_use' || part?.type === 'function_call') this.call(part, at)
      }
    }
    if (Array.isArray(m.tool_calls)) for (const part of m.tool_calls) if (object(part)) this.call(part, at)
    if (['tool_use','function_call','custom_tool_call'].includes(m.type)) this.call(m, at)
  }

  private reset(promptTitle: string | null, startedAt: number | undefined, offset: number) {
    if (this.turn.promptTitle && offset > this.promptStart) {
      this.history = { number: (this.history?.number ?? 0) + 1, previous: this.history,
        dispatch:this.worker?.dispatch, model:this.turnModel, start: this.promptStart, end: offset, cumulative: this.promptBaseline }
    }
    this.links=new Links()
    this.worker=undefined
    this.nextTurn=false
    this.endState=this.endedAt=undefined
    this.promptStart = offset
    this.promptBaseline = this.cumulative
    this.lastAnonymousUsage = ''
    this.context = this.assistantModel = this.mirror = undefined
    this.awaitingPrompt = this.answered = false
    this.turn = { promptTitle, ...(startedAt != null ? { startedAt } : {}) }
    this.todos = []
    this.markdown = []
    this.active = undefined
    this.source = ''
  }

  result(): ParsedProgress | null {
    if (this.todos.length && this.version>0) {
      return {sourceLabel:this.source, milestones:this.todos.map(({key,...t})=>({...t,id:key,subtasks:[]}))}
    }
    if (this.todos.length) return { sourceLabel: this.source, milestones: todosToMilestones(this.todos) }
    return this.markdown.length ? { sourceLabel: 'AI 回复 · 任务清单', milestones: this.markdown } : null
  }
}

function parse(content: string) {
  const parser = new Transcript()
  for (const line of content.split('\n')) parser.line(line)
  return parser
}
export const parseTranscriptJsonl = (content: string) => parse(content).result()
export const extractCurrentTurn = (content: string) => parse(content).turn
