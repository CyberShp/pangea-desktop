// Development entry. Keep the packaged Electron host and the expert's existing profiles separate.
import {app,dialog} from 'electron'
import {join,resolve,dirname} from 'node:path'
import {Server} from 'node:net'
import {lstatSync} from 'node:fs'
const env=process.env
const dir=env.PANGEA_USER_DATA_DIR
const mode=env.PANGEA_KB_MODE
function boot() {
  if (process.defaultApp !== true || app.isPackaged || !dir || !['local','team'].includes(mode) ||
      !env.LOCALAPPDATA || !lstatSync(dir).isDirectory() ||
      resolve(dirname(dir)) !== resolve(env.LOCALAPPDATA,'Pangea-KB-B01','profiles') ||
      (mode==='local' && (dir!==join(env.LOCALAPPDATA,'Pangea-KB-B01','profiles','local') ||
        env.PANGEA_TEAM_KNOWLEDGE_DIR!==join(dir,'sample') || env.PANGEA_TEAM_CONNECTION)) ||
      (mode==='team' && (env.PANGEA_TEAM_CONNECTION!==join(env.LOCALAPPDATA,'Pangea-KB-B01','PANGEA-Team','connection.json') ||
        !/^member-[a-f0-9]{24}$/.test(dir.split(/[\\/]/).at(-1)) || env.PANGEA_TEAM_KNOWLEDGE_DIR)) ||
      env.PANGEA_REQUIRE_VERIFIED_GUIDES!=='1' || env.PANGEA_REQUIRE_TERMINAL_PROOF!=='1') throw Error('入口不匹配')
  app.setAppPath(import.meta.dirname)
  app.setAppLogsPath(join(dir,'logs'))
  app.setPath('userData',dir)
  // The trial's mobile bridge should not listen on external interfaces.
  const listen=Server.prototype.listen
  Server.prototype.listen=function(...args){
    if(['0.0.0.0','::'].includes(args[1]))args[1]='127.0.0.1'
    if(['0.0.0.0','::'].includes(args[0]?.host))args[0]={...args[0],host:'127.0.0.1'}
    return listen.apply(this,args)
  }
  const prefix=mode==='local'?'B01 · 本机试验库':'B01 · 已接入测试组'
  app.on('browser-window-created',(_,w)=>{
    w.on('page-title-updated',(e,title)=>{e.preventDefault();w.setTitle(prefix+'  |  '+title)})
    w.setTitle(prefix+'  |  PANGEA Desktop')
  })
  app.on('window-all-closed',()=>app.quit())
}
try { boot(); await import('./out/main/index.js') }
catch {
  dialog.showErrorBox('PANGEA KB · B01','启动未完成。请使用根目录的 02 或 04 入口，并检查 00 校验结果和本机测试目录。')
  app.exit(1)
}
