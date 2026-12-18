import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { promises as fs } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import activate, { orcaDataDir, start, deactivate } from './worker'
import { readDelta, providerRoot } from './reader'
import type { WorkspaceSnapshot } from './protocol'

test('Orca desktop paths use the native spelling and current profile only', () => {
  const resolve = orcaDataDir
  assert.equal(resolve('D:\\用户\\A', 'win32', {}), 'D:\\用户\\A\\AppData\\Roaming\\orca')
  assert.equal(resolve('C:\\Home', 'win32', {APPDATA:'D:\\A B'}), 'D:\\A B\\orca')
  assert.equal(resolve('/Users/用户 A', 'darwin', {XDG_CONFIG_HOME:'/tmp/wrong'}),
    '/Users/用户 A/Library/Application Support/orca')
  assert.equal(resolve('/home/a', 'linux', {}), '/home/a/.config/orca')
  assert.equal(resolve('/home/a', 'linux', {XDG_CONFIG_HOME:'/custom/config/'}), '/custom/config/orca')
  assert.equal(resolve('/home/a', 'linux', {XDG_CONFIG_HOME:'relative'}), '/home/a/.config/orca')
  assert.equal(resolve('/home/a', 'freebsd', {}), undefined)
  for (const platform of ['win32','darwin','linux'] as const) {
    const home = platform==='win32'?'C:\\home':'/home/test'
    const isolated = platform==='win32'?'D:\\实例 2':'/isolated/实例 2'
    assert.equal(resolve(home,platform,{ORCA_USER_DATA_PATH:isolated,APPDATA:home,XDG_CONFIG_HOME:home}),isolated)
    for (const bad of ['', '.', 'relative/path', isolated+'\0', platform==='win32'?'C:\\':'/']) {
      assert.equal(resolve(home,platform,{ORCA_USER_DATA_PATH:bad}),undefined)
    }
  }
})

const lines = (...rows:object[]) => rows.map(v=>JSON.stringify(v)+'\n').join('')
const ask = (content:string) => ({message:{role:'user',content}})
const now = 1800000000000
const chat = 'chat-main'
const workspaceId = 'folder:W'
function database(path:string, seed:(db:DatabaseSync)=>void) {
  const db=new DatabaseSync(path)
  try { seed(db) } finally { db.close() }
}

async function fixtures(home:string, dir:string, cli:string) {
  const agyId=randomUUID(), agyChat='chat-agy'
  const profile=join(dir,'profiles','active')
  await fs.mkdir(profile,{recursive:true})
  await fs.writeFile(join(dir,'orca-profile-index.json'),JSON.stringify({activeProfileId:'active'}))
  database(join(profile,'profile-state.db'),db=>{
    db.exec('CREATE TABLE profile_state_documents(domain,payload)')
    db.prepare('INSERT INTO profile_state_documents VALUES (?,?)').run('bots',
      JSON.stringify([{folderWorkspaceId:'W',chatSessionId:chat}]))
  })
  database(join(dir,'agent-session-domain.db'),db=>{
    db.exec('CREATE TABLE journal_chat_state(session_id,workspace_id,epoch);'+
      'CREATE TABLE agent_session_records(session_id,record_json,adopted_native_id);'+
      'CREATE TABLE journal_items(session_id,epoch,ordinal,hidden,root,subagent_row,message_role,kind,payload_json)')
    for (const [sessionId,conversationName,provider,id] of [[chat,'Home','codex','A'],
      ['chat-group','项目群','codex','B'],[agyChat,'设计','antigravity',agyId]]) {
      const handle=provider==='antigravity'?{provider,agent:provider,transport:'acp',nativeId:id}:{provider,threadId:id}
      db.prepare('INSERT INTO journal_chat_state VALUES(?,?,1)').run(sessionId,workspaceId)
      db.prepare('INSERT INTO agent_session_records VALUES(?,?,?)').run(sessionId,JSON.stringify({
        sessionId,provider,conversationName,location:{workspaceId},providerHandleChain:[{handle}]
      }),provider==='antigravity'?id:null)
    }
    const add=db.prepare('INSERT INTO journal_items VALUES(?,1,?,0,1,0,?,?,?)')
    const msg={kind:'message',role:'user',blocks:[{type:'text',text:'检查'}]}
    const tool={kind:'tool-call',name:'update_steps',state:'completed',input:{planId:'acp-plan:test',
      steps:[{title:'恢复进度',status:'done'}]}}
    add.run(agyChat,0,'user','message',JSON.stringify({observedAt:now,body:msg}))
    add.run(agyChat,1,'assistant','tool-call',JSON.stringify({observedAt:now+1,body:tool}))
  })
  database(join(dir,'bot-items.sqlite'),db=>db.exec("CREATE TABLE items(uid,number,chat_id,title,status);"+
    "CREATE TABLE item_links(item_uid,kind,ref);INSERT INTO items VALUES('i',5,'chat-main','准备发布','working');"+
    "INSERT INTO item_links VALUES('i','dispatch','ctx_demo')"))
  database(join(dir,'orchestration.db'),db=>db.exec("CREATE TABLE tasks(id,run_id,task_title,display_name,status);"+
    "CREATE TABLE dispatch_contexts(id,task_id,run_id,creator_dispatch_id,creator_orca_session_id,assignee_orca_session_id,"+
    "status,dispatched_at,completed_at,termination_reason,origin_ref);"+
    "INSERT INTO tasks VALUES('task_book','r','构建','助手','dispatched');"+
    "INSERT INTO dispatch_contexts VALUES('ctx_demo','task_book','r',NULL,'chat-main',NULL,'dispatched',NULL,NULL,NULL,'bot-item:i')"))
  const root=providerRoot(home,'codex')!
  await fs.mkdir(root,{recursive:true})
  const cmd=cli+' orchestration worker-start'
  await fs.writeFile(join(root,'A.jsonl'),lines({type:'session_meta',payload:{id:'A'}},ask('执行发布'),
    {type:'response_item',payload:{type:'function_call',call_id:'w',name:'exec_command',arguments:JSON.stringify({cmd})}},
    {type:'response_item',payload:{type:'function_call_output',call_id:'w',
      output:JSON.stringify({ok:true,result:{dispatchId:'ctx_demo',taskId:'task_book'}})}}))
  await fs.writeFile(join(root,'B.jsonl'),lines({type:'session_meta',payload:{id:'different'}},ask('其他会话不应显示')))
  const hash=createHash('sha256').update(agyChat).digest('hex').slice(0,32)
  const logs=join(dir,'agy-sessions',hash,'brain',agyId,'.system_generated','logs')
  return {agyId,logs}
}

