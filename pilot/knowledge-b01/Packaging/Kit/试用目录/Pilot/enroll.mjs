#!/usr/bin/env node
import {join,dirname,resolve,basename} from 'node:path'
import {createInterface} from 'node:readline/promises'
import {randomUUID,createPrivateKey} from 'node:crypto'
import {mkdir} from 'node:fs/promises'
import {checksum,verify,realFolder} from './payload.mjs'
import {absolute,check,bytes,exists,publicPEM,parse,replace,create,message,personalFolder} from './team-ops.mjs'
process.umask(0o077)
await verify()
const {teamConnection,validMember,validRole,validTeamId}=await import('./app/node_modules/dsh-pangea-companion/src/knowledge-connection.js')
async function enroll(args=process.argv.slice(2),confirmed){
  const [issued,keyPath,personal,expected='absent',...rest]=args
  check(issued&&keyPath&&!rest.length,'用法 node enroll.mjs 个人分发目录 私钥绝对路径 [接入目录] [现有配置摘要]')
  const root=absolute(issued),key=absolute(keyPath)
  const destination=personal?absolute(personal):personalFolder()
  await realFolder(root)
  const config=await parse(join(root,'connection.json'))
  const ca=await publicPEM(join(root,'team-ca.pem'),true)
  const leaf=await publicPEM(join(root,'member.pem'))
  if(confirmed)check(JSON.stringify(confirmed.config)===JSON.stringify(config)&&confirmed.ca===checksum(ca.raw)&&confirmed.cert===leaf.sha256,
    '确认期间分发目录发生了变化，请重新核对')
  try{
    // No private material is written or forwarded. A wrong key must not switch identities.
    check(leaf.leaf.checkPrivateKey(createPrivateKey({key:await bytes(key),passphrase:Buffer.alloc(0)})),'私钥与个人证书不匹配')
  }catch{throw Error('请核对本机证书与私钥是否配对，以及文件权限')}
  check(config.schema===1&&config.ca==='team-ca.pem'&&config.cert==='member.pem'&&config.key==='member.key',
    '请选择管理员下发的单人配置目录')
  if(!await exists(destination)){
    await realFolder(dirname(destination))
    await mkdir(destination,{mode:0o700})
  }
  await realFolder(destination)
  const current=join(destination,'connection.json')
  if(await exists(current)){
    const previous=await parse(current)
    check(previous.teamId===config.teamId&&previous.member===config.member,
      '原接入目录属于其他团队或其他人，保留原配置并另选个人目录')
    check(checksum(await bytes(current))===expected,'现有连接配置已存在，更新时要提供当前配置摘要')
  }
  const bundle=join(destination,'public-'+randomUUID())
  await mkdir(bundle,{mode:0o700})
  const caPath=join(bundle,'team-ca.pem'),cert=join(bundle,'member.pem')
  await create(caPath,ca.raw)
  await create(cert,leaf.raw)
  const {schema,teamId,origin,role,member}=config
  const doc={schema,teamId,origin,role,member,ca:caPath,cert,key,...(config.offerRehearsal===true?{offerRehearsal:true}:{})}
  const receipt=await replace(current,doc,expected,async pending=>{
    const conn=teamConnection(pending)
    try{
      const {team,index,sequence}=await conn.call('catalog',{summary:true})
      const current=sequence??index?.sequence
      check(team.id===teamId&&Number.isSafeInteger(current)&&current>=0,'团队不匹配或目录状态异常，未启用')
    }finally{conn.close()}
  })
  return {ok:true,member,role,teamId,remainingDays:leaf.remainingDays,receipt}
}
async function guided(){
  const reader=createInterface({input:process.stdin,output:process.stdout})
  try{
    const ask=async label=>absolute((await reader.question(label+'  ')).trim().replace(/^"([^"]+)"$/,'$1'))
    const input=await ask('请粘贴管理员发给你的个人目录或 connection.json 绝对路径')
    const issued=basename(input)==='connection.json'?dirname(input):input
    const config=await parse(join(issued,'connection.json'))
    const {member,teamId,role,origin}=config
    const ca=checksum((await publicPEM(join(issued,'team-ca.pem'),true)).raw)
    const cert=(await publicPEM(join(issued,'member.pem'))).sha256
    check(validMember(member)&&validTeamId(teamId)&&validRole(role)&&typeof origin==='string'&&
      !/[^!-~]/.test(origin)&&origin.startsWith('https://')&&new URL(origin).origin===origin,'请核对管理员下发的个人资料')
    const folder=personalFolder(),file=join(folder,'connection.json')
    const expected=await exists(file)?checksum(await bytes(file)):'absent'
    console.log('团队',teamId,'\n服务',origin,'\n账号',member,'\n身份',({reader:'阅读者',contributor:'贡献者',maintainer:'维护者'})[role])
    console.log('CA 文件 SHA-256',ca)
    console.log('请与管理员核对以上信息。私钥只在本机使用。')
    const key=await ask('请粘贴本机私钥文件的绝对路径。切勿粘贴私钥内容')
    if((await reader.question(expected==='absent'?'输入 Y 接入  ':'输入 Y 更新本机配置并保留旧配置副本  ')).trim().toUpperCase()!=='Y'){
      console.log('已取消，原配置未改动。')
      return
    }
    const result=await enroll([issued,key,folder,expected],{config,ca,cert})
    console.log('已接入',result.member,'。现在可以打开团队知识库。')
  }finally{reader.close()}
}
try{
  if(process.argv[2]==='--guided')await guided()
  else if(process.argv[2]==='status'){
    const path=process.argv[3]?absolute(process.argv[3]):personalFolder()
    const file=join(path,'connection.json')
    const installed=await bytes(file)
    let profile
    try{profile=JSON.parse(installed)}catch{throw Error('个人配置已损坏，请另选接入目录')}
    const {member,role,teamId,cert,ca}=profile
    check(validMember(member)&&validRole(role)&&validTeamId(teamId),'本机成员配置无效')
    const status={member,role,teamId,current:checksum(installed)}
    // An expired or missing certificate must not make rotation impossible.
    try{
      const person=await publicPEM(resolve(path,cert))
      const trust=await publicPEM(resolve(path,ca),true)
      status.remainingDays=Math.min(person.remainingDays,trust.remainingDays)
    }catch{
      status.warning='证书不可用，请使用新分发目录与 current 摘要更新'
      process.exitCode=2
    }
    console.log(JSON.stringify(status))
  }else console.log(JSON.stringify(await enroll(),null,2))
}catch(error){console.error(message(error));process.exitCode=1}
