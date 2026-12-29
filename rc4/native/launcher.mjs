import { fork } from 'node:child_process'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { requestUpdate } from './installed-update.mjs'
import { isolatedEnvironment, installDir } from './isolation.mjs'

// Only the supervising parent receives the private login URL. Child output is
// counted, never copied into logs, including partial output before an abort.
export async function startHost({instance='local', acp=false, onProfileClaimed, projectGitProfile, agentProfile, codeHubProfile}={}) {
  const env = isolatedEnvironment(instance,acp)
  const child = fork(join(installDir,'host-worker.mjs'), [instance, acp?'acp':'base'], {
    env, cwd:env.HOME, windowsHide:true, execArgv:[], stdio:['ignore','pipe','pipe','ipc'],
  })
  const log = {stdout:0, stderr:0}
  let stopped = false, closing = false, exited, updateId, acknowledged
  for (const key of Object.keys(log)) child[key].on('data', data => { log[key] += data.length })
  const exit = once(child,'exit').then(([code,signal])=>exited={code,signal})
  const stop = async () => {
    closing = true
    if (child.connected && !stopped) child.send({kind:'stop',updateId},()=>{})
    const result = await Promise.race([exit, sleep(8500, null, {ref:false})])
    if (!result) {
      child.kill('SIGTERM')
      if (!await Promise.race([exit, sleep(6000,null,{ref:false})])) child.kill('SIGKILL')
      await exit
      throw new Error('HOST_STOP_TIMEOUT')
    }
    if (!stopped || result.code !== 0) throw new Error('HOST_STOP_FAILED')
    // Stale pointers, reservation timeouts and failed shutdowns must
    // never instruct the installed launcher to run a cached installer.
    if (updateId && acknowledged===updateId) process.exitCode=12
    return {...result, stopped, outputBytes:log}
  }
  try {
    const ready = new Promise((resolve,reject) => {
      child.on('message', message => {
        if (message.kind === 'request-desktop-profiles' && instance === 'workbench' && acp) {
          child.send({kind:'desktop-profiles', projectGitProfile, agentProfile, codeHubProfile}, error => {
            if (error) reject(new Error('DESKTOP_PROFILE_TRANSFER_FAILED'))
          })
          projectGitProfile = agentProfile = codeHubProfile = undefined
        }
        if (message.kind === 'profile-claimed') {
          try { onProfileClaimed?.() } catch (error) { reject(error) }
        }
        if (message.kind === 'ready') resolve(message)
        if (message.kind === 'error') reject(new Error(message.reason))
        if (message.kind === 'stopped') { stopped=true; acknowledged=message.updateId }
      })
      exit.then(()=>reject(new Error('HOST_EXITED')),reject)
    })
    const message = await Promise.race([ready, sleep(acp ? 200000 : 45000,null,{ref:false})])
    if (!message) throw new Error('HOST_START_TIMEOUT')
    const {entry,evidence}=message
    const host = {evidence, stop, exit, pid:child.pid, get exited(){return exited}, get closing(){return closing}}
    // Avoid accidentally printing the credential even if the owner logs host.
    return Object.defineProperties(host,{
      entry:{value:entry},
      requestUpdate:{value:(version,id)=>requestUpdate(child,version,id)},
      confirmUpdate:{value:id=>{updateId=id}},
    })
  } catch(error) {
    if (!await Promise.race([exit,sleep(1000,null,{ref:false})])) await stop().catch(()=>{})
    throw error
  }
}

// Supervise a ready DSH host, never repeat a failed bootstrap, an explicit
// shutdown or a failed UI operation. Dispose the old UI before reconnecting.
export async function superviseHost(options, serve, {signal, prepareDesktop}={}) {
  for (let attempt=0; attempt<2; attempt++) {
    if (signal?.aborted) return
    let desktop
    const host = await startHost({...options, onProfileClaimed:()=>{
      if (!signal?.aborted) desktop ??= prepareDesktop?.(options.instance)
    }}).catch(async error=>{
      await desktop?.dispose()
      throw error
    })
    let stop
    const cancel = () => { stop ??= host.stop(); stop.catch(()=>{}) }
    signal?.addEventListener('abort',cancel,{once:true})
    let failure, result
    try {
      if (!signal?.aborted) result = await serve(host,attempt,desktop)
    } catch (error) {
      failure = error
    } finally {
      signal?.removeEventListener('abort',cancel)
      if (!host.exited && !host.closing) cancel()
      await Promise.all([stop, desktop?.dispose()])
    }
    if (signal?.aborted) return
    if (host.exited && !host.closing && host.exited.code !== 0) {
      if (attempt===1) throw new Error('HOST_RESTART_LIMIT')
      await sleep(450)
      continue
    }
    if (failure) throw failure
    return result
  }
}

if (import.meta.main) {
  const args=process.argv.slice(2)
  const {openDesktop,isCheckSuite,prepareDesktop} = await import('./desktop.mjs')
  if (args.some(flag=>!['--acp','--smoke','--check-ui','--observe-window'].includes(flag) &&
      !flag.startsWith('--instance=') && !(flag.startsWith('--suite=') && isCheckSuite(flag.slice(8))))) {
    console.error('UNKNOWN_MODE')
    process.exit(2)
  }
  const instance = args.find(flag=>flag.startsWith('--instance='))?.slice(11) ?? 'local'
  const controller = new AbortController()
  for (const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>controller.abort())
  const interactive = args.includes('--acp') && !args.includes('--smoke') && !args.includes('--check-ui')
  const profiles = {}
  if (interactive && instance === 'workbench' && process.send) {
    const received = once(process,'message',{signal:AbortSignal.timeout(15000)})
    process.send({kind:'request-workbench-profiles'})
    const [message] = await received
    if (message?.kind !== 'workbench-profiles') throw Error('DESKTOP_PROFILE_TRANSFER_FAILED')
    profiles.projectGitProfile = message.projectGitProfile
    profiles.codeHubProfile = message.codeHubProfile
    process.disconnect()
  }
  await superviseHost({instance,acp:args.includes('--acp'),...profiles},async (host,attempt,desktop)=>{
    const { inlineScripts, ...publicEvidence } = host.evidence
    console.log(JSON.stringify({event:'host-ready',attempt,...publicEvidence}))
    if (!args.includes('--smoke')) {
      const result = await openDesktop(host,{
        instance, desktop, check:args.includes('--check-ui'), suite:args.find(flag=>flag.startsWith('--suite='))?.slice(8),
        onRendered: args.includes('--observe-window') ? meta=>console.log(JSON.stringify({event:'window-ready',...meta})) : undefined,
      })
      console.log(JSON.stringify(result))
    }
  },{signal:controller.signal, prepareDesktop:interactive ? prepareDesktop : undefined})
}
