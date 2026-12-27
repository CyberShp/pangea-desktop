import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { isolatedEnvironment, installDir } from './isolation.mjs'

export const isCheckSuite = suite => ['ui','extensions','inspect','restart','spaces','restoreSpaces','navigation'].includes(suite)

export async function openDesktop(host,{instance,check=false,suite,onRendered,initialChat}) {
  const resumed = host.evidence.recovery?.resumed
  const chat = initialChat ?? (resumed?.length === 1 ? resumed[0].chat : undefined)
  const env = isolatedEnvironment(instance,false)
  // Display the same model in the native consent dialog. Team access stays on the host.
  if (!check && host.evidence.acpProviders && process.env.PANGEA_PRECISION_MODEL?.trim()) {
    env.PANGEA_PRECISION_MODEL = process.env.PANGEA_PRECISION_MODEL.trim()
  }
  const electron = process.platform === 'win32'
    ? join(installDir,'.vendor','electron','electron.exe')
    : join(installDir,'.vendor','electron','Electron.app','Contents','MacOS','Electron')
  const cli = [join(installDir,'out','main','index.js'),'--user-data-dir='+join(env.HOME,'electron'), '--disable-background-networking', '--disable-crash-reporter']
  if (check) cli.push('--check-ui')
  if (check && suite) {
    if (!isCheckSuite(suite)) throw Error('INVALID_SUITE')
    cli.push('--suite='+suite)
  }
  const window = spawn(electron,cli,{env,cwd:env.HOME,stdio:['ignore','ignore','ignore','ipc']})
  const ended=once(window,'exit').then(([code,signal])=>({code,signal}))
  let evidence
  window.on('message',message=>{
    if(message.kind==='request') window.send({chat,entry:host.entry,picker:host.evidence.picker,inlineScripts:host.evidence.inlineScripts,product:!!host.evidence.acpProviders})
    if(message.kind==='rendered' && !evidence) {
      onRendered?.({electronPid:window.pid,visibleChat:message.visibleChat,policyApplied:message.policyApplied,securityAlerts:message.securityAlerts})
    }
    if(message.kind==='rendered' || message.kind==='failed') evidence=message
  })
  const done = check ? Promise.race([ended, sleep(95000,null,{ref:false})]) : ended
  host.exit.then(()=>{ if(window.exitCode===null) window.kill('SIGTERM') })
  const exit = await done
  if (!exit) {
    window.kill('SIGKILL')
    await ended
    throw new Error('DESKTOP_TIMEOUT')
  }
  if(exit.code!==0 || evidence?.kind!=='rendered') throw new Error('DESKTOP_FAILED '+JSON.stringify(evidence ?? exit))
  return evidence
}
