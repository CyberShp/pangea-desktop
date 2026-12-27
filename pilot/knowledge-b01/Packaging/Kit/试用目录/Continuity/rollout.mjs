#!/usr/bin/env node
// Explicit, local-only diagnostics. No background tracking, write API or authentication by receipt.
import {join,dirname,resolve,basename} from 'node:path'
import {mkdir,readdir} from 'node:fs/promises'
import {randomUUID,X509Certificate} from 'node:crypto'
import {homedir} from 'node:os'
import {createInterface} from 'node:readline/promises'
import {absolute,bytes,disjoint,ensure,folder,isDigest,load,run,save,sha} from './shared.mjs'
import {render,statusText,nextStep} from './roster-page.mjs'

const fingerprint=items=>sha(JSON.stringify(items))
const personal=()=>process.platform==='win32'||process.env.LOCALAPPDATA?
  join(absolute(process.env.LOCALAPPDATA),'PANGEA-Team'):join(homedir(),'.pangea-team')
const syntax='支持 list、create、seat、guided 和 collect，详见接入说明'
const schema='pangea.team-rollout/1'
const fmt=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const now=()=>new Date().toISOString()
const clean=text=>typeof text==='string'&&text.length<=256&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)
const label=r=>[r.topic,r.deployment,r.title,'R'+r.revision].filter(Boolean).join(' · ')
const live=index=>{
  const denied=new Set(index.revoked.map(r=>r.digest))
  return [...new Map(index.releases.map(r=>[r.scope,r])).values()].filter(r=>!denied.has(r.digest))
}
const seatId=(round,member,role,cert)=>fingerprint([round,member,role,cert])
const pack=data=>({...data,checksum:fingerprint(data)})
async function checked(path){
  const {checksum,...doc}=JSON.parse(await bytes(absolute(path),16384))
  ensure(checksum===fingerprint(doc),'核对文件内容已变化，请重新取得原件')
  return doc
}
function selected(index,round){
  ensure(index.sequence>=round.sequence,'当前目录早于核对批次，请先检查同步状态')
  const r=live(index).find(item=>item.digest===round.digest)
  ensure(r&&label(r)===round.guide,'指定版本已更新、停用或不一致，请维护者重新选择指南')
  return r
}
async function readRound(path){
  const r=await checked(path)
  ensure(r.schema===schema&&fmt.test(r.id)&&fmt.test(r.teamId)&&isDigest(r.digest)&&isDigest(r.roster)&&
    clean(r.guide)&&r.guide&&Number.isSafeInteger(r.sequence)&&r.sequence>0&&
    r.created===new Date(r.created).toISOString(),'接入核对文件无效')
  return r
}

