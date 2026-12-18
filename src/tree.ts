import { promises as fs } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { locateClaude, locateGrok, providerRoot, readDelta, type Cursor } from './reader'
import { grokChild, grokFile } from './grok'
import { safeId, settled, stateOf, type Link } from './links'
import { cleanUserPrompt } from './prompts'
import type { Branch, ChildAgent, Milestone } from './protocol'

export interface Origin {
  provider:string
  id:string
  chat?:string
  dispatch?:string
  agyRoot?:{base:string;dir:string}
  file?:string
  session?:string
}
interface Edge extends Origin {
  link:Link
  parentThread?:string
  side?:{id:string;session:string}
  verified?:boolean
  parentEnded?:boolean
}
export const identity=(o:Origin)=>JSON.stringify([o.provider,o.id])
const date=(v:unknown)=>typeof v==='string'?Date.parse(v)||undefined:undefined
const dbPath=(base:string,name:string)=>join(base,name+'.db')

// Metadata is optional. Never follow a path from a transcript or a tool response.
async function query(file:string,sql:string,...args:string[]) {
  let db:DatabaseSync|undefined
  try {
    const {DatabaseSync}=await import('node:sqlite')
    db=new DatabaseSync(file,{readOnly:true})
    db.exec('PRAGMA query_only=ON')
    return db.prepare(sql).get(...args)
  } catch { return undefined }
  finally { db?.close() }
}
async function confined(root:string,file:string) {
  const rel=relative(root,file)
  if (!rel || rel.startsWith('..') || rel.includes(':') || rel.startsWith(sep)) return
  try {
    if (!(await fs.lstat(root)).isDirectory()) return
    let dir=root
    for (const part of rel.split(sep)) {
      dir=join(dir,part)
      const stat=await fs.lstat(dir)
      if (dir===file ? !stat.isFile() : !stat.isDirectory()) return
    }
    const actual=relative(await fs.realpath(root),await fs.realpath(dir))
    if (actual!==rel && (process.platform!=='darwin' || actual.normalize('NFC')!==rel.normalize('NFC'))) return
    return dir
  } catch { return }
}
async function codex(home:string,id:string,parent?:string) {
  const file=join(home,'.codex','state_5.sqlite')
  const row=parent ? await query(file,
    'SELECT rollout_path, status FROM thread_spawn_edges JOIN threads ON id=child_thread_id WHERE child_thread_id=? AND parent_thread_id=?',id,parent)
    : await query(file,'SELECT rollout_path FROM threads WHERE id=?',id)
  if (!row || typeof row.rollout_path!=='string') return
  const path=resolve(row.rollout_path.replace(/^\\\\\?\\(?=[A-Za-z]:)/,''))
  if (basename(path).replace(/^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-/,'')!==id+'.jsonl') return
  return {file:await confined(providerRoot(home,'codex')!,path),state:stateOf(row.status)}
}
async function dispatch(base:string,parent:Origin,ref:Link) {
  if (!parent.chat || !ref.taskId) return
  const row=await query(dbPath(base,'orchestration'),`
    SELECT c.assignee_orca_session_id AS chat,c.creator_dispatch_id AS creator,c.status,
      c.dispatched_at AS start,c.completed_at AS end,c.termination_reason AS reason,
      t.task_title AS title,t.display_name AS name,t.status AS taskState
    FROM dispatch_contexts c JOIN tasks t ON t.id=c.task_id AND t.run_id=c.run_id
    WHERE c.id=? AND c.task_id=? AND c.creator_orca_session_id=?`,
    ref.id,ref.taskId,parent.chat)
  if (!row || (row.creator??undefined)!==parent.dispatch || row.chat===parent.chat) return
  const link={...ref,startedAt:date(row.start),endedAt:date(row.end),
    name:cleanUserPrompt(row.name),task:cleanUserPrompt(row.title),state:stateOf(row.status)}
  if (stateOf(row.reason)==='cancelled') link.state='cancelled'
  if (link.state==='working' && row.taskState==='blocked') link.state='waiting'
  const summary:Edge={link,id:ref.id,provider:'orca'}
  if (!safeId(row.chat)) return summary
  const record=await query(dbPath(base,'agent-session-domain'),`
    SELECT json_extract(record_json,'$.providerHandleChain[#-1].handle.provider') AS provider,
      coalesce(json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId'),
        json_extract(record_json,'$.providerHandleChain[#-1].handle.sessionId')) AS id
    FROM agent_session_records r JOIN journal_chat_state j ON r.session_id=j.session_id
    WHERE r.session_id=? AND j.workspace_id=json_extract(record_json,'$.location.workspaceId') AND
      json_extract(record_json,'$.provider')=json_extract(record_json,'$.providerHandleChain[#-1].handle.provider')`,row.chat)
  if (!record || !safeId(record.id) || typeof record.provider!=='string' ||
    !['codex','claude','grok'].includes(record.provider)) return summary
  return {link,id:record.id,provider:record.provider,chat:row.chat,dispatch:ref.id}
}

