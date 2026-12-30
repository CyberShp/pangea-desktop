/// <reference types="vite/client" />
import { playOpening, motionWindow, updateView } from './motion'
import splashHtml from './launch-splash.html?raw'
import launchClip from './motion/launch.webm?inline'
import updateClip from './motion/update.webm?inline'
import city from './motion/skyline.jpg?inline'
import chip from './motion/chip.jpg?inline'
import { productFrameScript, readyProductFrame } from './product-frame'
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, isAbsolute, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { maintenanceDialog, queueImport, type MaintenanceRequest } from './maintenance-dialog'
import { openBuildDirectory, openBuildLink } from './build-link'
import { displayPreferences } from './display-preferences'
import { selectNativeInput } from './native-input'
import { showPrecisionDialog } from './runtime/precision-dialog'
import { installUpdateController, validUpdateAction } from './installed-update-menu'
import { raiseWindowWithoutStealingFocus } from './window-raise'

const nativeRoot = realpathSync.native(join(import.meta.dirname, '..', '..'))
const loadCheck = createRequire(import.meta.url)
type InitialChat = {sessionId:string,workspaceId:string,taskId:string}
type Launch = { chat?:InitialChat, entry: string, picker: string, product: boolean, inlineScripts: string[] }
const check = process.argv.includes('--check-ui')
const home = process.env.HOME || ''
const instances = process.env.PANGEA_RC4_INSTANCE_ROOT || join(nativeRoot, '.instances')
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const directDirectory = (path: string) => isAbsolute(path) && lstatSync(path).isDirectory() && samePath(realpathSync.native(path), path)
if (!process.send || !home || !samePath(dirname(home), instances) ||
    !directDirectory(instances) || !directDirectory(home)) process.exit(1)
app.setName('PANGEA')
for(const key of ['userData','sessionData','logs','crashDumps'] as const) {
  const path=join(home,'electron',key)
  mkdirSync(path,{recursive:true})
  app.setPath(key,path)
}
app.commandLine.appendSwitch('disable-features','Translate')
if(check) app.dock?.hide()
let win: BrowserWindow
let splash: BrowserWindow | undefined
let opening: Promise<void> | undefined
const savedDisplay = check ? null : displayPreferences(app.getPath('userData'))

// Inline only the active film. The Windows distribution ships a single main bundle.
function motionPage(launch: boolean, preferences: Awaited<ReturnType<typeof displayPreferences>> | null) {
  const visual = preferences?.motion
  return splashHtml.replace('__MOTION__', preferences?.reduced ? 'quiet' : 'full')
    .replace('__SHAPE__', visual?.shape ?? 'rose').replace('__SPEED__', visual?.speed ?? 'normal')
    .replace('__BACKGROUND__', visual?.background ?? 'normal')
    .replace('__CITY__', city).replace('__POSTER__', launch ? chip : city)
    .replace('__CLIP__', launch ? launchClip : updateClip)
}
// A launch message is sent only after native recovery and host readiness.
let hostReady = false
function showWorkbenchWait() {
  if (!hostReady || !splash || splash.isDestroyed()) return
  void splash.webContents.executeJavaScript('window.showWorkbenchWait?.()').catch(() => {})
}
let step='ready'
const suite = check && process.argv.find(arg=>arg.startsWith('--suite='))?.slice(8)
const warnings: string[] = []
const errors: string[] = []
const redact = (s: unknown)=>String(s).replace(/(token|cookie|authorization)[^\s]*/ig,'[redacted]').slice(0,280)
const counts={requestsBlocked:0,pickerRequests:0}
function finish(message: unknown, code: number){
  if (!process.connected) return app.exit(code)
  process.send?.(message, undefined, undefined, () => app.exit(code))
}
async function showSplash() {
  await app.whenReady()
  splash = motionWindow()
  const current = splash
  // Keep the host handshake and the hidden workbench loading in parallel.
  opening = playOpening(current, motionPage(true, await savedDisplay), () => {
    showWorkbenchWait()
    if (splash === current) raiseWindowWithoutStealingFocus(current, process.platform, () => app.isActive())
  })
}

