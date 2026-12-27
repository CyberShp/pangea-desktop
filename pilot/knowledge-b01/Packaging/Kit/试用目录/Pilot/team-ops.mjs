// Management helpers are local only. No operation is routed through the desktop web API.
import {X509Certificate,randomUUID} from 'node:crypto'
import {lstat,mkdir,readFile,writeFile,rename,unlink,realpath} from 'node:fs/promises'
import {basename,dirname,isAbsolute,join,resolve} from 'node:path'
import {checksum} from './payload.mjs'
import {homedir} from 'node:os'

export function check(ok,description) {if(!ok)throw Error(description)}
export function absolute(file){
  check(typeof file==='string'&&isAbsolute(file),'请指定绝对路径')
  return resolve(file)
}
export function personalFolder(){
  if(process.platform==='win32'||process.env.LOCALAPPDATA)return join(absolute(process.env.LOCALAPPDATA),'PANGEA-Team')
  return join(homedir(),'.pangea-team')
}
export const exists=async file=>lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;return null})
export async function bytes(file,max=2*1024*1024){
  const stat=await lstat(file)
  check(stat.isFile()&&stat.size>0&&stat.size<=max,'配置必须是容量范围内的普通文件')
  const raw=await readFile(file)
  check(raw.length===stat.size,'读取期间配置发生变化')
  return raw
}
export async function parse(file){
  const input=await bytes(file)
  try{return JSON.parse(input)}catch{throw Error('不是有效的 JSON 配置')}
}
export async function create(file,data) {
  await writeFile(file,Buffer.isBuffer(data)?data:JSON.stringify(data,null,2),{flag:'wx',mode:0o600,flush:true})
}
export async function publicPEM(file,ca=false) {
  const raw=await bytes(file)
  const src=raw.toString('utf8')
  const blocks=src.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+\/=\r\n]+-----END CERTIFICATE-----/g)||[]
  check(blocks.length>0&&!blocks.reduce((s,b)=>s.replace(b,''),src).trim(),'这里只接收公开 PEM 证书，不能混入私钥或配置')
  const chain=blocks.map(s=>new X509Certificate(s))
  const [leaf]=chain
  check(leaf.ca===ca&&chain.slice(1).every(c=>c.ca),'证书用途不符')
  const days=Math.min(...chain.map(c=>(Date.parse(c.validTo)-Date.now())/86400000))
  check(days>0&&chain.every(c=>Date.parse(c.validFrom)<=Date.now()),'证书已过期或尚未生效')
  return {raw,leaf,sha256:checksum(leaf.raw),remainingDays:Math.floor(days)}
}
// Exclusive writer, optimistic concurrency and atomic rename within one directory.
// A crashed writer leaves the lock visible to the administrator. Never reclaim by age.
export async function replace(file,content,expected,verify){
  const parent=await realpath(dirname(file))
  const target=join(parent,basename(file))
  const lock=target+'.change.lock'
  await mkdir(lock,{mode:0o700})
  const prior=target+'.previous-'+randomUUID()
  const next=target+'.incoming-'+randomUUID()
  let ownsTemp=false
  try{
    const previous=await exists(target)?await bytes(target):null
    const actual=previous?checksum(previous):'absent'
    check(expected===actual,'当前配置已变化，重新核对后再操作')
    await create(next,content)
    ownsTemp=true
    await verify(next)
    if(previous)await create(prior,previous)
    const current=await exists(target)?checksum(await bytes(target)):'absent'
    check(current===actual,'提交期间配置已变化，未替换')
    if(previous)await rename(next,target)
    else{
      // Installation must be create-only, including if another installer appears.
      const {link}=await import('node:fs/promises')
      await link(next,target)
      await unlink(next)
    }
    ownsTemp=false
    return {before:actual,current:checksum(await bytes(target)),...(previous?{previousFile:basename(prior)}:{})}
  }finally{
    if(ownsTemp)await unlink(next).catch(()=>{})
    const {rmdir}=await import('node:fs/promises')
    await rmdir(lock)
  }
}
export function message(error){
  if(error.readable)return error.message
  if(error?.code==='EEXIST')return '已有同名内容或变更锁，已停止。请核对是否有正在进行的操作'
  if(error?.code==='ENOENT')return '缺少配置、目录或证书，请核对输入'
  if(error?.code==='EACCES'||error?.code==='EPERM')return '没有读写配置所需的系统权限'
  return /^[\u3400-\u9fff]/.test(error?.message||'')?error.message:'处理未完成，请核对配置、成员或证书'
}
