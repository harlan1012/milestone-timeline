import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { Transcript, type TurnRange } from './parser'
import { cleanUserPrompt } from './prompts'
import type { Cursor } from './reader'
import type { Link } from './links'

const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const session = new RegExp('^'+uuid+'$')
// A literal LF separates the two components in both the message and the daemon key.
const taskCall = new RegExp('^call-'+uuid+'-[0-9]{1,10}\\nfc_'+uuid+'_[0-9]{1,10}$')
const digest = (data:string|Uint8Array) => createHash('sha256').update(data).digest('hex')
const daemon = (home:string) => join(home,'.grok','agent-host-daemon')

async function regular(file:string) {
  try {
    if (await fs.realpath(file)!==file || !(await fs.lstat(file)).isFile()) return false
    for (const suffix of ['-shm','-wal','-journal']) {
      try { if (!(await fs.lstat(file+suffix)).isFile()) return false }
      catch (e:any) { if (e.code!=='ENOENT') return false }
    }
    return true
  } catch { return false }
}

export async function grokFile(home:string,id:string) {
  if (!session.test(id)) return
  const file=join(daemon(home),'sessions',id,'session.sqlite')
  if (await regular(file)) return file
}

// Resolve only an exact daemon key. A pending call is not itself proof of a child.
export async function grokChild(home:string,parent:string,ref:Link) {
  if (!session.test(parent) || !ref.grokCall || !taskCall.test(ref.grokCall)) return
  const file=join(daemon(home),'data.sqlite')
  if (!await regular(file)) return
  let db:DatabaseSync|undefined
  try {
    const { DatabaseSync }=await import('node:sqlite')
    db=new DatabaseSync(file,{readOnly:true})
    db.exec('PRAGMA query_only=ON; BEGIN')
    const key='agentHostDaemon:subagentChild:'+parent+':'+ref.grokCall
    const row=db.prepare('SELECT value FROM ItemTable WHERE key=? AND length(value)=38').get(key)
    if (typeof row?.value!=='string') return
    const id=JSON.parse(row.value)
    if (typeof id!=='string' || !session.test(id) || id===parent ||
      (ref.state!=='unknown' && ref.id!==id)) return
    const owners=db.prepare("SELECT key FROM ItemTable WHERE key GLOB 'agentHostDaemon:subagentChild:*' AND value=? LIMIT 2").all(row.value)
    if (owners.length===1 && owners[0].key===key) return id
  } catch { /* Missing or incompatible metadata leaves only the parent receipt. */ }
  finally { db?.close() }
}

// Normalize indexed messages only. Ignore reasoning, nested conversationSteps, text
// lookalikes, GetDynamicTools discovery and all paths supplied by tools.
function prompt(parser:Transcript,row:Record<string,any>,index:number) {
  const blocks=Array.isArray(row.content)?row.content:[]
  if (row.role==='user') {
    const content=typeof row.content==='string'?row.content:blocks.filter(b=>b?.type==='text')
    parser.line(JSON.stringify({role:'user',content}),index)
    return
  }
  if (row.role==='assistant') {
    const content=[]
    let model
    for (const b of blocks) {
      if (b?.type==='reasoning') model=b.providerOptions?.cursor?.modelName
      if (b?.type!=='tool-call' || typeof b.toolName!=='string') continue
      content.push({type:'tool_use',name:b.toolName,input:b.args})
      if (b.toolName!=='CallDynamicTool' || b.args?.namespace!=='cursor' || b.args.toolName!=='Task' ||
          typeof b.toolCallId!=='string' || !taskCall.test(b.toolCallId)) continue
      const args=b.args.arguments
      if (!args || typeof args!=='object' || Array.isArray(args)) continue
      const key=digest(b.toolCallId)
      if (parser.links.nodes.size>=128 || parser.links.nodes.has(key)) continue
      parser.links.nodes.set(key,{kind:'grok',id:key,grokCall:b.toolCallId,state:'unknown',
        task:cleanUserPrompt(args.description),name:cleanUserPrompt(args.subagent_type)})
    }
    parser.line(JSON.stringify({role:'assistant',model,content}),index)
    return
  }
  if (row.role!=='tool' || blocks.length!==1) return
  const b=blocks[0]
  if (b?.type!=='tool-result' || b.toolName!=='CallDynamicTool' || typeof b.toolCallId!=='string') return
  const key=digest(b.toolCallId)
  const link=parser.links.nodes.get(key)
  if (!link || link.grokCall!==b.toolCallId || link.state!=='unknown') return
  const result=row.providerOptions?.cursor?.highLevelToolCallResult
  const success=result?.output?.success
  if (result?.isError!==false || !Array.isArray(success?.conversationSteps) ||
      typeof success.agentId!=='string' || !session.test(success.agentId)) {
    parser.links.nodes.delete(key)
    return
  }
  link.id=success.agentId
  link.state='done'
  if (typeof success.durationMs==='string' && /^[0-9]{1,12}$/.test(success.durationMs))
    link.durationMs=Number(success.durationMs)
}

