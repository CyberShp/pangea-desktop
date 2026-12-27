#!/usr/bin/env node
import {createReadStream} from 'node:fs'
import {mkdir,readdir,lstat,readFile} from 'node:fs/promises'
import {createInterface} from 'node:readline'
import {join,resolve,dirname} from 'node:path'
import {createSecureContext,checkServerIdentity} from 'node:tls'
import {verify,checksum} from './payload.mjs'
import {check,absolute,bytes,create,parse,exists,replace,publicPEM,message} from './team-ops.mjs'
process.umask(0o077)
await verify()
const {connectionSettings}=await import('./app/node_modules/dsh-pangea-companion/src/knowledge-connection.js')
const {readMembers}=await import('./app/node_modules/dsh-pangea-companion/src/knowledge-service.js')
const {inspectTeam,prepareConnections}=await import('./app/node_modules/dsh-pangea-companion/src/knowledge-administration.js')
const {teamIdentity}=await import('./app/node_modules/dsh-pangea-companion/src/team-knowledge.js')
const docOf=(id,role,info)=>({schema:1,teamId:info.teamId,origin:info.origin,member:id,role,
  ca:'team-ca.pem',cert:'member.pem',key:'member.key',...(info.offerRehearsal===true?{offerRehearsal:true}:{})})
