import assert from 'node:assert/strict'
import {lstat,readFile,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {createHash} from 'node:crypto'

export const kit=import.meta.dirname
export const app=join(kit,'app')
export const json=async file=>JSON.parse(await readFile(file,'utf8'))
export const manifest=await json(join(kit,'payload.json'))
export const plugin=join(app,'node_modules/dsh-pangea-companion')
export const binary='PANGEA Desktop Dev.exe'
export const metadata=join('resources','app','package.json')
export const checksum=data=>createHash('sha256').update(data).digest('hex')
export async function realFolder(path) {
  assert((await lstat(path)).isDirectory(),'需要真实目录，不能是链接')
}
export async function verify(root=app){
  const seen=new Set()
  const walk=async (path,rel='')=>{
    await realFolder(path)
    for(const name of await readdir(path)){
      const f=join(path,name),file=rel+name
      const s=await lstat(f)
      if(s.isDirectory()){await walk(f,file+'/');continue}
      assert(s.isFile()&&Object.hasOwn(manifest.files,file)&&checksum(await readFile(f))===manifest.files[file],
        '组件内容不符，请重新获取配套试用包 '+file)
      seen.add(file)
    }
  }
  if(root===app)await walk(root)
  else{
    await realFolder(root)
    const names=[...new Set(Object.keys(manifest.files).map(k=>k.startsWith('node_modules/')?k.split('/').slice(0,2).join('/'):'out'))]
    await realFolder(join(root,'node_modules'))
    for(const name of names)await walk(join(root,name),name+'/')
  }
  assert.equal(seen.size,Object.keys(manifest.files).length,'试用组件缺失')
}
export async function devOnly(base){
  const appRoot=join(base,'resources/app')
  for(const folder of [base,join(base,'resources'),appRoot,join(appRoot,'node_modules')])await realFolder(folder)
  const meta=await json(join(base,metadata))
  assert(meta.name==='pangea-desktop-dev'&&meta.dshDesktopChannel==='development'&&
    meta.version===manifest.base&&meta.main==='./out/main/index.js','仅支持配套的 PANGEA Desktop Dev 1.0.4 解包目录')
  for(const file of [binary,'resources/app/node_modules/node/bin/node.exe','resources/harness-node-entry.mjs',
    'resources/app/out/main/index.js','resources/app/out/preload/index.cjs']){
    assert((await lstat(join(base,file))).isFile(),'缺少开发版运行文件 '+file)
  }
}
export async function verifyTrial(root){
  await devOnly(root)
  const marker=await json(join(root,'trial-version.json'))
  assert(marker.channel==='pangea-team-preview'&&marker.component===manifest.digest,'试用副本标记不符')
  await verify(join(root,'resources/app'))
}