// Parser forks copy receipts on every append. Cache by verified binding, never by cwd.
const dispatchFiles=new Map<string,{file:string|null;until:number}>()
async function dispatchFile(home:string,base:string|undefined,edge:Edge,valid:()=>boolean) {
  const key=JSON.stringify([home,base,edge.provider,edge.chat,edge.id,edge.dispatch,edge.link.taskId])
  const saved=dispatchFiles.get(key)
  if (saved && saved.until>Date.now()) {
    if (!saved.file) return
    if (await confined(home,saved.file)) return saved.file
  }
  const find=edge.provider==='claude'?locateClaude:locateGrok
  const file=await find(home,edge.id,valid)
  if (valid()) {
    dispatchFiles.set(key,{file,until:Date.now()+(file?30000:4000)})
    if (dispatchFiles.size>128) dispatchFiles.delete(dispatchFiles.keys().next().value!)
  }
  return file??undefined
}

export async function resolveEdge(home:string,base:string|undefined,parent:Origin,ref:Link,valid=()=>true):Promise<Edge|undefined> {
  if (!safeId(ref.id)) return
  if (ref.kind==='orca') {
    const target=base && await dispatch(base,parent,ref)
    if (!target) return
    const edge:Edge=target
    if (target.provider==='codex') edge.file=(await codex(home,target.id))?.file
    else if (target.provider==='claude' || target.provider==='grok') {
      if (target.provider==='grok') edge.file=await grokFile(home,target.id)
      if (!edge.file && valid()) edge.file=await dispatchFile(home,base,edge,valid)
    }
    return edge
  }
  if (parent.provider!==ref.kind) return
  const edge:Edge={link:{...ref},provider:ref.kind,id:ref.id}
  if (ref.kind==='antigravity' && parent.agyRoot) {
    edge.parentThread=parent.id
    edge.agyRoot=parent.agyRoot
  } else if (ref.kind==='grok' && ref.grokCall) {
    const child=await grokChild(home,parent.id,ref)
    if (!child) return ref.state==='unknown'?undefined:edge
    edge.id=edge.link.id=child
    edge.file=await grokFile(home,child)
  } else if (ref.kind==='codex') {
    const record=await codex(home,ref.id,parent.id)
    if (record) {
      edge.verified=true
      edge.file=record.file
      if (!settled(ref.state) && settled(record.state)) edge.link.state=record.state
    }
  } else if (ref.kind==='claude' && parent.file) {
    const session=parent.session??parent.id
    if (!safeId(session)) return
    const directory=parent.session?dirname(parent.file):join(dirname(parent.file),session,'subagents')
    edge.session=session
    edge.side={session,id:ref.id}
    edge.file=await confined(providerRoot(home,'claude')!,join(directory,'agent-'+ref.id+'.jsonl'))
  }
  return edge
}