async function roster(file) {
  const before=await bytes(file)
  const list=await readMembers(file)
  check(before.equals(await bytes(file)),'读取期间名册发生变化')
  const map=new Map(),counts={reader:0,contributor:0,maintainer:0}
  for(const [sha256,{member,role}] of list){
    map.set(member,{role,sha256})
    counts[role]++
  }
  return {raw:before,sha:checksum(before),map,counts}
}
async function issue(input,output) {
  const original=await bytes(input)
  const config=await parse(input)
  const ca=await publicPEM(resolve(dirname(input),config.ca),true)
  const batch=await prepareConnections(input,output)
  const current=await roster(join(output,'members.json'))
  check(batch.roster===current.sha&&original.equals(await bytes(input)),'生成期间名册或配置已变化')
  const near=[]
  const root=join(output,'profiles')
  await mkdir(root,{mode:0o700})
  for(const {member,role,cert} of config.members){
    const part=join(root,'account-'+member)
    const issued=await publicPEM(resolve(dirname(input),cert))
    const expected=current.map.get(member)
    check(issued.sha256===expected.sha256&&role===expected.role,'签发期间证书或角色有变化')
    const doc=docOf(member,role,config)
    check(JSON.stringify(await parse(join(output,'connection-'+member+'.json')))===JSON.stringify(doc),'待分发配置内容与本次申请不符')
    await mkdir(part,{mode:0o700})
    await create(join(part,'connection.json'),doc)
    await create(join(part,'member.pem'),issued.raw)
    await create(join(part,'team-ca.pem'),ca.raw)
    if(issued.remainingDays<30)near.push({member,days:issued.remainingDays})
  }
  const receipt={...batch,ca:checksum(ca.raw),offerRehearsal:config.offerRehearsal===true,caDays:ca.remainingDays,expiresWithin30Days:near}
  await create(join(output,'issued.json'),receipt)
  return {issued:batch.total,roles:batch.roles,teamId:batch.teamId,origin:batch.origin,newDigest:batch.roster,caFileSHA256:receipt.ca,expiring:near.length,caDays:ca.remainingDays}
}
async function settings(file){
  const {config,resolvePath,tls}=connectionSettings(file)
  createSecureContext(tls)
  const {teamId}=config
  const source=resolvePath(config.source),state=resolvePath(config.state)
  const identity=await teamIdentity(source)
  check(identity?.id===teamId,'团队编号不匹配')
  const rosterPath=resolvePath(config.members)
  check(config.separateReview===undefined||typeof config.separateReview==='boolean','分人审核配置必须为布尔值')
  return {source,state,teamId,rosterPath,separateReview:config.separateReview===true,
    cert:resolvePath(config.cert),ca:resolvePath(config.ca),serverCa:resolvePath(config.serverCa??config.ca)}
}
function warningsFor(counts,separateReview){
  if(!counts.maintainer)return ['名册中没有维护者，将无法发布和停用']
  return separateReview&&counts.maintainer===1?['已开启分人审核，只有一位维护者，维护者自己的提案将无法发布']:[]
}
async function differences(service,batch,oldHash,newHash) {
  const {rosterPath,teamId,cert,serverCa,separateReview}=await settings(service)
  const before=await roster(rosterPath)
  const info=await parse(join(batch,'issued.json'))
  check(info.teamId===teamId,'不能将其他团队的名册应用到当前服务')
  check(checksum((await publicPEM(serverCa,true)).raw)===info.ca,'服务与分发文件中的服务端 CA 不一致')
  const goal=new URL(info.origin)
  check(goal.origin===info.origin&&goal.protocol==='https:'&&
    !checkServerIdentity(goal.hostname.replace(/^\[|\]$/g,''),(await publicPEM(cert)).leaf.toLegacyObject()),'新访问地址与服务证书不匹配')
  const after=await roster(join(batch,'members.json'))
  check(info.roster===after.sha&&after.map.size===info.total,'名册与签发记录不匹配')
  const changes=[]
  for(const member of new Set([...before.map.keys(),...after.map.keys()])){
    const a=before.map.get(member),b=after.map.get(member)
    if(b){
      const path=join(batch,'profiles','account-'+member)
      const issued=await publicPEM(join(path,'member.pem'))
      const profile=await parse(join(path,'connection.json'))
      check(issued.sha256===b.sha256&&checksum(await bytes(join(path,'team-ca.pem')))===info.ca&&
        JSON.stringify(profile)===JSON.stringify(docOf(member,b.role,info)),'成员配置与名册不一致')
    }
    if(!a||!b||a.role!==b.role||a.sha256!==b.sha256)changes.push({member,from:a?.role||'absent',to:b?.role||'absent',
      certificateChanged:Boolean(a&&b&&a.sha256!==b.sha256)})
  }
  const result={teamId,oldDigest:before.sha,newDigest:after.sha,changes,roles:after.counts,
    separateReview,warnings:warningsFor(after.counts,separateReview)}
  if(oldHash){
    check(before.sha===oldHash&&after.sha===newHash,'名册与确认的变更计划不一致')
    check(before.sha!==after.sha,'当前名册已是目标版本')
    result.applied=await replace(rosterPath,after.raw,oldHash,async temp=>{
      check((await roster(temp)).sha===newHash,'暂存名册校验失败')
    })
  }
  return result
}
async function operations(file){
  const count={requested:0,completed:0,refused:0,incomplete:0,invalid:0}
  const pending=new Set()
  const stat=await exists(file)
  if(!stat)return count
  check(stat.isFile(),'审计记录应是普通文件')
  const stream=createReadStream(file,{encoding:'utf8'})
  try{
    for await(const line of createInterface({input:stream,crlfDelay:Infinity})){
      try{
        const item=JSON.parse(line)
        check(typeof item.id==='string'&&['requested','completed','refused'].includes(item.state),'写入记录格式异常')
        if(item.state==='requested'){
          check(!pending.has(item.id),'重复提交记录')
          pending.add(item.id)
        }else check(pending.delete(item.id),'无对应请求记录')
        count[item.state]++
      }catch{count.invalid++}
    }
  }finally{stream.destroy()}
  count.incomplete=pending.size
  count.examples=[...pending].slice(0,10)
  return count
}
async function doctor(file){
  const {source,state,teamId,rosterPath,cert,ca,serverCa,separateReview}=await settings(file)
  const rosterNow=await roster(rosterPath)
  const library=await inspectTeam(source)
  const log=await operations(join(state,'operations.jsonl'))
  const warnings=[]
  const caDays=(await publicPEM(ca,true)).remainingDays,serverDays=(await publicPEM(cert)).remainingDays
  const serverCaDays=(await publicPEM(serverCa,true)).remainingDays
  if(library.locked)warnings.push('库正在写入或存在残留锁')
  if(await exists(rosterPath+'.change.lock'))warnings.push('成员名册存在变更锁')
  warnings.push(...warningsFor(rosterNow.counts,separateReview))
  if(log.incomplete||log.invalid)warnings.push('存在无结果或损坏的操作记录，核对后再处理，勿直接重发')
  if(library.catalogBytes>0.8*64*1024*1024)warnings.push('目录达到容量上限的八成，请规划分库')
  if(Math.min(caDays,serverDays,serverCaDays)<30)warnings.push('证书在 30 天内到期，请安排轮换')
  const result={teamId,library,separateReview,roster:rosterNow.sha,roles:rosterNow.counts,caDays,serverDays,serverCaDays,log,warnings}
  if(warnings.length)process.exitCode=2
  return result
}
try{
  const [action,...args]=process.argv.slice(2)
  let result
  if(action==='issue'&&args.length===2)result=await issue(...args.map(absolute))
  else if(action==='batch')result=await (await import('./batch.mjs')).prepareBatch({settings,issue,warningsFor},...args)
  else if(action==='doctor'&&args.length===1)result=await doctor(absolute(args[0]))
  else if(action==='plan'&&args.length===2)result=await differences(...args.map(absolute))
  else if(action==='apply'&&args.length===4){
    check(args[2]&&args[3],'需要提供新旧两个摘要')
    result=await differences(absolute(args[0]),absolute(args[1]),args[2],args[3])
  }else throw Error('支持 batch、issue、plan、apply 和 doctor，请参阅试用手册')
  console.log(JSON.stringify(result,null,2))
}catch(error){console.error(message(error));process.exitCode=1}
