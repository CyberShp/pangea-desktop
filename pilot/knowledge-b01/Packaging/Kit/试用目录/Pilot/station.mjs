#!/usr/bin/env node
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {isAbsolute,join,resolve} from 'node:path'
import {once} from 'node:events'
import {binary,verify,verifyTrial} from './payload.mjs'

process.umask(0o077)
const [action,base,config,...extra]=process.argv.slice(2)
assert(['check','open'].includes(action)&&base&&isAbsolute(base)&&config&&isAbsolute(config)&&!extra.length,
  '用法 node station.mjs check 或 open 试用副本绝对路径 个人连接文件绝对路径')
await verify()
await verifyTrial(base)
const {teamConnection}=await import('./app/node_modules/dsh-pangea-companion/src/knowledge-connection.js')
const connection=teamConnection(config)
try{
  const {team,index,sequence}=await connection.call('catalog',{summary:true})
  const current=sequence??index?.sequence
  assert(Number.isSafeInteger(current)&&current>=0,'团队目录状态异常')
  assert.equal(team.id,connection.teamId)
  console.log(JSON.stringify({ok:true,team:team.id,name:team.name,member:connection.member,role:connection.role,sequence:current}))
}finally{
  connection.close()
}
if(action==='open'){
  assert(process.platform==='win32','开发版启动器仅用于 Windows')
  const local=process.env.LOCALAPPDATA
  assert(local&&isAbsolute(local),'需要个人本地配置目录')
  const profile=join(local,'PANGEA-Team','profiles',connection.teamId,connection.member)
  const env={...process.env}
  for(const k of Object.keys(env)){
    if(/^(?:PANGEA_(?:TEAM_.*|USER_DATA_DIR|KNOWLEDGE_HOME|VERIFY_ROOT|WORKSPACE_ROOT|DATA_ROOT|RUNTIME_ROOT|PYTHON|REQUIRE_.*)|DSH_HOME|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/i.test(k))delete env[k]
  }
  Object.assign(env,{PANGEA_TEAM_CONNECTION:resolve(config),PANGEA_USER_DATA_DIR:profile,DSH_HOME:join(profile,'harness'),
    PANGEA_REQUIRE_TERMINAL_PROOF:'1',PANGEA_REQUIRE_VERIFIED_GUIDES:'1'})
  const proc=spawn(join(base,binary),['--user-data-dir='+profile],{env,cwd:base,stdio:'ignore',detached:true,windowsHide:false})
  await once(proc,'spawn')
  proc.unref()
}
