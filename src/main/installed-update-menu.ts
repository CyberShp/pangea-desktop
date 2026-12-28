import { app, dialog, Menu, net, session, type BrowserWindow } from 'electron'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { checkInstaller, checkRelease, DEFAULT_UPDATE_SOURCE, savedSource, stageRelease, UpdateError, type UpdateFetch } from './installed-update.ts'
import { onlineSource } from './installed-update-network.ts'

export type UpdateAction = 'check' | 'choose' | 'default' | 'custom' | 'import'

export function validUpdateAction(action:unknown, url:unknown):action is UpdateAction {
  if (action === 'custom') return typeof url === 'string' && url.length <= 2048 && /^https:\/\//i.test(url)
  return url === undefined && (action==='check' || action==='choose' || action==='default' || action==='import')
}

// The workbench session deliberately blocks all external requests. The updater
// uses a separate in-memory partition with the Windows proxy and CA settings.
function networkFetch():UpdateFetch {
  const network = session.fromPartition('pangea-setup-https',{cache:false})
  const ready = network.setProxy({mode:'system'})
  return async (url, init) => {
    await ready
    // Electron's fetch helper does not forward the manual redirect event.
    // Surface each Location to the same-origin check before another request.
    return new Promise<Response>((resolve,reject)=>{
      const request=net.request({url,session:network,redirect:'manual',credentials:'omit'})
      let stream:Readable|undefined
      const cleanup=()=>init.signal?.removeEventListener('abort',abort)
      const fail=(error:Error)=>{
        cleanup()
        stream?.destroy(error)
        reject(error)
      }
      const abort=()=>{ fail(new Error('ABORTED')); request.abort() }
      request.on('error',fail)
      request.on('login',(_auth,callback)=>{ callback(); abort() })
      request.on('redirect',(status,_method,location)=>{
        cleanup()
        resolve(new Response(null,{status,headers:{location}}))
        request.abort()
      })
      request.on('response',response=>{
        const headers=new Headers()
        for (const [name,value] of Object.entries(response.headers)) {
          headers.set(name,Array.isArray(value)?value.join(', '):value)
        }
        if (![200,206].includes(response.statusCode)) {
          cleanup()
          resolve(new Response(null,{status:response.statusCode,headers}))
          request.abort()
          return
        }
        stream=response as unknown as Readable
        stream.once('close',cleanup)
        response.once('aborted',()=>fail(new Error('INCOMPLETE_RESPONSE')))
        resolve(new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>,{status:response.statusCode,headers}))
      })
      if (init.signal?.aborted) return abort()
      init.signal?.addEventListener('abort',abort,{once:true})
      new Headers(init.headers).forEach((value,name)=>request.setHeader(name,value))
      request.end()
    })
  }
}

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
  return attachUpdateMenu(win,home,info.version,join(nativeRoot,'update-public-key.pem'))
}

