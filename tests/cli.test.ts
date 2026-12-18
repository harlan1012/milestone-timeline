import { assert, test } from 'orca/testing'
import { Links } from './links'
import { actionLabel, Transcript } from './parser'

const launchers = [
  'orca', 'orca.exe', 'orca-ide', 'orca-dev', 'orca.cmd',
  '/usr/local/bin/orca', '/opt/orca-ide/bin/orca-ide', '"/Applications/Orca Preview.app/Contents/Resources/bin/orca"',
  "    & 'C:\\Program Files\\Orca\\bin\\orca.exe'", 'C:\\Apps\\Orca\\bin\\ORCA.EXE',
  '$ORCA_CLI_COMMAND', '"$ORCA_CLI_COMMAND"', '"${ORCA_CLI_COMMAND}"',
  '& $env:ORCA_CLI_COMMAND', '& "$env:ORCA_CLI_COMMAND"', '"%ORCA_CLI_COMMAND%"'
]

function receipt(command:string, tool='exec_command', input:unknown={cmd:command}) {
  const links=new Links()
  links.call({id:'call',input},tool)
  links.output('call',{ok:true,result:{number:12, dispatchId:'ctx_child', taskId:'task_read'}})
  return links
}

test('direct Orca commands accept the packaged launchers and explicit CLI variable on all platforms',()=>{
  for (const cli of launchers) {
    assert.deepEqual([...receipt(cli+' bot item add --title sample').items],[12])
    assert.deepEqual([...receipt(cli+' bot item set 12 --status waiting').items],[12])
    assert.equal(receipt(cli+' bot item set 14 --status waiting').items.size,0)
    assert.equal(receipt(cli+' orchestration dispatch').nodes.get('ctx_child')?.taskId,'task_read')
    assert.equal(actionLabel('Bash',{command:cli+' orchestration worker-start --spec sample'}),'派发子任务')
    assert.equal(actionLabel('PowerShell',{command:cli+' orchestration check task_read --wait'}),'等待子任务')
    assert.equal(actionLabel('run_command',{CommandLine:cli+' plugin test .'}),'运行测试')
  }
})

test('a standalone command in a script can bind an item with a matching receipt, without labelling the script',()=>{
  const cmd="$ErrorActionPreference='Stop'\r\n& 'C:\\Program Files\\Orca\\bin\\orca.exe' bot item set 12 --status waiting\r\n"
  const transcript=new Transcript()
  transcript.line(JSON.stringify({type:'function_call',name:'exec_command',call_id:'first',arguments:JSON.stringify({cmd})}))
  transcript.line(JSON.stringify({type:'function_call_output',call_id:'first',output:'item 12 · Waiting · sample · Home'}))
  assert.deepEqual([...transcript.links.items],[12])
  assert.equal(transcript.turn.action,'执行命令')
  const wrapped='text(await tools.exec_command({cmd:"orca-ide orchestration worker-start --json"}))'
  assert.equal(receipt(wrapped,'functions.exec',wrapped).nodes.size,1)
  assert.equal(actionLabel('functions.exec',wrapped),'执行命令')
})

test('lookalike launchers, quoted examples and other tools do not mint item or dispatch receipts',()=>{
  for (const prefix of ['echo orca','printf "orca-ide','not-orca','orca-ide-copy','orca.exe.sh',
    '/usr/bin/fakeorca','https://example.org/orca','"bin/orca"','$OTHER_CLI_COMMAND',
    '"$env:ORCA_CLI_COMMAND_BACKUP"',"'$ORCA_CLI_COMMAND'",'orca --help; orca','orca && orca']) {
    assert.equal(receipt(prefix+' bot item add').items.size,0)
    assert.equal(receipt(prefix+' orchestration dispatch').nodes.size,0)
    assert.equal(actionLabel('exec_command',{cmd:prefix+' plugin test .'}),'执行命令')
  }
  assert.equal(receipt('orca-ide bot item addendum').items.size,0)
  assert.equal(receipt('orca-ide bot item set 12-extra').items.size,0)
  assert.equal(receipt('orca-ide orchestration worker-start-other').nodes.size,0)
  assert.equal(receipt('orca-ide bot item add','Read').items.size,0)
  assert.equal(receipt('orca-ide bot item add && echo ok').items.size,0)
  const example='echo \'text(await tools.exec_command({cmd:"orca-ide orchestration dispatch"}))\''
  assert.equal(receipt(example,'functions.exec',example).nodes.size,0)
  assert.equal(actionLabel('Bash','orca-ide orchestration check --wait-timeout 5'),'执行命令')
  assert.equal(actionLabel('Bash','orca-ide plugin test .; cat secrets'),'执行命令')
})
