import { once } from 'node:events'
import { boot } from './boot.mjs'
import { reserveUpdate } from './installed-update.mjs'
if (!process.send) throw new Error('HOST_NEEDS_PRIVATE_IPC')

let running, reservation
let closing = false
async function close(updateId) {
  if (closing) return
  closing = true
  if (running) {
    const approved = updateId && reservation?.id===updateId && reservation.commit()
    if (!approved) reservation?.cancel()
    await running.stop()
    process.send?.({kind:'stopped',updateId:approved ? updateId : undefined}, () => process.disconnect?.())
  }
}
process.on('disconnect', () => { void close() })
process.on('message', message => {
  if (message?.kind === 'stop') return void close(message.updateId)
  if (message?.kind !== 'install-update') return
  const allowed = !closing && running && process.argv[2]==='workbench' &&
    process.argv[3]==='acp' && message.deadline >= Date.now()
  const result = allowed ? reserveUpdate(running.ctx.pangeaUpdateAdmission,process.env.HOME,message.version) : {status:'failed'}
  if (result.status==='scheduled') reservation={id:message.id,...result}
  process.send?.({kind:'update-result',id:message.id,status:result.status},error=>{if (error) result.cancel?.()})
})

try {
  let agentProfile
  // Request after installing our IPC listener. Repeated for a replacement
  // worker after a crash. No profile is supplied to self-tests or verification.
  if (process.argv[2] === 'workbench' && process.argv[3] === 'acp') {
    const received = once(process, 'message', {signal:AbortSignal.timeout(15000)})
    process.send({kind:'request-desktop-profiles'})
    const [message] = await received
    if (message?.kind !== 'desktop-profiles') throw Error('DESKTOP_PROFILE_TRANSFER_FAILED')
    agentProfile = message.agentProfile
    if (message.codeHubProfile?.PANGEA_CODEHUB_TOKEN) {
      const {installCodeHubProfile} = await import('dsh-pangea-companion/codehub-profile')
      installCodeHubProfile(message.codeHubProfile)
    }
    if (message.projectGitProfile) {
      const {installProjectGitProfile} = await import('dsh-pangea-companion/project-git')
      installProjectGitProfile(message.projectGitProfile)
    }
  }
  running = await boot({
    instance:process.argv[2], acp:process.argv[3] === 'acp', agentProfile,
    onProfileClaimed:()=>{ if (process.connected) process.send({kind:'profile-claimed'}) },
  })
  if (!process.connected || closing) await running.stop()
  else process.send({kind:'ready', entry:running.entry, evidence:running.evidence})
} catch(error) {
  const reason = /^(PRODUCT_NOT_READY|PRODUCT_TOOLS_INCOMPLETE|CAPABILITY_READ_FAILED|ACP_SERVICE_INCOMPLETE|INSTANCE_LOCKED|AGENT_TEMPLATE_[A-Z_]+|UNEXPECTED_DEFAULT_MODEL|SKIPPED_BUNDLE|MISSING_BUNDLE|MISSING_SERVICE_[a-zA-Z]+|AUTH_[A-Z_]+|WORKBENCH_NOT_READY|BAD_WORKSPACE_REPLY|BROWSER_EXCHANGE|NO_PICKER_BACKEND|UNSAFE_HANDOFF|INVALID_ENTRY|ISOLATION_PATH|HOST_JOB_UNAVAILABLE|CSP_UNRECOGNIZED_ENTRY|CSP_UNRECOGNIZED_INDEX)$/.test(error.message) ? error.message : 'HOST_STARTUP_FAILED'
  process.exitCode = 1
  if (process.connected) process.send({kind:'error', reason}, () => process.disconnect())
}