export function attachUpdateMenu(win:BrowserWindow,home:string,current:string,key:string) {
  const title = 'PANGEA Desktop '+current
  let active = false, committing = false, revision = 0
  let transport:UpdateFetch | undefined
  const fetcher:UpdateFetch = (url,init) => (transport ??= networkFetch())(url,init)
  win.on('close',event=>{ if (committing) event.preventDefault() })

  // A manual operation always wins over a pending startup probe. A silent
  // probe never writes source.json, stages files or hides manual progress.
  async function update(action:UpdateAction|'startup', url?:string) {
    if (active || win.isDestroyed()) return
    const ticket = ++revision
    const background = action==='startup'
    let interactive = !background
    if (interactive) active=true
    try {
      let source:string
      if (action==='choose' || action==='import') {
        const offline = action==='import'
        const selected = await dialog.showOpenDialog(win,{
          title:offline?'导入 PANGEA Desktop 安装包':'选择共享目录中的 release.json',
          properties:['openFile'],
          filters:offline ? [{name:'PANGEA Desktop Setup',extensions:['exe']}] :
            [{name:'更新清单 (release.json)',extensions:['json']}],
        })
        if (selected.canceled || !selected.filePaths[0]) return
        source=selected.filePaths[0]
      } else if (action==='custom') {
        source = onlineSource(url ?? '').index.href
        const answer=await dialog.showMessageBox(win,{
          title,type:'question',message:'使用此 HTTPS 更新源？',detail:source+'\n验证清单签名后才会保存地址。',
          buttons:['验证并保存','取消'],defaultId:1,cancelId:1,
        })
        if (answer.response!==0) return
      } else if (action==='default') {
        source = DEFAULT_UPDATE_SOURCE
      } else {
        source = await savedSource(home) ?? DEFAULT_UPDATE_SOURCE
      }
      if (ticket!==revision || win.isDestroyed()) return
      if (interactive) win.setProgressBar(2)
      const candidate = action==='import' ? await checkInstaller(source,current,key) :
        await checkRelease(home,source,current,key,fetcher,!background)
      if (ticket!==revision || win.isDestroyed()) return
      if (background && !candidate) return
      active=interactive=true
      win.setProgressBar(-1)
      if (!candidate) {
        const message=action==='import'?'此安装包没有比当前版本更新。同版本修复可退出工作台后直接运行安装包。':
          action==='check'?'当前更新源没有更高版本。':'已保存更新源，当前没有更高版本。'
        await dialog.showMessageBox(win,{title,message,detail:source})
        return
      }
      const {version,packet} = candidate
      if (action!=='import') {
        const download = await dialog.showMessageBox(win,{
          title,type:'question',message:'发现新版本 '+version,
          detail:'安装包约 '+Math.ceil(packet.size/1048576)+' MB，下载并校验后再确认安装。\n'+source,
          buttons:['下载更新','稍后'],defaultId:0,cancelId:1,
        })
        if (download.response!==0 || win.isDestroyed()) return
      }
      const previousTitle = win.getTitle()
      let shown = -1
      try {
        await stageRelease(home,candidate,fraction=>{
          if (win.isDestroyed()) throw new Error('CLOSED')
          const percent = Math.floor(fraction*100)
          if (shown!==percent) {
            shown=percent
            win.setTitle((action==='import'?'正在校验安装包 ':'正在准备更新 ')+percent+'% · '+title)
            win.setProgressBar(fraction)
          }
        },fetcher)
      } finally {
        if (!win.isDestroyed()) { win.setTitle(previousTitle); win.setProgressBar(-1) }
      }
      if (win.isDestroyed()) return
      let busy=false
      for (;;) {
        const answer = await dialog.showMessageBox(win,{
          title,type:'question',
          message:busy ? '任务还在运行或收尾。' : '已校验 '+version+'，现在安装吗？',
          detail:busy ? '已保留安装包。请等待任务结束，再重试安装。' : '请先保存未提交的内容。工作台空闲后将退出，沿用现有程序和数据目录，安装完成后自动重新启动。',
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
      if (!interactive || win.isDestroyed()) return
      win.setProgressBar(-1)
      await dialog.showMessageBox(win,{title,type:'error',message:'未能更新',
        detail:error instanceof UpdateError ? error.message :
          (error as NodeJS.ErrnoException).code==='ENOSPC' ? '本机磁盘空间不足，请腾出空间后重试。' :
          action==='import' ? '无法读取或校验安装包，请选择完整的正式版 Setup.exe。' :
          '请检查内网地址、目录权限和磁盘空间，再通过“设置 → 版本与升级”重试。'})
    } finally { if (interactive) { active=false; committing=false } }
  }

  win.setMenu(Menu.buildFromTemplate([
    {label:'更新',submenu:[
      {label:title,enabled:false},
      {label:'检查更新…',click:()=>void update('check')},
      {label:'导入更新包…',click:()=>void update('import')},
      {label:'恢复默认内网源',click:()=>void update('default')},
      {label:'选择共享目录更新源…',click:()=>void update('choose')},
      {type:'separator'},{label:'退出',role:'quit'}
    ]},
    {label:'编辑',role:'editMenu'},
    {label:'视图',submenu:[
      {label:'放大',role:'zoomIn'},{label:'缩小',role:'zoomOut'},{label:'实际大小',role:'resetZoom'},
      {type:'separator'},{label:'全屏',role:'togglefullscreen'}
    ]}
  ]))
  const timer = setTimeout(()=>{ if (!revision) void update('startup') },15000)
  timer.unref()
  win.once('closed',()=>clearTimeout(timer))
  return update
}