async function service(config,lib){
  const raw=await bytes(absolute(config)),doc=JSON.parse(raw)
  const {catalog,teamIdentity}=await lib('team-knowledge')
  const {knowledgeFileLimit}=await lib('knowledge-scale')
  const {readMembers}=await lib('knowledge-service')
  const source=await folder(resolve(dirname(config),doc.source))
  const who=resolve(dirname(config),doc.members)
  const team=await teamIdentity(source)
  ensure(team?.id===doc.teamId&&fmt.test(doc.teamId)&&doc.schema===1,'服务与团队编号不符')
  const roster=sha(await bytes(who)),members=await readMembers(who)
  ensure(members.size&&roster===sha(await bytes(who)),'当前名册为空或正在变化')
  const file=join(source,'catalog.json')
  const payload=await bytes(file,knowledgeFileLimit('catalog.json'))
  const index=catalog(JSON.parse(payload))
  const confirm=async()=>ensure(raw.equals(await bytes(config))&&roster===sha(await bytes(who))&&
    payload.equals(await bytes(file,knowledgeFileLimit('catalog.json'))),'核对时服务、名册或目录发生变化，请重试')
  return {source,state:await folder(resolve(dirname(config),doc.state)),team,roster,members,index,confirm}
}
async function probe(lib,round,out){
  const base=await folder(personal())
  const local=join(base,'connection.json')
  const raw=await bytes(local),config=JSON.parse(raw)
  const {validMember,validRole,teamConnection}=await lib('knowledge-connection')
  const {member,role,teamId}=config
  ensure(teamId===round.teamId&&validMember(member)&&validRole(role),'个人配置与核对批次不符，请重新核对接入信息')
  const cert=sha(new X509Certificate(await bytes(resolve(base,config.cert))).raw)
  const seat=seatId(round.id,member,role,cert)
  const {catalog,validPublishedObject,TeamKnowledge}=await lib('team-knowledge')
  let conn,hub,status='connection'
  try{
    conn=teamConnection(local)
    const first=await conn.call('catalog')
    status='outdated'
    const guide=selected(catalog(first.index),round)
    status='content'
    const doc=await conn.call('object',{digest:guide.digest})
    ensure(validPublishedObject(guide,doc),'正文与摘要不符')
    // Read the latest catalogue again so a concurrent retirement cannot count as receipt.
    const current=await conn.call('catalog',{stamp:first.stamp})
    if(!first.stamp||current.stamp!==first.stamp){
      status='outdated'
      selected(catalog((await conn.call('catalog')).index),round)
    }
    status='local'
    hub=new TeamKnowledge({home:join(base,'workbench'),teamId,connection:local})
    ensure(!hub.local&&hub.role===role,'本机工作台身份不匹配')
    const log=await hub.act({action:'reading-list'})
    status=log.recent.includes(guide.digest)?'opened':'reachable'
  }catch(error){
    if(error?.code==='TEAM_ACCESS_DENIED')status='identity'
  }finally{
    conn?.close()
    hub?.disconnect()
  }
  ensure(raw.equals(await bytes(local)),'检查时身份有变化，请重新进行接入核对')
  const receipt=pack({schema,round:round.id,digest:round.digest,seat,status,checked:now()})
  const path=join(out?await folder(absolute(out)):base,'seat-'+randomUUID()+'.json')
  await save(path,receipt)
  return {status,meaning:statusText[status],followup:nextStep[status],file:path}
}
async function collect(lib,config,batch,receipts,output){
  const r=await readRound(batch)
  const {source,state,team,roster,members,index,confirm}=await service(config,lib)
  ensure(r.teamId===team.id&&r.roster===roster,'名册或团队已变化，请建立新的接入批次')
  const guide=selected(index,r)
  const {validPublishedObject}=await lib('team-knowledge')
  const doc=JSON.parse(await bytes(join(source,'objects',guide.digest+'.json'),8*1024*1024))
  ensure(validPublishedObject(guide,doc),'当前库正文不一致，不能使用历史核对结果')
  const inbox=await folder(absolute(receipts))
  const parent=await folder(dirname(absolute(output)))
  const target=join(parent,basename(resolve(output)))
  disjoint(source,inbox);disjoint(source,target);disjoint(target,inbox)
  disjoint(state,target);disjoint(state,inbox)
  const results=new Map()
  for(const [cert,{member,role}] of members){
    results.set(seatId(r.id,member,role,cert),{member,role,status:'missing'})
  }
  const stats={superseded:0,unmatched:0,invalid:0,duplicates:0}
  const seen=new Set()
  const files=(await readdir(inbox)).filter(name=>name.endsWith('.json')).sort()
  for(const name of files){
    try{
      const item=await checked(join(inbox,name))
      const {round,digest,seat,status,checked:time}=item
      ensure(item.schema===schema&&isDigest(seat)&&isDigest(digest)&&fmt.test(round)&&
        Object.keys(item).sort().join(',')==='checked,digest,round,schema,seat,status'&&
        typeof status==='string'&&Object.hasOwn(statusText,status)&&!['missing','conflict'].includes(status)&&
        time===new Date(time).toISOString()&&Date.parse(time)<=Date.now()+300000,'回执格式不符')
      const row=results.get(seat)
      if(!row||round!==r.id||digest!==r.digest){stats.unmatched++;continue}
      ensure(Date.parse(time)>=Date.parse(r.created)-300000,'本机时间早于接入批次')
      const key=fingerprint([seat,time,status])
      if(seen.has(key)){stats.duplicates++;continue}
      seen.add(key)
      if(row.checked){
        if(row.checked===time){row.status='conflict';continue}
        stats.superseded++
        if(row.checked>time)continue
      }
      Object.assign(row,{checked:time,status})
    }catch{stats.invalid++}
  }
  const rows=[...results.values()].sort((a,b)=>a.member.localeCompare(b.member,'en',{numeric:true}))
  const opened=rows.filter(r=>r.status==='opened').length
  const missing=rows.filter(r=>r.status==='missing').length
  const online=rows.filter(r=>['reachable','opened','local'].includes(r.status)).length
  const summary={teamId:team.id,round:r.id,guide:r.guide,digest:r.digest,generated:now(),files:files.length,
    expected:rows.length,opened,online,missing,attention:rows.length-opened,stats}
  const final={...summary,rows}
  await confirm()
  await mkdir(target,{mode:0o700})
  await save(join(target,'summary.json'),final)
  await save(join(target,'index.html'),Buffer.from(render(final)))
  if(summary.attention||stats.invalid||stats.unmatched)process.exitCode=2
  return summary
}
run(async()=>{
  const [action,...args]=process.argv.slice(2)
  const lib=await load()
  if(action==='list'&&(args.length===1||args.length===2)){
    const {index,confirm}=await service(args[0],lib)
    await confirm()
    return live(index).filter(row=>label(row).includes(args[1]||'')).sort((a,b)=>b.published.localeCompare(a.published))
      .slice(0,50).map(row=>({guide:label(row),digest:row.digest}))
  }
  if(action==='create'&&args.length===3){
    const [config,digest,file]=args
    const {team,index,roster,members,confirm,source,state}=await service(config,lib)
    const r=live(index).find(x=>x.digest===digest)
    ensure(r&&clean(label(r)),'请选择现行的指南版本')
    const {validPublishedObject}=await lib('team-knowledge')
    const doc=JSON.parse(await bytes(join(source,'objects',digest+'.json'),8*1024*1024))
    ensure(validPublishedObject(r,doc),'指南与目录摘要不符')
    const info=pack({schema,id:randomUUID(),created:now(),teamId:team.id,guide:label(r),digest,sequence:index.sequence,roster})
    await confirm()
    const destination=join(await folder(dirname(absolute(file))),basename(resolve(file)))
    disjoint(source,destination)
    disjoint(state,destination)
    await save(destination,info)
    return {guide:info.guide,round:info.id,members:members.size}
  }
  if(action==='seat'&&(args.length===1||args.length===2))return probe(lib,await readRound(args[0]),args[1])
  if(action==='guided'&&!args.length){
    const io=createInterface({input:process.stdin,output:process.stdout})
    try{
      const path=(await io.question('请粘贴管理员下发的接入核对文件绝对路径  ')).trim().replace(/^"([^"]+)"$/,'$1')
      const round=await readRound(path)
      console.log('本次核对',round.guide)
      console.log('将访问已接入的团队，核对指定正文和本机轻量工作台最近 30 条中是否有此版本。')
      console.log('回执仅存本机。管理员可按批次识别对应账号。不会发送其他阅读信息或自动上传。')
      if((await io.question('输入 Y 生成本机回执  ')).trim().toUpperCase()!=='Y')return {result:'已取消'}
      return probe(lib,round)
    }finally{io.close()}
  }
  if(action==='collect'&&args.length===4)return collect(lib,...args)
  ensure(false,syntax)
})
