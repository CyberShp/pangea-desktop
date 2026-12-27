// Roster data and certificate files stay on the administrator's machine.
// Materialize the existing public manifest only in a new private directory.
import {mkdtemp,rmdir,unlink,lstat,realpath} from 'node:fs/promises'
import {join,dirname,basename,relative,sep,isAbsolute} from 'node:path'
import {check,absolute,bytes,create,exists,publicPEM} from './team-ops.mjs'
import {checkServerIdentity} from 'node:tls'
import {validMember,validRole,connectionSettings} from './app/node_modules/dsh-pangea-companion/src/knowledge-connection.js'

const away=(parent,child)=>{
  const part=relative(parent,child)
  return isAbsolute(part)||part==='..'||part.startsWith('..'+sep)
}
function field(value,n){
  value=value.trim()
  if(value.startsWith('"')&&value.endsWith('"')&&value.length>=2)value=value.slice(1,-1)
  check(!value.includes('"')&&value.length<=128,'第 '+n+' 行单元格格式错误')
  return value
}
export function parseMembers(raw){
  let text
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(raw)}
  catch{throw Error('请将名册另存为 UTF-8 CSV 后重试')}
  const lines=text.split(/\r\n?|\n/)
  const header=lines.shift().split(',').map(s=>field(s,1))
  check(['member,role','member,role,cert'].includes(header.join(',')),
    '名册首行应为 member,role 或 member,role,cert')
  const list=[],seen=new Set()
  for(const [i,line] of lines.entries()){
    if(!line.trim())continue
    const n=i+2
    const fields=line.split(',').map(s=>field(s,n))
    const [member,role,cert]=fields
    check(fields.length===header.length,'第 '+n+' 行列数不符')
    check(validMember(member)&&!seen.has(member),'第 '+n+' 行成员编号无效或重复')
    check(validRole(role),'第 '+n+' 行角色应为 reader、contributor 或 maintainer')
    const name=cert||member+'.pem'
    check(/^[A-Za-z0-9][A-Za-z0-9_.-]*\.(pem|cer|crt)$/i.test(name)&&
      !/^(?:aux|con|nul|prn|com\d|lpt\d)\./i.test(name),'第 '+n+' 行仅填写公钥证书文件名')
    seen.add(member)
    list.push({member,role,name,n})
  }
  check(list.length&&list.length<=10000,'每批至少一位成员，至多一万人')
  return list
}

export async function prepareBatch({settings,issue,warningsFor},...args){
  check(args.length===5||args.length===6&&args[5]==='--offer-rehearsal',
    '请依次填写服务配置、协作地址、名册 CSV、公钥证书目录、新批次目录。可选参数 --offer-rehearsal')
  const [file,origin,table,certs,dest]=args.slice(0,5).map((s,i)=>i===1?s:absolute(s))
  const before=await bytes(file),raw=await bytes(table)
  const {source,state,teamId,serverCa,cert,separateReview}=await settings(file)
  const {config}=connectionSettings(file)
  const offerRehearsal=args.length===6
  check(!offerRehearsal||config.allowIsolatedRehearsal===true,'协作服务没有开放隔离复演')
  const url=new URL(origin)
  check(origin===url.origin&&url.protocol==='https:'&&Number(url.port||443)===config.port&&
    !checkServerIdentity(url.hostname.replace(/^\[|\]$/g,''),(await publicPEM(cert)).leaf.toLegacyObject()),
    '协作地址与配置端口或证书不一致，请不要填写浏览器阅读地址')
  const trust=await publicPEM(serverCa,true)
  const root=await realpath(certs),parent=await realpath(dirname(dest)),output=join(parent,basename(dest))
  check((await lstat(certs)).isDirectory(),'请使用普通的公钥证书目录')
  check(!await exists(output),'批次目录已存在，请使用全新目录')
  for(const protectedPath of [await realpath(source),await realpath(state).catch(e=>{
    if(e.code!=='ENOENT')throw e
    return state
  })]){
    check(away(protectedPath,output)&&away(output,protectedPath),'批次不能生成在知识库或服务状态目录中')
  }
  const members=[]
  const labels=new Map()
  for(const {member,role,name,n} of parseMembers(raw)){
    const filename=join(root,name)
    const record=await publicPEM(filename).catch(()=>{throw Error('第 '+n+' 行找不到有效的公开 PEM 成员证书')})
    check(!labels.has(record.sha256),'第 '+n+' 行与第 '+labels.get(record.sha256)+' 行使用相同证书')
    labels.set(record.sha256,n)
    members.push({member,role,cert:filename})
  }
  const stage=await mkdtemp(join(parent,'.input-')),manifest=join(stage,'group.json')
  try{
    await create(manifest,{teamId,origin,ca:serverCa,offerRehearsal,members})
    check(raw.equals(await bytes(table))&&before.equals(await bytes(file))&&trust.raw.equals(await bytes(serverCa)),
      '准备期间名册或服务信息已变化，请核对后重新生成')
    const report=await issue(manifest,output)
    return {...report,warnings:warningsFor(report.roles,separateReview)}
  }finally{
    await unlink(manifest).catch(()=>{})
    await rmdir(stage).catch(()=>{})
  }
}
