#!/usr/bin/env node
import assert from 'node:assert/strict'
import {copyFile,constants,lstat,realpath,writeFile,mkdir,readdir} from 'node:fs/promises'
import {resolve,relative,dirname,join,isAbsolute,basename} from 'node:path'
import {verify,devOnly,app,manifest,verifyTrial,kit,realFolder} from './payload.mjs'

process.umask(0o077)
const [source,destination,...extra]=process.argv.slice(2)
assert(source&&destination&&!extra.length&&isAbsolute(source)&&isAbsolute(destination),
  '用法 node stage-client.mjs 开发版解包绝对路径 全新试用目录绝对路径')
await verify()
await devOnly(source)
const base=await realpath(source)
await realFolder(dirname(resolve(destination)))
const out=join(await realpath(dirname(resolve(destination))),basename(resolve(destination)))
function outside(a,b){ const rel=relative(a,b);return rel==='..'||rel.startsWith('..'+(process.platform==='win32'?'\\':'/'))||isAbsolute(rel) }
assert(outside(base,out)&&outside(kit,out)&&outside(out,base),'试用目录必须位于开发版和组件包之外')
const excluded=new Set(Object.keys(manifest.files).map(k=>join('resources/app',k.startsWith('node_modules/')?k.split('/').slice(0,2).join('/'):'out').toLowerCase()))
async function copyTree(from,to,sourceTree){
  for(const name of await readdir(from)){
    const file=join(from,name),dest=join(to,name)
    const key=relative(base,file)
    if(sourceTree&&excluded.has(key.toLowerCase()))continue
    assert(!['.git','userdata','user data','profile','appdata','trial-version.json','app.asar'].includes(name.toLowerCase()),
      '只接受未运行过的干净开发版，检测到个人目录或非配套结构')
    const info=await lstat(file)
    if(info.isDirectory()){
      if(!sourceTree&&file===join(app,'node_modules'))await realFolder(dest)
      else await mkdir(dest,{mode:0o700})
      await copyTree(file,dest,sourceTree)
    }else{
      assert(info.isFile(),'开发版包含链接或特殊文件，停止生成试用副本')
      await copyFile(file,dest,constants.COPYFILE_EXCL)
    }
  }
}
await mkdir(out,{mode:0o700})
await copyTree(base,out,true)
await copyTree(app,join(out,'resources/app'),false)
await verify(join(out,'resources/app'))
await writeFile(join(out,'trial-version.json'),JSON.stringify({channel:'pangea-team-preview',component:manifest.digest},null,2),{flag:'wx',mode:0o600})
await verifyTrial(out)
console.log('已生成独立开发试用副本，原目录未改动。')
