import {dirname,join,isAbsolute,resolve} from 'node:path'
import {lstat,mkdir,readFile,realpath} from 'node:fs/promises'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {homedir} from 'node:os'
import {verify,manifest} from '../Kit/试用目录/Pilot/payload.mjs'
const root=dirname(import.meta.dirname),kit=join(root,'Kit/试用目录'),pilot=join(kit,'Pilot')
const runtime=join(root,'Runtime'),resources=join(runtime,'resources'),app=join(resources,'app')
const plugin=join(app,'node_modules/dsh-pangea-companion')
const file=async p=>JSON.parse(await readFile(p,'utf8'))
const check=(ok,m)=>{if(!ok)throw Object.assign(Error(m),{explain:true})}
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const dir=async (base,sub)=>{
  const target=join(base,sub)
  try{await mkdir(target,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
  check((await lstat(target)).isDirectory(),'测试目录不可使用链接。')
  return target
}
const exists=async p=>lstat(p).catch(e=>{if(e.code!=='ENOENT')throw e;return null})
export function environment(inherited) {
  const env={...inherited}
  for(const k of Object.keys(env)){
    if (/^(?:PANGEA_|DSH_|ELECTRON_|NODE_OPTIONS$|NODE_PATH$|PYTHONHOME$|PYTHONPATH$|VIRTUAL_ENV$)/i.test(k))delete env[k]
  }
  return Object.assign(env,{OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_MODELS_FETCH:'true',PANGEA_REQUIRE_TERMINAL_PROOF:'1',PANGEA_REQUIRE_VERIFIED_GUIDES:'1'})
}
export async function prepare(mode,initial) {
  const info=await file(join(root,'BASELINE.json'))
  check(info.id==='PANGEA-KB-20261228-B01'&&info.learner===manifest.digest,'版本不一致，请重新完整解压。')
  await verify()
  const env=environment(initial)
  if(mode==='tour')return {env,exe:process.execPath,args:[join(pilot,'workbench.mjs'),'--demo'],cwd:root}
  const parent=env.LOCALAPPDATA || (process.platform!=='win32'?homedir():'')
  check(parent&&isAbsolute(parent),'没有可用的本机个人目录。')
  const home=await dir(await realpath(parent),'Pangea-KB-B01')
  const client=join(home,'PANGEA-Team','connection.json')
  const entry={join:['Pilot/enroll.mjs','--guided'],web:['Pilot/workbench.mjs'],seat:['Continuity/rollout.mjs','guided']}
  if(Object.hasOwn(entry,mode)){
    const [script,...args]=entry[mode]
    env.LOCALAPPDATA=home
    return {env,exe:process.execPath,args:[join(kit,script),...args],cwd:root}
  }
  check(['local','team'].includes(mode),'未识别的入口。')
  check(info.edition==='windows-x64-development'&&info.hostMain===hash(await readFile(join(app,'out/main/index.js'))),'完整 Desktop 文件不匹配，请复查压缩包。')
  for(const [name,digest] of Object.entries(info.clients))check(hash(await readFile(join(app,'node_modules',name,'lib/client.js')))===digest,'桌面插件内容不同。')
  const src=name=>import(pathToFileURL(join(plugin,'src',name+'.js')))
  const profiles=await dir(home,'profiles')
  let identifier='local'
  if(mode==='team'){
    check((await exists(client))?.isFile(),'请先运行 03，完成本人的测试组接入。')
    const {teamConnection}=await src('knowledge-connection')
    const connection=teamConnection(client)
    try {
      const {team}=await connection.call('catalog',{summary:true})
      check(team.id===connection.teamId,'测试组编号不符。')
      identifier='member-'+hash(JSON.stringify([team.id,connection.origin,connection.member,connection.role])).slice(0,24)
      env.PANGEA_TEAM_CONNECTION=client
      env.PANGEA_TEAM_KNOWLEDGE_ID=team.id
    }finally{connection.close()}
  }
  const profile=await dir(profiles,identifier)
  const launch=await dir(profile,'launch-root')
  await dir(profile,'logs')
  if(mode==='local'){
    const sample=join(profile,'sample')
    const {teamIdentity}=await src('team-knowledge')
    if(!(await exists(sample))){
      const {copyTeam}=await src('knowledge-administration')
      await copyTeam(join(pilot,'tour-library'),sample,(await readFile(join(pilot,'tour.sha256'),'utf8')).trim())
    }
    check((await lstat(sample)).isDirectory()&&(await teamIdentity(sample))?.id===(await file(join(pilot,'tour-library/team.json'))).id,'试验库身份不匹配，保留原目录并停止。')
    Object.assign(env,{PANGEA_TEAM_KNOWLEDGE_DIR:sample,PANGEA_TEAM_KNOWLEDGE_ID:(await teamIdentity(sample)).id,PANGEA_TEAM_KNOWLEDGE_ROLE:'maintainer'})
  }
  const {ensurePangeaWorkspace,pangeaProductPaths,pangeaEnvironment}=await import('./workspace.mjs')
  const paths=pangeaProductPaths(resources)
  const data=join(launch,'pangea-data')
  Object.assign(env,{LOCALAPPDATA:dirname(home),PANGEA_USER_DATA_DIR:profile,DSH_HOME:join(profile,'harness'),PANGEA_KB_MODE:mode,PANGEA_MOBILE_PORT:'0',PANGEA_LOCAL_SKILLS_ROOT:join(profile,'local-skills'),PANGEA_VERIFY_ROOT:join(plugin,'vendor/pangea-verify')})
  Object.assign(env,pangeaEnvironment(paths,launch,data,env,info.application))
  const ai=initial.PANGEA_PRECISION_OPENCODE?.trim(),model=initial.PANGEA_PRECISION_MODEL?.trim()
  if(ai && model && isAbsolute(ai) && (await exists(ai))?.isFile()){
    env.PANGEA_PRECISION_OPENCODE=ai
    env.PANGEA_PRECISION_MODEL=model
    if(initial.PANGEA_PRECISION_UV)env.PANGEA_PRECISION_UV=initial.PANGEA_PRECISION_UV
    console.log('使用指定的学习端。取用内部资料前请核对模型和服务地址。')
  }else{
    env.PANGEA_PRECISION_OPENCODE=join(import.meta.dirname,'unconfigured','opencode.exe')
    env.PANGEA_PRECISION_MODEL='未配置内网模型'
    console.log('未指定内网 OpenCode 程序及模型，资料学习未启用。阅读、编辑和审核可以继续。')
  }
  const {execFile}=await import('node:child_process')
  const {promisify}=await import('node:util')
  const run=promisify(execFile)
  await ensurePangeaWorkspace(launch,paths.runtimeRoot,{
    pythonExecutable:paths.pythonExecutable,desktopVersion:info.application,
    runInitData:async()=>{await run(paths.pythonExecutable,['-B','-m','pangea_agent.cli.main','init-data'],{env,cwd:launch,windowsHide:true,timeout:90000})}
  })
  return {env,exe:join(runtime,'engine/electron.exe'),args:[app,'--user-data-dir='+profile],cwd:app}
}
async function start() {
  const [mode,...extra]=process.argv.slice(2)
  check(['tour','local','join','team','web','seat'].includes(mode)&&!extra.length,'请从试点目录的编号入口打开。')
  const {env,exe,args,cwd}=await prepare(mode,process.env)
  console.log('PANGEA 知识库 20261228-B01 · '+({tour:'三人演练',local:'本机试验库',join:'接入测试组',team:'团队 Desktop',web:'团队工作台',seat:'核对接入'})[mode])
  const child=spawn(exe,args,{env,cwd,stdio:'inherit',windowsHide:false})
  const [code]=await once(child,'exit')
  process.exitCode=code??1
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  start().catch(e=>{
    console.error(e.explain?e.message:'启动失败。请检查 00 校验结果、目录权限及当前连接。错误标记 '+String(e.code||e.name))
    process.exitCode=1
  })
}
