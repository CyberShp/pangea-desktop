import { randomBytes } from 'node:crypto'
import timers from 'node:timers/promises'
import { BrowserWindow } from 'electron'
import type { ProgressView, UpdateProgress } from './installed-update-menu.ts'

const labels = {
  checking:'正在检查更新', download:'正在下载更新', verify:'正在校验安装包',
  copy:'正在复制并校验', import:'正在导入并校验', prepare:'正在确认工作台空闲'
}

function size(bytes:number) {
  if (bytes < 1024) return bytes+' B'
  if (bytes < 1048576) return (bytes/1024).toFixed(1)+' KB'
  return (bytes/1048576).toFixed(1)+' MB'
}

export function progressText({phase,version,bytes,total,rate}:UpdateProgress) {
  const title = labels[phase]+(version ? '  '+version : '')
  if (!total || bytes===undefined) return {
    label:title, fraction:null, amount:phase==='prepare' ? '空闲后将退出并安装更新' : ''
  }
  const fraction = Math.max(0,Math.min(1,bytes/total))
  const speed = rate && phase==='download' && bytes<total ? '  ·  '+size(rate)+'/s' : ''
  return {label:title+'  ·  '+Math.floor(fraction*100)+'%', fraction,
    amount:size(bytes)+' / '+size(total)+speed}
}

// No workbench URL, login token, preload bridge or remote assets in this window.
export function motionURL(html:string, mode:'launch'|'update') {
  const nonce=randomBytes(18).toString('base64')
  const page=html.replaceAll('__NONCE__',nonce).replace('__MODE__',mode)
  return 'data:text/html;charset=utf-8,'+encodeURIComponent(page)
}

export function motionWindow(parent?:BrowserWindow) {
  const win=new BrowserWindow({
    parent, title:parent?'PANGEA Desktop 更新':'PANGEA Desktop',
    width:480, height:320, show:false, frame:false, resizable:false, maximizable:false,
    fullscreenable:false, minimizable:!!parent, closable:false, backgroundColor:'#f5f8fc',
    ...(parent && process.platform==='win32' ? {
      titleBarStyle:'hidden' as const,
      titleBarOverlay:{color:'#f5f8fc00',symbolColor:'#103566',height:28}
    } : {}),
    webPreferences:{sandbox:true, contextIsolation:true, nodeIntegration:false, partition:'pangea-splash'}
  })
  if (process.platform !== 'darwin') win.removeMenu()
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.on('will-navigate',event=>event.preventDefault())
  win.webContents.session.setPermissionRequestHandler((_web,_permission,respond)=>respond(false))
  return win
}

// No user input releases this gate. A stalled renderer or codec must not
// strand the user behind an unclosable window. Reduced motion retains the
// full reading time on the static city, even if the renderer resolves early.
export async function playOpening(win: BrowserWindow, html: string, reveal: () => void) {
  const ready = new Promise<void>(resolve => win.once('ready-to-show', () => resolve()))
  const controller = new AbortController()
  const timeout = (ms: number) => timers.setTimeout(ms, false, {signal:controller.signal, ref:false})
  try {
    const loaded = await Promise.race([
      Promise.all([ready, win.loadURL(motionURL(html, 'launch'))]),
      timeout(5000)
    ])
    if (!loaded || win.isDestroyed()) return
    reveal()
    const playback = win.webContents.executeJavaScript('window.playLaunch()').catch(() => {})
    await Promise.race([Promise.all([timeout(8000), playback]), timeout(12000)])
  } catch {
    // A failed splash must not interrupt a healthy host.
  } finally {
    controller.abort()
  }
}

// A fast check may finish before the first paint. Only show the most recent
// state, and never bring a hidden progress window in front of a consent dialog.
export function updateView(parent:BrowserWindow, html:string):ProgressView {
  const win=motionWindow(parent)
  let current:ReturnType<typeof progressText> | undefined
  let ready=false, painting=false, visible=false
  const destroy=()=>{current=undefined; if(!win.isDestroyed())win.destroy()}
  async function paint() {
    if (!ready || painting || !current || win.isDestroyed()) return
    painting=true
    try {
      while (current && !win.isDestroyed() && !parent.isDestroyed()) {
        const state:ReturnType<typeof progressText>=current
        await win.webContents.executeJavaScript('window.paintUpdate('+JSON.stringify(state)+')')
        if (current!==state) continue
        if (!visible && !win.isDestroyed() && !parent.isDestroyed()) {
          visible=true
          if(win.isMinimized())win.restore()
          win.showInactive()
        }
        break
      }
    } catch { destroy() } // The taskbar remains available if rendering fails.
    finally { painting=false }
  }
  win.webContents.once('render-process-gone',destroy)
  void win.loadURL(motionURL(html,'update')).then(()=>{ ready=true; void paint() },destroy)
  return {
    show(state){ current=progressText(state); void paint() },
    hide(){ current=undefined; visible=false; if(!win.isDestroyed())win.hide() },
    destroy
  }
}
