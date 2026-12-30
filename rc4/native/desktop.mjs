import { spawn } from 'node:child_process'
import { join, win32 } from 'node:path'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { isolatedEnvironment, installDir } from './isolation.mjs'

export const isCheckSuite = suite => ['ui','extensions','inspect','restart','spaces','restoreSpaces','navigation'].includes(suite)

// No message text, raw selectors, console contents or user paths enter the receipt.
export class DesktopCheckError extends Error {
  constructor(suite, failure = {}) {
    const reason = ['UI_ASSERTION_FAILED','UI_STEP_TIMEOUT','CSP_CHECK_FAILED','UI_CHECK_FAILED',
      'DESKTOP_TIMEOUT','DESKTOP_EXITED'].includes(failure.failureCode) ? failure.failureCode : 'UI_CHECK_FAILED'
    super(reason)
    const {step, sourceLine} = failure
    this.diagnostic = {
      suite:isCheckSuite(suite) ? suite : 'cold',
      step:typeof step==='string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(step) ? step : 'renderer',
      ...(Number.isSafeInteger(sourceLine) && sourceLine > 0 && sourceLine <= 99999 ? {sourceLine} : {}),
      screenshot:failure.screenshot === true,
    }
  }
}

// The local splash and the authenticated workbench share one Electron process.
// Either side may finish first. Never pass a login URL to the splash.
export function prepareDesktop(instance, shellFolders) {
  return spawnDesktop(instance, {product:true, splash:true, shellFolders})
}

// Windows Shell expands known folders (including redirected desktops) in
// the caller's environment. HOME, app data, cwd and Chromium stay in the instance.
function applyShellFolders(env, {USERPROFILE, HOMEDRIVE, HOMEPATH}) {
  const absolute = path => path && !path.includes('\0') && win32.isAbsolute(path) && win32.parse(path).root.length > 1
  const home = HOMEDRIVE && HOMEPATH && HOMEDRIVE + HOMEPATH
  const validHome = absolute(home)
  const profile = absolute(USERPROFILE) ? USERPROFILE : validHome && home
  if (!profile) return
  // A domain user's home drive may differ from their local profile drive.
  env.USERPROFILE = profile
  env.HOMEDRIVE = validHome ? HOMEDRIVE : win32.parse(profile).root.replace(/[\\/]$/, '')
  env.HOMEPATH = validHome ? HOMEPATH : profile.slice(env.HOMEDRIVE.length) || '\\'
}

function spawnDesktop(instance, {check=false,suite,splash=false,product,shellFolders}) {
  const env = isolatedEnvironment(instance,false)
  if (process.platform === 'win32' && !check && instance === 'workbench' && shellFolders) {
    applyShellFolders(env,shellFolders)
  }
  // Display the same model in the native consent dialog. Team access stays on the host.
  if (!check && product && process.env.PANGEA_PRECISION_MODEL?.trim()) {
    env.PANGEA_PRECISION_MODEL = process.env.PANGEA_PRECISION_MODEL.trim()
  }
  const electron = process.platform === 'win32'
    ? join(installDir,'.vendor','electron','electron.exe')
    : join(installDir,'.vendor','electron','Electron.app','Contents','MacOS','Electron')
  const cli = [join(installDir,'out','main','index.js'),'--user-data-dir='+join(env.HOME,'electron'), '--disable-background-networking', '--disable-crash-reporter']
  if (splash) cli.push('--pangea-splash')
  if (check) cli.push('--check-ui')
  if (check && suite) {
    if (!isCheckSuite(suite)) throw Error('INVALID_SUITE')
    cli.push('--suite='+suite)
  }
  const window = spawn(electron,cli,{env,cwd:env.HOME,stdio:['ignore','ignore','ignore','ipc']})
  const ended=once(window,'exit').then(([code,signal])=>({code,signal}),()=>({code:1,signal:null}))
  const requested = Promise.withResolvers()
  window.once('message', message=>{
    if (message.kind==='request') requested.resolve()
  })
  async function dispose() {
    if (window.exitCode===null && window.signalCode===null && window.pid) window.kill('SIGKILL')
    await ended
  }
  return {window,ended,requested:requested.promise,dispose}
}

