import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

// Only the host holding the live workbench lock can authorize an update.
// Keep the gate closed until shutdown. The outer launcher independently
// checks the signed release and installer after a successful handoff.
export function reserveUpdate(admission, home, version, timeout=15000) {
  if (!admission || typeof version !== 'string' ||
      !/^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/.test(version) ||
      version.split('.').some(part => Number(part) > 65535)) return {status:'failed'}
  const root = join(home,'updates')
  const staged = join(root,version)
  const token = randomUUID()
  const temp = join(root,'.pending-'+token)
  try {
    for (const path of [root,staged]) {
      if (!lstatSync(path).isDirectory() || relative(realpathSync.native(path),path)) return {status:'failed'}
    }
    for (const name of ['release.json','release.json.sig','PANGEA-Desktop-Setup-'+version+'-x64.exe']) {
      const item = lstatSync(join(staged,name))
      if (!item.isFile() || item.nlink !== 1 || !item.size) return {status:'failed'}
    }
    admission.freeze(token)
  } catch(error) { return {status:error.code === 'PANGEA_UPDATE_BUSY' ? 'busy' : 'failed'} }

  // A dropped response, hung window or cancelled quit must not leave a
  // live workbench frozen. Publish only on an acknowledged clean UI exit.
  let held = true
  const expires = Date.now()+timeout
  const timer = setTimeout(cancel,timeout).unref()
  function cancel() {
    if (!held) return
    held=false
    clearTimeout(timer)
    admission.release(token)
  }
  function commit() {
    if (!held) return false
    try {
      if (Date.now() >= expires || !lstatSync(root).isDirectory() || relative(realpathSync.native(root),root)) {
        cancel()
        return false
      }
      writeFileSync(temp,JSON.stringify({version})+'\n',{flag:'wx',mode:0o600,flush:true})
      renameSync(temp,join(root,'pending.json'))
      clearTimeout(timer)
      held=false
      return true
    } catch {
      try { unlinkSync(temp) } catch {}
      cancel()
      return false
    }
  }
  return {status:'scheduled',commit,cancel}
}

// The two IPC hops use parent/child handles only. No HTTP endpoint or
// renderer bridge gets access to the install request or its result.
export function requestUpdate(worker, version, id=randomUUID()) {
  return new Promise(resolve => {
    const deadline = Date.now()+5000
    const timer = setTimeout(failed,6500)
    function finish(status) {
      clearTimeout(timer)
      worker.off('message',onMessage)
      worker.off('disconnect',failed)
      resolve(status)
    }
    function failed() { finish('failed') }
    function onMessage(message) {
      if (message?.kind==='update-result' && message.id===id) finish(message.status)
    }
    worker.on('message',onMessage)
    worker.once('disconnect',failed)
    if (!worker.connected) return failed()
    worker.send({kind:'install-update',id,version,deadline},error=>{if (error) failed()})
  })
}