export interface TreeSource {
  origin:Origin
  parentEnded?:boolean
  refs:Link[]
  milestones:Milestone[]
}
export interface TreeContext {
  home:string
  base?:string
  valid:()=>boolean
  cursor:(edge:Edge)=>Promise<Cursor|undefined>
  nested:Set<string>
  seen:Set<string>
  count:number
}
const archived=new WeakMap<object,Map<string,Promise<Cursor>>>()
export async function branches(ctx:TreeContext,source:TreeSource,depth=0):Promise<Branch> {
  const children:ChildAgent[]=[]
  let childTokens=0
  if (depth>=8) return {}
  // One task with several dispatch receipts represents retries. Keep the last confirmed attempt.
  const edges=new Map<string,Edge>()
  for (const ref of source.refs) {
    if (!ctx.valid() || ctx.count++>=128) break
    const edge=await resolveEdge(ctx.home,ctx.base,source.origin,ref,ctx.valid)
    if (!edge || !ctx.valid()) continue
    if (edge.link.grokCall) edge.parentEnded=source.parentEnded
    edges.set(ref.kind+':'+(ref.taskId??ref.id),edge)
  }
  for(const edge of edges.values()) {
    if (!ctx.valid()) break
    const link=edge.link
    const key=identity(edge)
    if (ctx.seen.has(key)) continue
    ctx.seen.add(key)
    const cursor=edge.file || edge.agyRoot?await ctx.cursor(edge):undefined
    let p=cursor?.parser
    if (link.kind==='antigravity' && p?.parentThread!==source.origin.id) p=undefined
    if (p?.thread && p.thread!==edge.id) p=undefined
    if (edge.side && p?.thread!==edge.id) p=undefined
    if (link.grokCall && !p && link.state==='unknown') continue
    if (p && link.kind==='codex' && p.parentThread && p.parentThread!==source.origin.id) p=undefined
    let current=true
    if (p && link.kind==='orca') {
      // A reused chat can serve several dispatches. Replay only the matching assignment.
      if (p.worker?.dispatch!==link.id && cursor) {
        current=false
        let range=p.history
        while (range && range.dispatch!==link.id) range=range.previous
        p=undefined
        if (range) try {
          let cache=archived.get(cursor.parser.lineage)
          if(!cache) archived.set(cursor.parser.lineage,cache=new Map())
          let replay=cache.get(link.id)
          if (!replay) {
            replay=readDelta(cursor.file,undefined,ctx.valid,undefined,{...range,identity:cursor.identity,prompts:cursor.prompts})
            cache.set(link.id,replay)
            replay.catch(()=>cache.delete(link.id))
            if(cache.size>32) cache.delete(cache.keys().next().value!)
          }
          p=(await replay).parser
        } catch { /* metadata only */ }
      }
      const w=p?.worker
      if (!w || w.dispatch!==link.id || w.task!==link.taskId || w.child!==edge.chat || w.parent!==source.origin.chat) p=undefined
    }
    if (!ctx.valid()) break
    if (current && (p || (edge.verified && !cursor))) ctx.nested.add(key)
    const milestones=p?.result()?.milestones??[]
    const model=p?.modelInfo(edge.provider)
    const state=link.kind!=='orca' && !settled(link.state) && p?.endState ? p.endState:link.state
    // Antigravity's verified child header supplies a placeholder, not a user's task.
    const explicit=link.grokCall || (link.kind==='antigravity' && p?.parentThread)
      ? link.task : p?.turn.promptTitle||link.task
    const task=explicit||'子任务'
    const name=link.name && link.name!==task?link.name:({antigravity:'Antigravity',codex:'Codex',claude:'Claude',grok:'Grok',orca:'Orca'}[edge.provider]||'AI')+' Agent'
    const node:ChildAgent={key:link.kind+':'+link.id,name,task,state,milestones,
      ...(!explicit ? {implicitTask:true} : {}),
      startedAt:link.startedAt??p?.turn.startedAt,endedAt:link.endedAt??(settled(state)?p?.endedAt:undefined),
      tokens:p?.turn.tokens??link.tokens,model:model?.model??link.model,effort:model?.effort??link.effort,
      action:!settled(state)?p?.turn.action:undefined}
    if (link.durationMs!=null) node.durationMs=link.durationMs
    if (link.step) {
      const matches=source.milestones.filter(m=>m.id===link.step||m.subtasks.some(s=>s.id===link.step))
      if(matches.length===1) node.milestoneId=matches[0].id
    }
    if (p?.links.nodes.size) Object.assign(node,await branches(ctx,{
      origin:edge,parentEnded:edge.parentEnded||settled(state),refs:Array.from(p.links.nodes.values()),milestones},depth+1))
    // Sum verified independent leaves once. Never include an ancestor or a second tool receipt.
    if (p && !node.children?.length && node.tokens) childTokens+=node.tokens
    else if (node.childTokens) childTokens+=node.childTokens
    children.push(node)
  }
  return children.length?{children,childTokens:childTokens||undefined}:{}
}
