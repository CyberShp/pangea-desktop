import { boot } from './boot.mjs'
if (!process.send) throw new Error('HOST_NEEDS_PRIVATE_IPC')

let running
let closing = false
async function close() {
  if (closing) return
  closing = true
  if (running) {
    await running.stop()
    process.send?.({kind:'stopped'}, () => process.disconnect?.())
  }
}
process.on('disconnect', () => { void close() })
process.on('message', message => { if (message?.kind === 'stop') void close() })

try {
  running = await boot({instance:process.argv[2], acp:process.argv[3] === 'acp'})
  if (!process.connected || closing) await running.stop()
  else process.send({kind:'ready', entry:running.entry, evidence:running.evidence})
} catch(error) {
  const reason = /^(PRODUCT_NOT_READY|PRODUCT_TOOLS_INCOMPLETE|CAPABILITY_READ_FAILED|ACP_SERVICE_INCOMPLETE|INSTANCE_LOCKED|UNEXPECTED_DEFAULT_MODEL|SKIPPED_BUNDLE|MISSING_BUNDLE|MISSING_SERVICE_[a-zA-Z]+|AUTH_[A-Z_]+|WORKBENCH_NOT_READY|BAD_WORKSPACE_REPLY|BROWSER_EXCHANGE|NO_PICKER_BACKEND|UNSAFE_HANDOFF|INVALID_ENTRY|ISOLATION_PATH|HOST_JOB_UNAVAILABLE|CSP_UNRECOGNIZED_ENTRY|CSP_UNRECOGNIZED_INDEX)$/.test(error.message) ? error.message : 'HOST_STARTUP_FAILED'
  process.exitCode = 1
  if (process.connected) process.send({kind:'error', reason}, () => process.disconnect())
}
