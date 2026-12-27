#!/usr/bin/env node
// Single-process administration. The HTTPS listeners remain separate. Both
// disappear if the service crashes. A cold start first audits the stopped store.
import {mkdir} from 'node:fs/promises'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {absolute,ensure,load,run,folder,disjoint,bytes,sha} from './shared.mjs'
import {preflight} from './recovery.mjs'
import {start as reader} from '../Portal/server.mjs'

export async function manage(action,config,origin,batch,...extra){
  ensure(['check','serve'].includes(action)&&config&&origin&&!extra.length,
    '用法 node Continuity/team-service.mjs check 或 serve，依次提供服务配置绝对路径、阅读地址和可选的批次文件绝对路径')
  const file=absolute(config)
  if(batch)absolute(batch)
  process.env.PANGEA_REQUIRE_TERMINAL_PROOF='1'
  process.env.PANGEA_REQUIRE_VERIFIED_GUIDES='1'
  const lib=await load()
  const {connectionSettings}=await lib('knowledge-connection')
  const {readMembers,startKnowledgeService}=await lib('knowledge-service')
  const {teamIdentity}=await lib('team-knowledge')
  const raw=await bytes(file)
  const {config:cfg,resolvePath}=connectionSettings(file)
  ensure(Number.isInteger(cfg.port)&&cfg.port>=1&&cfg.port<=65535,'协作服务需要固定的有效端口')
  ensure(cfg.separateReview===undefined||typeof cfg.separateReview==='boolean','分人审核开关必须是布尔值')
  ensure(cfg.allowIsolatedRehearsal===undefined||typeof cfg.allowIsolatedRehearsal==='boolean','隔离复演开关必须是布尔值')
  const source=await folder(resolvePath(cfg.source)),state=resolvePath(cfg.state)
  ensure((await teamIdentity(source))?.id===cfg.teamId,'团队编号与知识库不一致')
  disjoint(source,state)
  const roster=await readMembers(resolvePath(cfg.members))
  const roles={reader:0,contributor:0,maintainer:0}
  for(const row of roster.values())roles[row.role]++
  await mkdir(state,{recursive:true,mode:0o700})
  const inventory=await preflight(file,lib)
  ensure(inventory.configDigest===sha(raw),'配置已改变，请重新检查')
  const warnings=[]
  if(!cfg.separateReview)warnings.push('尚未开启分人审核')
  if(roles.maintainer<2)warnings.push('维护者不足两人，请确认审核与替补安排')
  if(inventory.activeLog.unanswered.length)warnings.push('审计有缺少回执的请求，请核对可见结果')
  if(inventory.published&&inventory.activeLog.missing)warnings.push('已有内容但没有服务写入记录，请确认导入来源与状态目录')
  if(inventory.orphans||inventory.tempFiles)warnings.push('存在未引用的对象或临时文件，请按恢复手册核对')
  const summary={teamId:inventory.teamId,sequence:inventory.sequence,published:inventory.published,
    pending:inventory.pending,revoked:inventory.revoked,roles,origin,servicePort:cfg.port,
    separateReview:cfg.separateReview===true,isolatedRehearsal:cfg.allowIsolatedRehearsal===true,warnings}
  const checkOnly=action==='check'
  let reading,writer
  try{
    reading=await reader(file,origin,batch,checkOnly)
  }catch(e){
    if(e.code==='EADDRINUSE')ensure(false,'阅读端口已被占用，请先检查正在运行的服务')
    ensure(false,'请核对阅读地址、端口、证书、配套私钥、名册和接入批次')
  }
  if(checkOnly)return {status:'checked',...summary}
  try{
    ensure(sha(await bytes(file))===inventory.configDigest,'配置已改变，请重新检查')
    writer=await startKnowledgeService(file)
  }catch(e){
    await reading.close()
    if(e.code==='EADDRINUSE')ensure(false,'协作端口已被占用，已关闭本次阅读入口')
    throw e
  }
  let closed
  return {report:{status:'online',...summary},close:()=>closed??=Promise.all([reading.close(),writer.close()])}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))run(async()=>{
  const service=await manage(...process.argv.slice(2))
  if(!service.close)return service
  const stop=()=>service.close().catch(()=>{console.error('请检查服务关闭状态');process.exitCode=1})
  process.on('SIGINT',stop)
  process.on('SIGTERM',stop)
  return service.report
})
