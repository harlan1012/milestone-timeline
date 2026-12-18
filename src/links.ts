import { cleanUserPrompt } from './prompts'
import type { ChildState } from './protocol'

type Row = Record<string,any>
export interface Link {
  kind:'antigravity'|'orca'|'codex'|'claude'|'grok'
  id:string
  taskId?:string
  task?:string
  name?:string
  state:ChildState
  startedAt?:number
  endedAt?:number
  tokens?:number
  model?:string
  effort?:string
  step?:string
  grokCall?:string
  durationMs?:number
}
interface Call {
  kind:Link['kind']|'wait'|'item'
  editNumber?:number
  task?:string
  name?:string
  step?:string
  ids?:string[]
  startedAt?:number
}
export function safeId(v:unknown): v is string {
  return typeof v==='string' && /^[a-zA-Z0-9_-]{1,160}$/.test(v)
}
export function stateOf(raw:unknown): ChildState {
  const s=typeof raw==='string'?raw.toLowerCase():''
  if (/^(?:completed|done|succeeded|success|finished)$/.test(s)) return 'done'
  if (/^(?:running|working|in_progress|dispatched|launched|async_launched)$/.test(s)) return 'working'
  if (/^(?:waiting|blocked|waiting_for_input|needs_input)$/.test(s)) return 'waiting'
  if (/^(?:cancelled|canceled|aborted|stopped|interrupted|shutdown|closed|abandoned)$/.test(s)) return 'cancelled'
  if (/^(?:failed|error|errored|circuit_broken)$/.test(s)) return 'failed'
  return s==='pending'?'pending':'unknown'
}
export function settled(state:ChildState) {
  return state==='done'||state==='failed'||state==='cancelled'
}
function json(v:any) {
  if (typeof v==='string') {
    try { v=JSON.parse(v) } catch { return }
  }
  return v && typeof v==='object' && !Array.isArray(v) ? v as Row : undefined
}
function positive(n:unknown) { return typeof n==='number' && Number.isSafeInteger(n) && n>0 ? n : undefined }
function field(s:unknown) { return typeof s==='string' && /^[\w.-]{1,128}$/.test(s)?s:undefined }
function status(value:any) {
  if (typeof value==='object' && value) return stateOf(value.status ?? Object.keys(value)[0])
  return stateOf(value)
}