// Exercise actual SQLite reads and worker messages under the three directory
// layouts. Native path construction is tested separately from the fixture mount.
for (const platform of ['win32','darwin','linux'] as const) {
  test(platform+' profile resolves titles, verified items, dispatches, agy fallback and transcripts',async()=>{
    const home=await fs.mkdtemp(join(tmpdir(),'milestone-layout-'))
    try {
      const base=platform==='win32'?'C:\\test':'/test'
      const path=platform==='win32'?win32:posix
      const root=orcaDataDir(base,platform,{})!
      const dir=join(home,...path.relative(base,root).split(path.sep))
      const {agyId,logs}=await fixtures(home,dir,platform==='linux'?'orca-ide':'orca')
      const agents=['A','B',agyId].map(sessionId=>({sessionId,terminalId:null,agent:sessionId===agyId?'agy':'codex',
        title:'兜底',state:'working',stateStartedAt:now}))
      const handlers:Record<string,()=>Promise<WorkspaceSnapshot>>={}
      const register=(id:string,fn:typeof handlers[string])=>{handlers[id]=fn;return {dispose(){}}}
      const api={api:{minor:10},panels:{handle:register,post(){}},events:{on:register},commands:{register},
        host:{call:async(method:string)=>method==='agents.list'?{agents}:{workspaceId,displayName:'W',branch:'',terminals:[]}}}
      const run=(metadataDir:string)=>{
        start(api as unknown as OrcaWorkerApi,home,{metadataDir,readDelta,now:Date.now,setTimeout,clearTimeout,watch:()=>{throw Error()}})
        return handlers['milestone.load']()
      }
      let data:WorkspaceSnapshot
      if (platform===process.platform) {
        const keys=['HOME','USERPROFILE','APPDATA','XDG_CONFIG_HOME','ORCA_USER_DATA_PATH']
        const previous=keys.map(key=>process.env[key])
        try {
          for (const key of keys) delete process.env[key]
          process.env.HOME=process.env.USERPROFILE=home
          assert.equal(homedir(),home)
          activate(api as unknown as OrcaWorkerApi)
          data=await handlers['milestone.load']()
          assert.equal(data.sessions[0].sessionTitle,'主聊天')
          process.env.ORCA_USER_DATA_PATH=join(home,'isolated')
          activate(api as unknown as OrcaWorkerApi)
          const isolated=await handlers['milestone.load']()
          assert.equal(isolated.sessions[0].sessionTitle,'兜底')
          assert.ok(!JSON.stringify(isolated).includes('准备发布'))
          process.env.ORCA_USER_DATA_PATH=dir
          activate(api as unknown as OrcaWorkerApi)
          data=await handlers['milestone.load']()
        } finally {
          keys.forEach((key,i)=>{
            if (previous[i]===undefined) delete process.env[key]
            else process.env[key]=previous[i]
          })
        }
      } else data=await run(dir)
      assert.deepEqual(data.sessions.map(s=>s.sessionTitle),['主聊天','项目群','设计'])
      assert.equal(data.sessions[0].homeChat,true)
      assert.equal(data.sessions[1].homeChat,undefined)
      assert.equal(data.sessions[0].milestones[0].title,'准备发布')
      assert.equal(data.sessions[0].children?.length,1)
      assert.ok(!JSON.stringify(data).includes('其他会话不应显示'))
      assert.equal(data.sessions[2].milestones[0].title,'恢复进度')
      await fs.mkdir(logs,{recursive:true})
      await fs.writeFile(join(logs,'transcript.jsonl'),lines(
        {type:'USER_INPUT',step_index:0,source:'USER_EXPLICIT',content:'<USER_REQUEST>检查</USER_REQUEST>'},
        {type:'PLANNER_RESPONSE',source:'MODEL',step_index:1,tool_calls:[{name:'update_steps',
          args:{steps:[{title:'新计划',status:'active'}]}}]}))
      const plan=(await handlers['milestone.load']()).sessions[2].milestones
      assert.deepEqual(plan.map(m=>[m.title,m.status]),[['新计划','active']])
      const other=await run(join(home,'unavailable'))
      assert.ok(!JSON.stringify(other).includes('准备发布'))
      assert.ok(!JSON.stringify(other).includes('新计划'))
      assert.equal(other.sessions[0].sessionTitle,'兜底')
      assert.equal(other.sessions[0].children,undefined)
    } finally {
      deactivate()
      await fs.rm(home,{recursive:true,force:true})
    }
  })
}