async function start({chat,entry,picker,product,inlineScripts}: Launch) {
  await app.whenReady()
  const {origin} = new URL(entry)
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error()
  hostReady = true
  showWorkbenchWait()
  step='window'
  const display = product ? await savedDisplay : null
  win = new BrowserWindow({title:'PANGEA · 测试工作台',show:false,width:1320,height:900,backgroundColor:'#f1f6fc',webPreferences:{
    preload:join(nativeRoot,'out','preload','index.cjs'), contextIsolation:true, nodeIntegration:false,sandbox:true,
    partition:'pangea-isolated',backgroundThrottling:false,additionalArguments:[
      ...(display ? [display.reduced ? '--pangea-motion=quiet' : '--pangea-motion=full'] : []),
      ...(display?.motion ? ['--pangea-appearance='+encodeURIComponent(JSON.stringify(display.motion))] : []),
      '--pangea-origin='+origin, ...(picker==='native'?['--pangea-native-picker']:[]), ...(product?['--pangea-product',
        '--pangea-workbench='+encodeURIComponent(join(home,'work'))]:[]),
    ],
  }})
  if (product && process.platform !== 'darwin') win.removeMenu()
  if(product) win.on('page-title-updated',(event,title)=>{
    event.preventDefault()
    win.setTitle(title.replace(/DeepSeek Harness$/i,'PANGEA') || 'PANGEA')
  })
  const web=win.webContents
  if (display) {
    const trusted = (event: IpcMainInvokeEvent) => event.sender===web && event.senderFrame===web.mainFrame &&
      new URL(web.mainFrame.url).origin===origin
    ipcMain.handle('pangea:read-favorites', (event, scope: unknown) =>
      trusted(event) ? display.favorites(scope) : null)
    ipcMain.handle('pangea:save-favorites', (event, scope: unknown, ids: unknown) =>
      trusted(event) && display.setFavorites(scope, ids))
    ipcMain.handle('pangea:reduce-motion', (event, value: unknown) =>
      trusted(event) && display.setReduced(value))
    ipcMain.handle('pangea:save-motion', (event, value: unknown) =>
      trusted(event) && display.setMotion(value))
  }
  let chatPending = !!chat && product
  ipcMain.handle('pangea:initial-chat', event=>{
    if (!chatPending || event.sender !== web || event.senderFrame !== web.mainFrame ||
        new URL(web.mainFrame.url).origin !== origin) return null
    chatPending = false
    return chat
  })
  ipcMain.handle('pangea:open-build-link', (event,value:unknown)=>{
    if (!product || check || event.sender!==web || event.senderFrame!==web.mainFrame ||
        new URL(web.mainFrame.url).origin!==origin) return 'blocked'
    return openBuildLink(value, url=>shell.openExternal(url))
  })
  ipcMain.handle('pangea:open-build-directory', (event,value:unknown)=>{
    if (!product || check || event.sender!==web || event.senderFrame!==web.mainFrame ||
        new URL(web.mainFrame.url).origin!==origin) return 'blocked'
    return openBuildDirectory(value, path=>shell.openPath(path))
  })
  let securityAlerts = 0
  web.on('console-message',(details)=>{
    if (/Electron Security Warning|Content Security Policy|EvalError/i.test(details.message)) securityAlerts++
    if(!check) return
    if(details.level === 'error' && errors.length < 12) errors.push(redact(details.message))
    if(details.level === 'warning' && warnings.length < 12) warnings.push(redact(details.message))
  })
  web.on('will-attach-webview', event => event.preventDefault())
  web.setWindowOpenHandler(()=>({action:'deny'}))
  web.on('will-navigate',(event,url)=>{ if(new URL(url).origin!==origin) event.preventDefault() })
  web.session.setPermissionRequestHandler((_web,_permission,callback)=>callback(false))
  if (!Array.isArray(inlineScripts) || !inlineScripts.length || inlineScripts.some(hash => !/^[a-zA-Z0-9+/]{43}=$/.test(hash))) {
    throw new Error('Invalid bootstrap script digests')
  }
  // The host serves a CSP-compatible rc.4 module. Only allow this authenticated
  // bootstrap's inline scripts and same-origin modules, never string evaluation.
  const trusted = inlineScripts.map(hash => "'sha256-" + hash + "'").join(' ')
  const policy = `script-src 'self' ${trusted}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`
  let policyApplied = false
  web.session.webRequest.onHeadersReceived((details, done) => {
    if (details.resourceType !== 'mainFrame' || new URL(details.url).origin !== origin) return done({})
    const headers = details.responseHeaders ?? {}
    const key = Object.keys(headers).find(name => name.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy'
    if (details.statusCode === 200) policyApplied = true
    done({ responseHeaders: {
      ...headers,
      [key]: [...(headers[key] ?? []), policy]
    } })
  })
  web.session.webRequest.onBeforeRequest((details,done)=>{
    const u = new URL(details.url)
    const allowed = [origin,origin.replace('http:', 'ws:')].includes(u.origin) || ['data:','about:'].includes(u.protocol)
    if(!allowed) counts.requestsBlocked++
    done({cancel:!allowed})
  })
  let busy=false
  const canPick = (event: IpcMainInvokeEvent) => picker==='native' && !busy &&
    event.sender===web && event.senderFrame===web.mainFrame && new URL(event.senderFrame.url).origin===origin
  ipcMain.handle('pangea:select-precision', async event => {
    if (!product || !canPick(event) || check) return null
    busy=true
    try {
      const knowledge = join(home, 'knowledge')
      const work = join(home, 'work')
      if (![work, knowledge, join(knowledge,'tickets')].every(directDirectory)) throw Error('ISOLATION_PATH')
      return await showPrecisionDialog(win, knowledge, work)
    } finally {busy=false}
  })
  async function choose(event: IpcMainInvokeEvent,kind: 'openFile' | 'openDirectory',purpose?: string){
    if (!canPick(event)) return null
    if (check && kind==='openFile') return null
    busy=true
    try {
      return await selectNativeInput(kind, purpose, async options => {
        counts.pickerRequests++
        if (!check) return dialog.showOpenDialog(win, options)
        // Exercise the production selection path with a source outside work.
        const path = suite==='spaces' ? join(home,'demo-workspace')
          : suite==='ui' ? join(home,'sample-source') : join(home,'work')
        return {canceled:counts.pickerRequests===1,filePaths:[path]}
      })
    } finally {busy=false}
  }
  ipcMain.handle('native:pick-directory', (event,purpose)=>choose(event,'openDirectory',purpose))
  ipcMain.handle('pangea:pick-file', (event,purpose)=>choose(event,'openFile',purpose))
  step='loading'
  await win.loadURL(entry)
  step='renderer'
  async function until(condition: () => unknown, timeout=18000) {
    const deadline=Date.now()+timeout
    do {
      const result = await condition()
      if(result) return result
      await sleep(150)
    } while(Date.now()<deadline)
    throw new Error('TIMEOUT')
  }
  const readState = () => web.executeJavaScript(`({
    cleanURL:location.search === '',
    backend:window.__DSH_DIRECTORY_PICKER_BACKEND__?.kind,
    bridge:typeof window.__DSH_DIRECTORY_PICKER__?.pick==='function',
    files:typeof window.__PANGEA_FILE_PICKER__?.pick==='function',
    buttons:document.querySelectorAll('button').length,
    input:!!document.querySelector('textarea,[contenteditable=true]'),
    workspaceButton:!!document.querySelector('button[aria-label="添加工作区"],button[aria-label="Add workspace" i]'),
    text:document.body.innerText.length,
  })`)
  let visibleChat: string | undefined
  // Recheck the actual destination after the film. An earlier frame may be stale.
  await opening
  if (product) {
    step='pangea'
    // A stale recovery handoff falls back to the workbench in the plugin.
    // Never reveal the temporary DSH composer or an unrelated conversation.
    await until(async()=>{
      const frame = await web.executeJavaScript(productFrameScript)
      if (!readyProductFrame(frame, chatPending ? undefined : chat?.sessionId)) return false
      visibleChat = frame.sessionId
      return true
    }, 36000) // Preserve the previous renderer + navigation startup budgets.
  }
  let result
  if (suite) {
    if (!['ui','extensions','inspect','restart','spaces','restoreSpaces','navigation'].includes(suite)) throw Error('INVALID_SUITE')
    step='suite-'+suite
    result=await loadCheck(join(nativeRoot, 'checks', suite+'.cjs'))({web,win,home,step:(name: string)=>{step=name},sleep,until,counts,errors})
  }
  const state = suite || product ? await readState() : await until(async()=>{
    const s=await readState()
    return s.cleanURL && s.workspaceButton && s.buttons>8 && s.text>50 && s
  })
  if(state.backend!==picker||state.bridge!==(picker==='native')) throw Error()
  if (!state.cleanURL) throw Error('UNCLEAN_ENTRY')
  if(check && !suite && state.bridge && !product) {
    step='picker-dismiss'
    await sleep(800)
    await web.executeJavaScript(`[...document.querySelectorAll('button')].find(b=>['继续','Continue'].includes(b.innerText.trim()))?.click()`)
    await sleep(500)
    const addWorkspace=()=>web.executeJavaScript(`document.querySelector('button[aria-label="添加工作区"],button[aria-label="Add workspace" i]').click()`)
    step='picker-cancel'
    await addWorkspace()
    await until(()=>counts.pickerRequests===1)
    await sleep(450)
    step='picker-select'
    await addWorkspace()
    await until(()=>counts.pickerRequests===2)
    await until(()=>web.executeJavaScript(`document.body.innerText.split('\\n').includes('work')`))
    await sleep(650)
    if(counts.pickerRequests!==2) throw Error()
  }
  // --verify opens the actual installed workbench, not a disposable test profile.
  if(check && !samePath(home,join(instances,'workbench'))) {
    writeFileSync(join(home,'workbench.png'),(await web.capturePage()).toPNG())
  }
  const evidence = {visibleChat,build:'electron-vite-pangea',kind:'rendered',result,errors,warnings,electron:process.versions.electron,...await readState(),...counts,policyApplied,securityAlerts}
  if (check && (!policyApplied || securityAlerts)) throw new Error('CSP_CHECK_FAILED')
  if(check) return finish(evidence,0)
  if (product && !check) {
    let selecting = false
    ipcMain.handle('pangea:legacy-import',async event=>{
      if (selecting || event.sender!==web || event.senderFrame!==web.mainFrame ||
          new URL(web.mainFrame.url).origin!==origin || !samePath(home,join(instances,'workbench'))) return
      selecting = true
      try { await queueImport(win,home) } finally { selecting = false }
    })
    const update = installUpdateController(win,nativeRoot,home,()=>updateView(win,motionPage(false, display)))
    if (update) ipcMain.handle('pangea:check-installed', (event,action,url) => {
      if (event.sender!==web || event.senderFrame!==web.mainFrame ||
          new URL(web.mainFrame.url).origin!==origin || !validUpdateAction(action,url)) return
      return update(action,url)
    })
  }
  raiseWindowWithoutStealingFocus(win, process.platform, () => app.isActive())
  splash?.destroy()
  splash = undefined
  process.send?.(evidence)
}
let maintaining = false
app.on('window-all-closed',()=>{ if (!maintaining) app.quit() })
process.once('disconnect',()=>app.exit())
async function launch(message:Launch|MaintenanceRequest) {
  if ('kind' in message) {
    if (message.kind!=='maintenance' || check || !samePath(home,join(instances,'workbench'))) throw Error('INVALID_MAINTENANCE')
    maintaining = true
    await app.whenReady()
    const choice = await maintenanceDialog(home,message.payload)
    finish({kind:'maintenance-result',choice},0)
    return
  }
  await start(message)
}
process.once('message',(message: Launch|MaintenanceRequest)=>launch(message).catch(async error=>{
  let screenshot = false
  if (check && !samePath(home,join(instances,'workbench')) && win && !win.isDestroyed()) {
    try {
      writeFileSync(join(home,'failed.png'), (await win.webContents.capturePage()).toPNG(), {mode:0o600})
      screenshot = true
    } catch { /* Reporting the original failure takes precedence. */ }
  }
  // Assertion messages often contain the full DOM, paths and session data.
  // Only transfer a known category and the line of the packaged check.
  const failureCode = error?.code === 'ERR_ASSERTION' ? 'UI_ASSERTION_FAILED'
    : error?.message === 'TIMEOUT' ? 'UI_STEP_TIMEOUT'
    : error?.message === 'CSP_CHECK_FAILED' ? 'CSP_CHECK_FAILED' : 'UI_CHECK_FAILED'
  const frame = String(error?.stack ?? '').match(/^[ \t]+at .*[/\\]checks[/\\]([a-zA-Z]+)\.cjs:(\d+):\d+\)?$/m)
  const sourceLine = frame && frame[1] === suite ? Number(frame[2]) : undefined
  finish({kind:'failed',...(check ? {step,failureCode,sourceLine,screenshot} : {})},1)
}))
async function requestLaunch() {
  if (!check && process.argv.includes('--pangea-splash')) {
    // A failed decorative window must not prevent the real workbench opening.
    try { await showSplash() }
    catch { /* Destroy the hidden splash together with the main-window handoff. */ }
  }
  process.send?.({kind:'request'})
}
void requestLaunch()
