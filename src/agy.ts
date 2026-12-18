import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Cursor } from './reader'
import { Transcript, type TurnRange } from './parser'

const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
export const isAgy=(name:string)=>/^(agy|antigravity)$/i.test(name)
type Root={base:string; dir:string}
export interface AgyBinding {
  id:string
  roots:Root[]
  chat?:string
  name?:string
  db?:string
  workspace?:string
  parent?:string
}

// Only the host supplies the provider ID. Never enumerate session folders.
export async function bindAgy(home:string,base:string|undefined,workspace:string,id:string):Promise<AgyBinding|undefined> {
  if (!workspace || !uuid.test(id)) return
  const gemini=join(home,'.gemini')
  const cli={id,roots:['antigravity','antigravity-cli','antigravity-acp'].map(d=>({base:home,dir:join(gemini,d)}))}
  if (!base) return cli
  let db:DatabaseSync|undefined
  try {
    const file=join(base,'agent-session-domain.db')
    if (!await checked(base,file,true)) return cli
    const {DatabaseSync}=await import('node:sqlite')
    db=new DatabaseSync(file,{readOnly:true})
    db.exec('PRAGMA query_only=ON')
    const rows=db.prepare('SELECT r.session_id AS chat, j.workspace_id AS workspace, r.adopted_native_id AS adopted, '+
      "json_extract(record_json,'$.sessionId') AS owner, json_extract(record_json,'$.provider') AS provider, "+
      "json_extract(record_json,'$.location.workspaceId') AS location, json_extract(record_json,'$.conversationName') AS name, "+
      "json_extract(record_json,'$.providerHandleChain[#-1].handle') AS handle, "+
      "json_extract(record_json,'$.accountHome') AS account, json_extract(record_json,'$.launchedAccount.accountHome') AS launched "+
      'FROM agent_session_records r LEFT JOIN journal_chat_state j ON j.session_id=r.session_id '+
      "WHERE r.adopted_native_id=? OR (json_valid(record_json) AND json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId')=?) LIMIT 2"
    ).all(id,id)
    if (!rows.length) return cli
    const r=rows[0], chat=r.chat
    if (rows.length!==1 || typeof chat!=='string' || !chat || chat!==r.owner || r.provider!=='antigravity' ||
        r.location!==workspace || r.workspace!==workspace || (r.adopted!=null && r.adopted!==id)) return
    const h=JSON.parse(String(r.handle))
    if (h.agent!=='antigravity' || h.transport!=='acp' || h.nativeId!==id ||
        (h.provider!=null && h.provider!==r.provider) || (h.sessionId!=null && h.sessionId!==id)) return
    const hash=createHash('sha256').update(chat).digest('hex').slice(0,32)
    const roots=[{base,dir:join(base,'agy-sessions',hash)}]
    const trusted=[{base:home,dir:gemini},...['antigravity-agy-chat','antigravity-chat'].map(d=>({base,dir:join(base,d)}))]
    for (const raw of new Set([r.launched,r.account])) {
      if (!raw) continue
      const account=JSON.parse(String(raw))
      const root=trusted.find(t=>t.dir===account.path && account.variable==='GEMINI_HOME')
      if (!root) continue
      for (const d of [join('sessions',hash),'antigravity-cli','antigravity-acp']) {
        const dir=join(root.dir,d)
        if (!roots.some(t=>t.dir===dir)) roots.push({base:root.base,dir})
      }
    }
    return {id,roots,chat,workspace,db:file,name:typeof r.name==='string'?r.name:undefined}
  } catch { return undefined }
  finally { db?.close() }
}

async function checked(base:string,path:string,file=false) {
  const rel=relative(base,path)
  if (!rel || rel.startsWith('..') || rel.includes(':') || rel.startsWith(sep)) throw Error('Outside root')
  let current=base
  for (const part of ['',...rel.split(sep)]) {
    current=join(current,part)
    const stat=await fs.lstat(current).catch(e=>{if (e.code!=='ENOENT') throw e})
    if (!stat) return
    if (stat.isSymbolicLink() || (current===path && file ? !stat.isFile() || stat.nlink!==1 : !stat.isDirectory()))
      throw Error('Invalid source')
    if (current===path) {
      if (relative(await fs.realpath(base),await fs.realpath(path))!==rel) throw Error('Invalid source')
      return stat
    }
  }
}

async function discover(binding:AgyBinding) {
  const sources=[]
  for (const root of binding.roots) {
    const logs=join(root.dir,'brain',binding.id,'.system_generated','logs')
    if (!await checked(root.base,logs)) continue
    for (const kind of ['transcript_full','transcript']) {
      const mono=join(logs,kind+'.jsonl'), dir=join(logs,'chunks',kind)
      const files:string[]=[]
      if (await checked(logs,mono,true)) files.push(mono)
      else if (await checked(logs,dir)) {
        const names=(await fs.readdir(dir)).filter(n=>/\.jsonl$/i.test(n))
        if (names.length>256 || names.some(n=>!/^[\w-][\w.-]*\.jsonl$/i.test(n))) throw Error('Invalid chunks')
        const order=new Intl.Collator('en',{numeric:true})
        names.sort(order.compare)
        if (names.some((n,i)=>i && !order.compare(n,names[i-1]))) throw Error('Duplicate chunk')
        files.push(...names.map(n=>join(dir,n)))
      }
      if (!files.length) continue
      sources.push({root,files})
      break
    }
  }
  if (sources.length>1) throw Error('Conflicting transcripts')
  return sources[0]
}

