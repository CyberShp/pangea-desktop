#!/usr/bin/env node
// Optional offline diagnosis only. Do not install, import the project, change
// its declarations, reach a model or turn this check into publication evidence.
import {spawnSync} from 'node:child_process'
import {join,relative,isAbsolute,sep,delimiter} from 'node:path'
import {lstat,mkdtemp,writeFile,realpath,rm,readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {plugin,verify} from './payload.mjs'
import {check,absolute,message} from './team-ops.mjs'
process.umask(0o077)
const rootOf=async name=>{
  check((await lstat(absolute(name))).isDirectory(),'工程、脚本和软件包应选择普通目录')
  return realpath(name)
}
const below=(root,file)=>{
  const d=relative(root,file)
  return !isAbsolute(d)&&d!=='..'&&!d.startsWith('..'+sep)
}
const system=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(PATH|SystemRoot|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i.test(key)))
// Prevent command discovery through a relative PATH entry in the source.
if(system.PATH)system.PATH=system.PATH.split(delimiter).filter(p=>isAbsolute(p)).join(delimiter)
const python=process.env.PANGEA_PYTHON||(process.platform==='win32'?'python':'python3')
const uv=process.env.PANGEA_PRECISION_UV||'uv'
const script=join(plugin,'vendor','pangea-verify','tools','precision_environment.py')
function run(binary,args,options){
  const task=spawnSync(binary,args,{encoding:'utf8',timeout:60000,maxBuffer:2*1024*1024,windowsHide:true,...options})
  if(task.error?.code==='ENOENT')throw Error(binary===python?'找不到配置的解释器':'找不到配置的 uv 工具')
  check(!task.error&&task.status!==null,'工具执行失败或超时，请核对本机环境')
  return task
}
async function diagnose(project,folder,wheels,...extra){
  check(project&&folder&&!extra.length,'用法 node check-learning.mjs 工程绝对路径 脚本目录绝对路径 [内网下载好的本机 wheel 目录绝对路径]')
  await verify()
  const root=await rootOf(project),entry=await rootOf(folder)
  check(below(root,entry),'脚本目录必须在本工程内')
  check(['python','python3'].includes(python)||isAbsolute(python),'请使用解释器绝对路径')
  const scripts=relative(root,entry).split(sep).join('/')||'.'
  const candidate=wheels||process.env.PANGEA_PRECISION_WHEELHOUSE
  const base=await realpath(tmpdir())
  check(!below(root,base),'请将临时目录设在工程之外')
  const scratch=await mkdtemp(join(base,'pangea-check-'))
  try{
    const options={cwd:scratch,env:{...system,HOME:scratch,TEMP:scratch,TMP:scratch,TMPDIR:scratch,USERPROFILE:scratch,
      XDG_CONFIG_HOME:scratch,XDG_CACHE_HOME:scratch,XDG_DATA_HOME:scratch}}
    const examine=value=>{
      const task=run(python,['-I','-B','-S','-X','utf8',script],{...options,input:JSON.stringify(value)})
      check(task.status===0,'无法检查声明或解释器环境，请核对路径、链接及文件容量')
      return JSON.parse(task.stdout)
    }
    const {requirements,virtual,...meta}=examine({root,scripts})
    const report={...meta,declarations:requirements.length,installed:false,network:false,
      scope:'仅核对可见声明，不执行原入口，不判断迁移或真机资格'}
    if(virtual){
      const vendor=await rootOf(join(root,virtual))
      check(below(root,vendor),'本机依赖环境越界')
      const snapshot=examine({vendor})
      return {...report,status:'inventory',virtual,files:snapshot.files,packages:snapshot.packages.length,
        digest:snapshot.digest,note:'学习器优先使用工程内的环境快照。清单不证明模块能导入'}
    }
    if(!requirements.length)return {...report,status:'undeclared',note:'没有识别到静态依赖，仍须通过原入口对照'}
    if(!candidate)return {...report,status:'unresolved',note:'未指定本地 wheel 目录，只完成声明盘点'}
    check(uv==='uv'||isAbsolute(uv),'请使用 uv 绝对路径')
    const depot=await rootOf(candidate)
    const input=join(scratch,'requirements.txt')
    await writeFile(input,requirements.join('\n')+'\n',{flag:'wx',mode:0o600})
    const args=['pip','install','--dry-run','--offline','--no-index','--no-config','--no-sources','--no-python-downloads',
      '--only-binary',':all:','--cache-dir',join(scratch,'cache'),'--link-mode','copy','--python',python,
      '--target',join(scratch,'vendor'),'--find-links',depot,'-r',input]
    const result=run(uv,args,options)
    const made=await readdir(join(scratch,'vendor')).catch(e=>{if(e.code==='ENOENT')return [];throw e})
    // uv can hold a temporary target lock even in --dry-run mode.
    if(made.length===1&&made[0]==='.lock'){
      const lock=await lstat(join(scratch,'vendor','.lock'))
      check(lock.isFile()&&lock.size===0,'临时解析目录存在意外内容')
    }else check(made.length===0,'解析工具意外产生了安装内容，已停止')
    if(result.status!==0)return {...report,status:'incomplete',exit:result.status,
      note:'本地包集合不能完成整组静态解析。请核对解释器、版本约束及传递依赖。保留原声明',
      details:result.stderr.trim().split('\n').slice(-24).join('\n').slice(-4000)}
    return {...report,status:'resolved',note:'已离线解析可识别的声明。没有安装或验证导入'}
  }finally{await rm(scratch,{recursive:true,force:true})}
}
try{
  const data=await diagnose(...process.argv.slice(2))
  console.log(JSON.stringify(data,null,2))
  if(data.unsupported||!['resolved','inventory'].includes(data.status))process.exitCode=2
}catch(error){console.error(message(error));process.exitCode=1}