// Match one literal launcher token. Never resolve a path, expand a variable or run the command.
export function orcaArgs(raw:string):string|undefined {
  const command=raw.trim().replace(/^&[ \t]*/,'')
  if (/[\r\n;&|\x60]/.test(command)) return
  const parts=/^(?:"([^"]+)"|'([^']+)'|([^\s"']+))[ \t]+(\S.*)$/.exec(command)
  if (!parts) return
  const exe=parts[1]??parts[2]??parts[3]
  if (!parts[2] && /^(?:\$(?:env:)?ORCA_CLI_COMMAND|\$\{(?:env:)?ORCA_CLI_COMMAND\}|%ORCA_CLI_COMMAND%)$/i.test(exe)) return parts[4]
  const path=exe.replace(/\\/g,'/')
  if (/^(?:(?:[a-z]:|~)?\/(?:[^/"'$<>*?%]+\/)*)?orca(?:-ide|-dev)?(?:\.exe|\.cmd)?$/i.test(path)) return parts[4]
}

// A shell call may have setup lines before the actual command. A Codex exec wrapper
// can also carry a literal cmd field. No command text is sent to the panel.
function receiptCommand(raw:string,script:boolean):Call|undefined {
  let item:Call|undefined
  for (const line of raw.split('\n')) {
    const literal=script && /^\s*(?:text\(\(?|(?:const|let)\s+[\w$]+\s*=\s*)?(?:await\s+)?tools\.exec_command\(\s*\{\s*(?:cmd|"cmd"|'cmd')\s*:\s*(["'\x60])(.*?)\1\s*[,}]/.exec(line)
    const args=orcaArgs(literal?literal[2]:line)
    if (!args) continue
    if (/^orchestration\s+(?:worker-start|dispatch)(?:\s|$)/i.test(args)) return {kind:'orca'}
    const match=/^bot\s+item\s+(?:add|set\s+([1-9]\d*))(?:\s|$)/i.exec(args)
    if (match && !item) item={kind:'item',editNumber:match[1]?Number(match[1]):undefined}
  }
  return item
}

// Calls never supply paths. Only a matching tool response can mint an edge.
export class Links {
  // Scoped to one prompt, like the dispatch receipts below.
  items=new Set<number>()
  pending=new Map<string,Call>()
  nodes=new Map<string,Link>()
  fork() {
    const copy=new Links()
    copy.items=new Set(this.items)
    copy.pending=new Map(this.pending)
    for(const [k,v] of this.nodes) copy.nodes.set(k,{...v})
    return copy
  }
  call(call:Row,name:string,at?:number) {
    const id=call.call_id??call.id
    if (!safeId(id)) return
    this.pending.delete(id)
    const tool=name.split('.').pop()!
    const input=call.input??call.arguments??call.function?.arguments
    let kind:Call['kind']
    const shell=json(input)
    const command=shell?.command??shell?.cmd??input
    const isShell=['exec','exec_command','shell_command','Bash','PowerShell','run_terminal_cmd'].includes(tool)
    const receipt=isShell && typeof command==='string' ? receiptCommand(command,tool==='exec' && !shell) : undefined
    if (tool==='spawn_agent') kind='codex'
    else if (tool==='Agent'||tool==='Task') kind='claude'
    else if (tool==='spawn_subagent'||tool==='task') kind='grok'
    else if (['wait','wait_agent','wait_for_subagent','get_task_output','TaskOutput'].includes(tool)) kind='wait'
    else if (receipt) kind=receipt.kind
    else return
    if (this.pending.size>=128) this.pending.delete(this.pending.keys().next().value!)
    const obj=kind==='orca'?{}:json(input)??{}
    const ids=obj.ids??obj.targets??obj.agent_ids??[obj.agent_id??obj.subagent_id??obj.task_id]
    this.pending.set(id,{kind,editNumber:receipt?.editNumber,startedAt:at,ids:Array.isArray(ids)?ids.filter(safeId).slice(0,128):[],
      name:cleanUserPrompt(obj.name||obj.subagent_type||obj.agent_type||obj.persona),
      task:cleanUserPrompt(obj.description)||cleanUserPrompt(obj.message||obj.prompt||obj.task),
      step:safeId(obj.milestone_id)?'id:'+obj.milestone_id:undefined})
  }
  private change(id:string,value:unknown,at?:number) {
    if (!safeId(id)) return
    const link=this.nodes.get(id)
    const next=status(value)
    if (!link||settled(link.state)||next==='unknown') return
    link.state=next
    if (settled(next)) link.endedAt=at
  }
  notify(text:string,at?:number) {
    const m=text.trim().match(/^<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>$/)
    if (m) {
      const v=json(m[1])
      if(v) this.change(v.agent_id,v.status,at)
    }
    if (/^\s*<task-notification>/.test(text)) {
      const id=text.match(/<task-id>([\w-]+)<\/task-id>/)?.[1]
      if (id) this.change(id,text.match(/<status>(\w+)<\/status>/)?.[1],at)
    }
  }
  event(p:Row,at?:number) {
    if (p.type==='collab_agent_spawn_end' && safeId(p.new_thread_id)) this.output(p.call_id,{agent_id:p.new_thread_id,
      agent_nickname:p.new_agent_nickname,status:p.status},at)
    if (p.type==='collab_waiting_end' && p.statuses) {
      const states=Array.isArray(p.statuses)?Object.fromEntries(p.statuses.filter((v:any)=>safeId(v?.thread_id))
        .map((v:any)=>[v.thread_id,v.status])):p.statuses
      this.output(p.call_id,{status:states},at)
    }
    if ((p.type==='subagent_completed'||p.type==='subagent_end') && this.nodes.get(p.subagent_id)?.kind==='grok')
      this.change(p.subagent_id,p.status,at)
    if (p.type==='subagent_launched') this.output(p.tool_call_id??p.call_id,p,at)
  }
  output(callId:string,output:any,at?:number,result?:Row,error=false) {
    const call=this.pending.get(callId)
    if (!call) return
    this.pending.delete(callId)
    const parts=Array.isArray(output)?output.slice(0,128).map(i=>i?.text):[output]
    for(const part of parts.length?parts:['']) {
      const data=json(result)??json(part)??{}
      if (call.kind==='item') {
        if (error || this.items.size>=32) continue
        const text=typeof part==='string'?part.trim().replace(/^Exit code: 0\r?\n(?:Wall time:[^\n]*\n)?Output:\s*/,''):''
        const receipt=json(text)??data
        const item=receipt.ok===true?(receipt.result?.item??receipt.result):undefined
        const number=positive(item?.number)??positive(Number(text.match(/^item ([1-9]\d*) · (?:Planned|In progress|Working|Needs you|Waiting|Done|Canceled) · /i)?.[1]))
        if (number && (!call.editNumber || call.editNumber===number)) this.items.add(number)
        continue
      }
      if (call.kind==='orca') {
        const receipt=data.ok===true?data:typeof part==='string'?json(part.trim().split(/\r?\n/).at(-1)):undefined
        const v=receipt?.result
        if (receipt?.ok===true && safeId(v?.dispatchId) && v.dispatchId.startsWith('ctx_') &&
          safeId(v.taskId) && v.taskId.startsWith('task_') && !error)
          this.nodes.set(v.dispatchId,{kind:'orca',id:v.dispatchId,taskId:v.taskId,state:'unknown',step:'id:'+v.taskId})
        continue
      }
      if (call.kind==='wait') {
        for(const id of call.ids??[]) {
          if (data.status && Object.hasOwn(data.status,id)) this.change(id,data.status[id],at)
          if ((data.subagent_id??data.task?.task_id)===id) this.change(id,data.task?.status??data.status,at)
        }
        continue
      }
      const kind=call.kind==='claude'&&data.subagent_id?'grok':call.kind
      const id=kind==='codex'?data.agent_id:kind==='grok'?data.subagent_id:
        data.agentId??(typeof part==='string'?part.match(/(?:^|\n)agentId:\s*([\w-]+)(?:\s|$)/)?.[1]:null)
      if (!safeId(id)||this.nodes.has(id)) continue
      const state=error?'failed':status(data.status??data.final_status??(kind==='codex'?'running':undefined))
      const span=positive(data.totalDurationMs??data.duration_ms)
      this.nodes.set(id,{kind,id,state,step:call.step,task:call.task,
        name:cleanUserPrompt(data.agent_nickname??data.nickname??data.subagent_type)||call.name,
        startedAt:span&&at&&settled(state)?at-span:call.startedAt,endedAt:settled(state)?at:undefined,
        model:field(data.model),effort:field(data.effort),tokens:positive(data.totalTokens??data.total_tokens)})
    }
  }
}
