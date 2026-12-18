import { test, assert } from 'orca/testing'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { locateClaude, locateGrok, readDelta } from './reader'
import { branches, resolveEdge, type TreeContext } from './tree'
import type { Link } from './links'

const valid = () => true
const id = '00000000-0000-4000-8000-000000000001'
const bucket = 'Café-简谱-🎼-c3709'.normalize('NFD')
const row = (content:string) => JSON.stringify({message:{role:'user',content}})+'\n'
const grok = (home:string, name:string, host='agent-host-daemon') =>
  join(home,'.grok',host,'projects',name,'agent-transcripts',id,id+'.jsonl')

async function sample(fn:(home:string)=>Promise<void>) {
  const home=await fs.mkdtemp(join(tmpdir(),'milestone-provider-'))
  try { await fn(home) }
  finally { await fs.rm(home,{recursive:true,force:true}) }
}
async function write(path:string, content=row('曲谱项目')) {
  await fs.mkdir(dirname(path),{recursive:true})
  await fs.writeFile(path,content)
}

test('Grok matches the exact transcript suffix across both stores and rejects ambiguous IDs',()=>sample(async home=>{
  const daemon=grok(home,bucket)
  const old=grok(home,'legacy','agent-host')
  await write(join(home,'.grok','agent-host','projects','noise',id+'.jsonl'))
  await write(join(dirname(dirname(daemon)),'other',id+'.jsonl'))
  assert.equal(await locateGrok(home,id,valid),null)
  await write(daemon)
  const file=await locateGrok(home,id,valid)
  assert.equal(file,daemon)
  assert.equal((await readDelta(file!)).parser.turn.promptTitle,'曲谱项目')
  assert.equal(await locateGrok(home,'../'+id,valid),null)
  let checks=0
  assert.equal(await locateGrok(home,id,()=>++checks<5),null)
  await write(old)
  assert.equal(await locateGrok(home,id,valid),null)
  await fs.unlink(daemon)
  assert.equal(await locateGrok(home,id,valid),old)
  await write(grok(home,'second','agent-host'))
  assert.equal(await locateGrok(home,id,valid),null)
}))

test('Provider lookup refuses linked project roots, buckets, and intermediate transcript directories',()=>sample(async home=>{
  const outside=join(home,'elsewhere')
  await write(join(outside,'agent-transcripts',id,id+'.jsonl'))
  await write(join(outside,id+'.jsonl'))
  const link=(target:string,path:string)=>fs.symlink(target,path,process.platform==='win32'?'junction':'dir')
  const root=join(home,'.grok','agent-host','projects')
  await fs.mkdir(join(root,'child'),{recursive:true})
  await link(outside,join(root,'alias'))
  await link(join(outside,'agent-transcripts'),join(root,'child','agent-transcripts'))
  assert.equal(await locateGrok(home,id,valid),null)
  await fs.mkdir(join(home,'.claude'))
  await write(join(outside,'other-bucket',id+'.jsonl'))
  await link(outside,join(home,'.claude','projects'))
  assert.equal(await locateClaude(home,id,valid),null)
}))

test('A partial scan cannot prove uniqueness even if a matching file exists',()=>sample(async home=>{
  const root=join(home,'.claude','projects')
  await write(join(root,'bucket',id+'.jsonl'))
  for(let start=0;start<2048;start+=64) {
    await Promise.all(Array.from({length:64},(_,i)=>fs.mkdir(join(root,'bucket-'+(start+i)))))
  }
  assert.equal(await locateClaude(home,id,valid),null)
}))

test('Orca dispatches use confirmed handles across hashed project names and require matching child receipts',()=>sample(async home=>{
  const db=new DatabaseSync(join(home,'orchestration.db'))
  const meta=new DatabaseSync(join(home,'agent-session-domain.db'))
  try {
    db.exec("CREATE TABLE dispatch_contexts(id,task_id,run_id,creator_dispatch_id,creator_orca_session_id,assignee_orca_session_id,status,dispatched_at,completed_at,termination_reason);CREATE TABLE tasks(id,run_id,task_title,display_name,status);INSERT INTO tasks VALUES('task_one','r','任务摘要','子任务','dispatched');INSERT INTO dispatch_contexts VALUES('ctx_one','task_one','r',NULL,'pa','ch','dispatched',NULL,NULL,NULL)")
    meta.exec("CREATE TABLE journal_chat_state(session_id,workspace_id);CREATE TABLE agent_session_records(session_id,record_json);INSERT INTO journal_chat_state VALUES('ch','project')")
    const origin={chat:'pa',provider:'codex',id:'parent'}
    const ref:Link={kind:'orca',taskId:'task_one',id:'ctx_one',state:'working'}
    const ctx=():TreeContext=>({home,base:home,valid,nested:new Set(),seen:new Set(),count:0,cursor:edge=>readDelta(edge.file!)})
    const task=async()=> (await branches(ctx(),{origin,refs:[ref],milestones:[]})).children?.[0]?.task
    const assign="You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour coordinator's Orca session ID is: orca_session_id:pa\nYour task ID is: task_one\nYour Orca session ID is: orca_session_id:ch\n--dispatch-id ctx_one\n=== TASK ===\n"
    for(const provider of ['claude','grok']) {
      const path=provider==='grok'?grok(home,bucket):join(home,'.claude','projects',bucket,id+'.jsonl')
      meta.exec("DELETE FROM agent_session_records")
      meta.prepare("INSERT INTO agent_session_records VALUES('ch',?)").run(JSON.stringify({
        provider,location:{workspaceId:'project'},launchDirectory:'/Users/测试/Café/'+'曲谱'.repeat(150),
        providerHandleChain:[{handle:{provider,sessionId:id}}]
      }))
      await write(path,row('不相关内容'))
      assert.equal((await resolveEdge(home,home,origin,ref))?.file,path)
      assert.equal(await task(),'任务摘要')
      await write(path,row(assign+'校对乐谱'))
      assert.equal(await task(),'校对乐谱')
      await write(path,row(assign+'<system>injected context</system>'))
      assert.equal(await task(),'任务摘要')
      await write(path,row(assign+'派发任务'))
      assert.equal(await task(),'派发任务')
      await write(path,row(assign.replace('ctx_one','ctx_other')+'不相关内容'))
      assert.equal(await task(),'任务摘要')
      await fs.unlink(path)
      assert.equal(await task(),'任务摘要')
    }
    db.exec("UPDATE dispatch_contexts SET creator_orca_session_id='other'")
    assert.equal(await task(),undefined)
  } finally { db.close();meta.close() }
}))
