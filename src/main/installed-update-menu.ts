import { app, dialog, Menu, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { checkRelease, savedSource, stageRelease, UpdateError } from './installed-update'

type Outcome = 'scheduled' | 'busy' | 'failed'
function requestInstall(version:string):Promise<Outcome> {
  return new Promise(resolve=>{
    const id = randomUUID()
    // Leave time for Electron to close before the host's reservation expires.
    const deadline = Date.now()+8000
    const timer = setTimeout(()=>finish('failed'),8000)
    function finish(status:Outcome) {
      clearTimeout(timer)
      process.off('message',receive)
      resolve(status)
    }
    function receive(reply:{kind:string, id:string, status:Outcome}) {
      if (reply?.kind!=='update-result' || reply.id!==id) return
      if (Date.now()>=deadline) return finish('failed')
      if (reply.status!=='scheduled') return finish(reply.status)
      if (!process.connected || !process.send) return finish('failed')
      process.send({kind:'update-confirmed',id},undefined,undefined,error=>finish(error || Date.now()>=deadline ? 'failed' : 'scheduled'))
    }
    process.on('message',receive)
    if (!process.connected || !process.send) return finish('failed')
    process.send({kind:'install-update',id,version},undefined,undefined,error=>{if (error) finish('failed')})
  })
}

export function installUpdateMenu(win:BrowserWindow, nativeRoot:string, home:string) {
  if (process.platform !== 'win32' || basename(home)!=='workbench') return
  const info = JSON.parse(readFileSync(join(nativeRoot,'..','..','versions.json'),'utf8'))
  if (info.profile !== 'installed' || info.platform !== 'win32-x64') return
  const current = info.version
  const key = join(nativeRoot,'update-public-key.pem')
  const title = 'PANGEA Desktop '+current
  let active = false, committing = false
  win.on('close',event=>{ if (committing) event.preventDefault() })

  async function update(choose:boolean) {
    if (active || win.isDestroyed()) return
    active=true
    try {
      let source = choose ? undefined : await savedSource(home)
      if (!source) {
        const selected = await dialog.showOpenDialog(win,{
          title:'选择内网共享目录中的 release.json', properties:['openFile'],
          filters:[{name:'更新清单 (release.json)',extensions:['json']}],
        })
        if (selected.canceled || !selected.filePaths[0]) return
        source=selected.filePaths[0]
      }
      win.setProgressBar(2)
      const candidate = await checkRelease(home,source,current,key)
      if (win.isDestroyed()) return
      win.setProgressBar(-1)
      if (!candidate) {
        await dialog.showMessageBox(win,{title,message:'当前更新源没有更高版本。',detail:source})
        return
      }
      const {version,packet} = candidate
      const download = await dialog.showMessageBox(win,{
        title,type:'question',message:'发现新版本 '+version,
        detail:'安装包约 '+Math.ceil(packet.size/1048576)+' MB，下载并校验后再确认安装。\n'+source,
        buttons:['下载更新','稍后'],defaultId:0,cancelId:1,
      })
      if (download.response!==0 || win.isDestroyed()) return
      const previousTitle = win.getTitle()
      let shown = -1
      try {
        await stageRelease(home,candidate,fraction=>{
          if (win.isDestroyed()) throw new Error('CLOSED')
          const percent = Math.floor(fraction*100)
          if (shown!==percent) {
            shown=percent
            win.setTitle('正在准备更新 '+percent+'% · '+title)
            win.setProgressBar(fraction)
          }
        })
      } finally {
        if (!win.isDestroyed()) { win.setTitle(previousTitle); win.setProgressBar(-1) }
      }
      if (win.isDestroyed()) return
      let busy=false
      for (;;) {
        const answer = await dialog.showMessageBox(win,{
          title,type:'question',
          message:busy ? '任务还在运行或收尾。' : '已校验 '+version+'，现在安装吗？',
          detail:busy ? '已保留安装包。请等待任务结束，再重试安装。' : '请先保存未提交的内容。工作台将在确认没有任务运行后退出并启动安装程序。',
          buttons:[busy?'重试安装':'退出并安装','稍后'],defaultId:1,cancelId:1,
        })
        if (answer.response!==0 || win.isDestroyed()) return
        committing=true
        const result = await requestInstall(version)
        committing=false
        if (result==='scheduled') { app.quit(); return }
        if (result!=='busy') throw new UpdateError('暂时无法安全退出工作台。已保留安装包，请稍后再试。')
        busy=true
      }
    } catch(error) {
      if (win.isDestroyed()) return
      win.setProgressBar(-1)
      await dialog.showMessageBox(win,{title,type:'error',message:'未能更新',
        detail:error instanceof UpdateError ? error.message :
          (error as NodeJS.ErrnoException).code==='ENOSPC' ? '本机磁盘空间不足，请腾出空间后重试。' :
          '请确认共享目录可访问并包含 release.json、release.json.sig 和对应版本的安装程序。可在“更新”菜单中重新选择更新源。'})
    } finally { active=false; committing=false }
  }

  win.setMenu(Menu.buildFromTemplate([
    {label:'更新',submenu:[
      {label:title,enabled:false},
      {label:'检查更新…',click:()=>void update(false)},
      {label:'选择更新源…',click:()=>void update(true)},
      {type:'separator'},{label:'退出',role:'quit'}
    ]},
    {label:'编辑',role:'editMenu'},
    {label:'视图',submenu:[
      {label:'放大',role:'zoomIn'},{label:'缩小',role:'zoomOut'},{label:'实际大小',role:'resetZoom'},
      {type:'separator'},{label:'全屏',role:'togglefullscreen'}
    ]}
  ]))
  return update
}