type Slice=TurnRange & {identity:string; modified?:number}
const digest=(text:string)=>createHash('sha256').update(text).digest('hex')
function blank(file:string,identity:string):Cursor {
  return {file,identity,parser:new Transcript(),offset:0,modified:0,partial:Buffer.alloc(0),tail:Buffer.alloc(0),skipping:false}
}

// An ACP journal is a fallback, never a second stream of usage or tasks.
async function journal(b:AgyBinding,old?:Cursor,range?:Slice) {
  if (!b.db || !b.chat || !b.workspace || !await checked(b.roots[0]?.base??dirname(b.db),b.db,true)) return
  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(b.db,{readOnly:true})
  try {
    db.exec('PRAGMA query_only=ON')
    const rows=db.prepare("SELECT i.payload_json AS data FROM journal_items i JOIN journal_chat_state j ON "+
      "i.session_id=j.session_id AND i.epoch=j.epoch WHERE i.session_id=? AND j.workspace_id=? "+
      "AND i.hidden=0 AND i.root=1 AND i.subagent_row=0 AND (i.message_role='user' OR "+
      "(i.kind='tool-call' AND json_extract(i.payload_json,'$.body.name')='update_steps') OR "+
      "json_extract(i.payload_json,'$.body.providerFrame.provider')='antigravity') ORDER BY i.ordinal LIMIT 4097")
    const data:string[]=[]
    let size=0
    for (const row of rows.iterate(b.chat,b.workspace)) {
      if (typeof row.data!=='string' || (size+=row.data.length)>8*1024*1024 || data.length>=4096) return
      data.push(row.data)
    }
    const identity=digest(data.join('\n'))
    if (range && range.identity!==identity) return
    if (!range && old?.identity===identity) return old
    const cursor=blank(b.db,identity)
    for (let i=range?.start??0;i<(range?.end??data.length);i++) cursor.parser.acpItem(JSON.parse(data[i]),i)
    if (cursor.parser.turn.promptTitle) return cursor
  } finally { db.close() }
}

export async function readAgy(b:AgyBinding,old?:Cursor,valid=()=>true,range?:Slice):Promise<Cursor|undefined> {
  if (!uuid.test(b.id) || !valid()) return
  const source=await discover(b)
  if (!source) return journal(b,old,range)
  const {files,root}=source
  const segments=[]
  let size=0
  for (const file of files) {
    const st=await checked(root.base,file,true)
    if (!st || !valid()) return
    segments.push({file,st,start:size})
    size+=st.size
  }
  const last=segments.at(-1)!
  const identity=digest(JSON.stringify(segments.map(({file,st},i)=>[file,st.dev,st.ino,st.birthtimeMs,
    ...(i===segments.length-1?[]:[st.mtimeMs,st.size])])))
  if (range && (range.identity!==identity || size<range.end || (range.modified!=null && range.modified!==last.st.mtimeMs))) return
  if (old && (old.identity!==identity || old.offset>size || (old.offset===size && old.modified!==last.st.mtimeMs))) old=undefined
  if (old && old.offset===size) return old
  const cursor=blank(last.file,identity)
  cursor.modified=last.st.mtimeMs
  cursor.agyRoot=root
  cursor.parser.thread=b.id

  if (old) {
    cursor.parser=old.parser.fork()
    cursor.partial=old.partial
  }
  cursor.offset=old?.offset??range?.start??0
  const limit=range?.end??size
  for (const {file,st,start} of segments) {
    const end=Math.min(limit,start+st.size)
    if (end<=cursor.offset || start>=limit) continue
    const handle=await fs.open(file,'r')
    try {
      const check=await handle.stat()
      if (check.dev!==st.dev || check.ino!==st.ino || check.size!==st.size || check.mtimeMs!==st.mtimeMs) return
      if (old?.tail.length) {
        const probe=Buffer.alloc(old.tail.length)
        await handle.read(probe,0,probe.length,cursor.offset-start-probe.length)
        if (!probe.equals(old.tail)) return readAgy(b,undefined,valid)
        cursor.tail=probe
      }
      const buffer=Buffer.allocUnsafe(Math.min(512*1024,end-cursor.offset))
      while (cursor.offset<end) {
        if (!valid()) return
        const n=Math.min(buffer.length,end-cursor.offset)
        if ((await handle.read(buffer,0,n,cursor.offset-start)).bytesRead!==n) return
        const chunk=buffer.subarray(0,n)
        cursor.tail=Buffer.from(Buffer.concat([cursor.tail,chunk.subarray(-128)]).subarray(-128))
        for (let pos=0;pos<n;) {
          const nl=chunk.indexOf(10,pos)
          const part=chunk.subarray(pos,nl<0?n:nl)
          if (part.length+cursor.partial.length>1048576) return
          const line=cursor.partial.length?Buffer.concat([cursor.partial,part]):part
          if (nl<0) cursor.partial=Buffer.from(line)
          else cursor.parser.agyLine(line.toString('utf8'),cursor.offset+nl-line.length)
          if (nl<0) break
          cursor.partial=Buffer.alloc(0)
          pos=nl+1
        }
        cursor.offset+=n
      }
      if (end<limit) {
        if (cursor.partial.length) return
        cursor.tail=Buffer.alloc(0)
      }
    } finally { await handle.close() }
  }
  if (b.parent && (cursor.parser.parentThread!==b.parent || cursor.parser.history || cursor.parser.turn.promptTitle!=='子任务')) return
  return valid()?cursor:undefined
}
