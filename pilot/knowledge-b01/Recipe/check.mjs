import {lstat,readFile,readdir} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {dirname,join,resolve,sep} from 'node:path'
import {pathToFileURL} from 'node:url'
import {spawnSync} from 'node:child_process'
import {environment} from './start.mjs'
const root=dirname(import.meta.dirname),fail=msg=>{throw Error(msg)}
const hash=data=>createHash('sha256').update(data).digest('hex')
const file=async p=>JSON.parse(await readFile(join(root,p),'utf8'))
async function verify() {
  const meta=await file('BASELINE.json')
  if(meta.id!=='PANGEA-KB-20261228-B01')fail('版本不符')
  const full=meta.edition==='windows-x64-development'
  if(!full&&meta.edition!=='workbench-win-x64')fail('未知基线类型')
  console.log(meta.id+' · '+meta.edition+' · '+process.platform+' '+process.arch+' · Node '+process.version)
  if(process.platform==='win32'&&process.arch!=='x64')fail('本包内置运行环境面向 Windows x64。')
  const text=await readFile(join(root,'SHA256SUMS'),'utf8')
  const expected=new Map()
  for(const row of text.trimEnd().split(/\r?\n/)){
    const m=row.match(/^([a-f0-9]{64})  (.+)$/)
    if(!m||expected.has(m[2])||/[\\:]/.test(m[2])||m[2].split('/').some(part=>!part||part==='..'||part==='.'))fail('文件清单格式错误')
    expected.set(m[2],m[1])
  }
  for(const item of ['Tools/check.mjs','Tools/start.mjs','Tools/node.exe','BASELINE.json','Kit/试用目录/Pilot/team.mjs',...(full?['Runtime/engine/electron.exe','Runtime/resources/app/out/main/index.js','Runtime/resources/pangea-python/python.exe','Runtime/resources/app/baseline.mjs','Tools/workspace.mjs']:[])])if(!expected.has(item))fail('清单缺少 '+item)
  const seen=new Set(),pending=[]
  async function walk(dir,rel='') {
    for(const name of await readdir(dir)) {
      const key=rel+name.normalize('NFC')
      const path=join(dir,name)
      const stat=await lstat(path)
      if(stat.isDirectory()){await walk(path,key+'/');continue}
      if(!stat.isFile())fail('链接或特殊文件 '+key)
      if(key==='SHA256SUMS'||['.DS_Store','Thumbs.db','desktop.ini'].includes(name))continue
      if(!expected.has(key)||seen.has(key))fail('发现清单以外的文件 '+key)
      seen.add(key)
      pending.push([key,path])
    }
  }
  console.log('正在核对文件。请保持窗口打开。')
  await walk(root)
  if(seen.size!==expected.size)fail('缺少文件 '+[...expected.keys()].find(key=>!seen.has(key)))
  let done=0
  async function run(){
    while(pending.length) {
      const [key,path]=pending.pop()
      const data=await readFile(path)
      if(hash(data)!==expected.get(key))fail('文件内容不一致 '+key)
      if(++done%4000===0)console.log(done+' / '+seen.size)
    }
  }
  await Promise.all(Array.from({length:4},run))
  console.log('逐文件核对完成，共 '+done+' 项。')
  const tools=join(root,'Kit','试用目录','Pilot')
  const exe=process.execPath
  const env=environment(process.env)
  const q=spawnSync(exe,[join(tools,'team.mjs'),'verify'],{cwd:root,env,encoding:'utf8',timeout:45000})
  if(q.status!==0||JSON.parse(q.stdout).sourceFreeze!==meta.learner)fail('协作组件或核验版本不一致')
  if(full){
    const app=join(root,'Runtime','resources','app'),plugin=join(app,'node_modules','dsh-pangea-companion')
    for(const [k,v] of Object.entries(meta.clients))if(hash(await readFile(join(app,'node_modules',k,'lib/client.js')))!==v)fail('前端版本不一致')
    const vendor=join(plugin,'vendor','pangea-verify')
    const {loadPangeaVerify}=await import(pathToFileURL(join(plugin,'src','pangea-verify-bridge.js')))
    process.env.PANGEA_VERIFY_ROOT=vendor
    const loaded=await loadPangeaVerify()
    if(!loaded?.mod||resolve(loaded.root)!==resolve(vendor))fail('Desktop 未加载本包核验组件')
    if(process.platform==='win32'){
      const runExe=(name,args)=>spawnSync(join(root,'Runtime','resources',name),args,{env,cwd:root,encoding:'utf8',timeout:45000,windowsHide:true})
      const p=runExe('pangea-python/python.exe',['-B','-c','import sys,pydantic,pangea_agent.cli.main; print(sys.version.split()[0])'])
      const n=runExe('app/node_modules/node/bin/node.exe',['-v'])
      if(p.status!==0||p.stdout.trim()!==meta.python.version)fail('内置 Python 未通过导入测试。请检查解压路径或文件隔离记录。')
      if(n.status!==0||n.stdout.trim()!=='v'+meta.runtimeNode)fail('内置 Desktop 运行时启动失败')
      console.log('桌面 Node 和 Python 已执行本机自检。')
    }else console.log('本机未执行 Windows 程序。')
  }
  console.log('通过。文件与内置清单一致，核验模块可加载。请另核对分发方给出的 ZIP 摘要。')
}
verify().catch(e=>{console.error('核对未通过。'+(e.code||e.message));process.exitCode=1})