export async function openDesktop(host,{instance,check=false,suite,onRendered,initialChat,desktop,shellFolders}) {
  const resumed = host.evidence.recovery?.resumed
  const chat = initialChat ?? (resumed?.length === 1 ? resumed[0].chat : undefined)
  const {window,ended,requested} = desktop ?? spawnDesktop(instance,{check,suite,shellFolders,product:!!host.evidence.acpProviders})
  let evidence, updating=false, offered, confirmed
  // Host recovery has a separate budget. Start the renderer deadline only now.
  const startup = setTimeout(()=>{
    if (!evidence && window.exitCode===null) window.kill('SIGKILL')
  }, 120000)
  startup.unref()
  ended.then(()=>clearTimeout(startup),()=>clearTimeout(startup))
  async function install(message) {
    updating=true
    offered=confirmed=undefined
    const status = await host.requestUpdate(message.version,message.id).catch(()=>'failed')
    if (status==='scheduled') offered=message.id
    updating=false
    if (window.connected) window.send({kind:'update-result',id:message.id,status},()=>{})
  }
  window.on('message',message=>{
    if (message.kind==='install-update' && !updating && !check && instance==='workbench' &&
        process.platform==='win32' && evidence?.kind==='rendered') void install(message)
    if (message.kind==='update-confirmed' && offered===message.id) confirmed=offered
    if(message.kind==='rendered' && !evidence) {
      clearTimeout(startup)
      onRendered?.({electronPid:window.pid,visibleChat:message.visibleChat,policyApplied:message.policyApplied,securityAlerts:message.securityAlerts})
    }
    if(message.kind==='rendered' || message.kind==='failed') evidence=message
  })
  requested.then(()=>{
    if (window.connected) window.send({chat,entry:host.entry,picker:host.evidence.picker,
      inlineScripts:host.evidence.inlineScripts,product:!!host.evidence.acpProviders},()=>{})
  })
  const done = check ? Promise.race([ended, sleep(95000,null,{ref:false})]) : ended
  host.exit.then(()=>{ if(window.exitCode===null) window.kill('SIGTERM') })
  const exit = await done
  if (!exit) {
    window.kill('SIGKILL')
    await ended
    throw new DesktopCheckError(suite,{failureCode:'DESKTOP_TIMEOUT'})
  }
  if (exit.code!==0 || evidence?.kind!=='rendered') {
    if (check) throw new DesktopCheckError(suite,evidence?.kind==='failed' ? evidence : {failureCode:'DESKTOP_EXITED'})
    throw new Error('DESKTOP_FAILED')
  }
  if (confirmed) host.confirmUpdate(confirmed)
  return evidence
}

// No host URL, session, preload, or renderer-provided filenames are needed
// for the pre-start copy dialog or the offline report viewer.
export async function maintenanceDesktop(payload, shellFolders) {
  const {window, requested, ended, dispose} = spawnDesktop('workbench',{product:false,shellFolders})
  try {
    const ready = await Promise.race([requested.then(()=>true), ended.then(()=>false),
      sleep(30000,false,{ref:false})])
    if (!ready) throw Error('MAINTENANCE_UNAVAILABLE')
    const answer = new Promise(resolve=>{
      window.once('message', reply=>resolve(reply?.kind==='maintenance-result' ? reply.choice : null))
      window.send({kind:'maintenance',payload},()=>{})
    })
    const choice = await Promise.race([answer,ended.then(()=>null)])
    if (!['done','dismiss','retry','restore'].includes(choice)) throw Error('MAINTENANCE_UNAVAILABLE')
    await Promise.race([ended,sleep(2000,null,{ref:false})])
    return choice
  } finally { await dispose() }
}
