import {createHash} from 'node:crypto'
import {lstat,readFile,realpath,writeFile} from 'node:fs/promises'
import {resolve,join,isAbsolute,relative,sep} from 'node:path'
import {pathToFileURL} from 'node:url'

process.umask(0o077)
export const sha=value=>createHash('sha256').update(value).digest('hex')
export const isDigest=v=>typeof v==='string' && /^[0-9a-f]{64}$/.test(v)
export function ensure(ok,msg){
  if(!ok)throw Object.assign(Error(msg),{explain:true})
}
export function absolute(path) {
  ensure(typeof path==='string'&&isAbsolute(path),'需要绝对路径')
  return resolve(path)
}
export async function folder(path){
  ensure((await lstat(absolute(path))).isDirectory(),'需要普通目录，不能使用目录链接')
  return realpath(path)
}
export function disjoint(first,second){
  const outside=(a,b)=>{
    const diff=relative(a,b)
    return isAbsolute(diff)||diff==='..'||diff.startsWith('..'+sep)
  }
  ensure(outside(first,second)&&outside(second,first),'源、状态和输出目录必须分开')
}
export async function bytes(path,limit=2097152){
  const stat=await lstat(path)
  ensure(stat.isFile()&&stat.size<=limit,'只支持容量上限内的普通文件')
  const data=await readFile(path)
  ensure(stat.size===data.length,'读取过程中内容已变化')
  return data
}
export async function save(path,value){
  const data=Buffer.isBuffer(value)?value:JSON.stringify(value,null,2)+'\n'
  await writeFile(path,data,{flag:'wx',mode:0o600,flush:true})
}
export function errorMessage(err){
  if(err?.explain)return err.message
  return ({
    EEXIST:'目标已存在。请使用新目录或新文件',
    ENOENT:'缺少服务配置、配套文件、目录或资料',
    ENOTDIR:'目录结构有误',EPERM:'没有系统访问权限',EACCES:'没有目录读写权限',
    ENOSPC:'磁盘空间不足',TEAM_ACCESS_DENIED:'服务拒绝了本机身份，请核对名册和个人配置'
  })[err?.code]||'检查未通过。请核对组件版本、服务连接、数据结构与完整性'
}
// Only the tested Pilot build. The identity of the distribution must be checked independently.
export const pilot=resolve(import.meta.dirname,'../Pilot')
export async function load(){
  await folder(pilot)
  const module=join(pilot,'payload.mjs')
  ensure(sha(await bytes(module))==='db94a64b1a1dfa2eb938aef23bc7a9afae45f8de21b9454fc1d57f2e1e81ade9'&&
    sha(await bytes(join(pilot,'payload.json')))==='14211c888143912a16eeb558361b6ae54be78b892b0a37d33270b0b12d128a3f',
    '需要同批次的 Pilot 组件')
  const {plugin,verify}=await import(pathToFileURL(module).href)
  await verify()
  process.env.PANGEA_VERIFY_ROOT=join(plugin,'vendor/pangea-verify')
  return async name=>import(pathToFileURL(join(plugin,'src',name+'.js')).href)
}
export function run(task){
  task().then(report=>console.log(JSON.stringify(report,null,2))).catch(e=>{
    console.error(errorMessage(e))
    process.exitCode=1
  })
}