// The v2 prompt list is a contiguous, zero-based sequence of SHA-256 pointers.
// Verify the complete prefix before reusing a parser, including across WAL rewrites.
export async function readGrok(file:string,previous:Cursor|undefined,valid:()=>boolean,
  count?:(bytes:number)=>void,range?:TurnRange & {identity:string;prompts?:string[]}):Promise<Cursor> {
  const id=basename(dirname(file))
  if (!session.test(id) || !await regular(file) || !valid()) throw Error('Invalid Grok session')
  const st=await fs.stat(file)
  const identity=[st.dev,st.ino,st.birthtimeMs].join('/')
  const { DatabaseSync }=await import('node:sqlite')
  const db=new DatabaseSync(file,{readOnly:true})
  try {
    db.exec('PRAGMA query_only=ON; BEGIN')
    const raw=db.prepare("SELECT value FROM ItemTable WHERE key='agentHost:sessionManifest' AND length(value)<=65536").get()?.value
    const meta=typeof raw==='string'?JSON.parse(raw):null
    const size=meta?.listHeads?.prompt
    if (meta?.sessionId!==id || meta.manifestVersion!==2 || !Number.isSafeInteger(size) ||
      size<0 || size>16384) throw Error('Unsupported Grok index')
    const end=range?.end??size
    if (range && (range.identity!==identity || end>size || !range.prompts)) throw Error('Grok history replaced')
    const prompts:string[]=[]
    const rows=db.prepare("SELECT key,hex(value) AS hash FROM cursorDiskKV WHERE key GLOB 'agentHost:prompt:*' AND length(value)=32 ORDER BY key LIMIT ?").iterate(end)
    for (const row of rows) {
      if (row.key!=='agentHost:prompt:'+String(prompts.length).padStart(12,'0') || typeof row.hash!=='string')
        throw Error('Broken Grok index')
      prompts.push(row.hash.toLowerCase())
    }
    if (prompts.length!==end || (range && prompts.some((h,i)=>range.prompts![i]!==h))) throw Error('Incomplete Grok index')
    const old=!range && previous?.file===file && previous.identity===identity &&
      previous.prompts?.every((h,i)=>h===prompts[i])?previous:undefined
    if (old && old.offset===end) return old
    const parser=old?.parser.fork()??new Transcript()
    parser.thread=id
    const blob=db.prepare("SELECT value FROM cursorDiskKV WHERE key=? AND length(value)<=1048576")
    let bytes=0
    for (let i=old?.offset??range?.start??0;i<end;i++) {
      if (!valid()) throw Error('Superseded')
      const data=blob.get('agentKv:blob:'+prompts[i])?.value
      if (!(data instanceof Uint8Array) || (bytes+=data.length)>32*1024*1024 || digest(data)!==prompts[i])
        throw Error('Invalid Grok message')
      count?.(data.length)
      prompt(parser,JSON.parse(Buffer.from(data).toString('utf8')),i)
    }
    return {file,identity,offset:end,modified:st.mtimeMs,tail:Buffer.alloc(0),partial:Buffer.alloc(0),
      skipping:false,parser,prompts}
  } finally { db.close() }
}
