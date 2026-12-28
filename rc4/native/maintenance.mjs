import { existsSync, lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { claimGuard, installDir, isolatedEnvironment } from './isolation.mjs'
import { preflightAgentTemplate, restoreAgentTemplate } from './agent-template.mjs'

// A queued path is a suggestion only. The operator sees a fresh inventory
// and explicitly confirms the source before any data is copied.
export function importRequest(home, base, profile) {
  const request = join(home,'.legacy-import.json')
  const info = lstatSync(request,{throwIfNoEntry:false})
  const roaming = isAbsolute(profile?.APPDATA || '') ? profile.APPDATA : undefined
  const stage = join(home,'.pangea-legacy-import-v1')
  const prepared = join(stage,'prepared.json')
  if (existsSync(prepared)) {
    // Publication may have stopped between directories. Do not let the
    // workbench modify this partial import until the pending rename ends.
    const started = join(stage,'started.json')
    let source = ''
    try {
      const file = lstatSync(started)
      if (lstatSync(stage).isDirectory() && file.isFile() && file.size < 32768) {
        const saved = JSON.parse(readFileSync(started,'utf8')).source
        if (typeof saved==='string' && isAbsolute(saved)) source = saved
      }
    } catch { /* Offer re-selection when the old location is unavailable. */ }
    return {request:info?.isFile()?request:undefined,message:{action:'import',source,roaming,interrupted:true}}
  }
  if (info) {
    if (info.isFile() && info.nlink === 1 && info.size < 32768) {
      try {
        const {source} = JSON.parse(readFileSync(request,'utf8'))
        if (typeof source === 'string' && isAbsolute(source) && !source.includes('\0')) {
          return {request, message:{action:'import',source,roaming}}
        }
      } catch { /* A corrupt request never causes an automatic copy. */ }
    }
    return {request:info.isFile()?request:undefined, message:{action:'invalid-request'}}
  }
  if (existsSync(join(home,'dsh','profiles','web','package.json'))) return
  const local = profile?.LOCALAPPDATA
  const roots = [
    ...(isAbsolute(local || '') ? [join(local,'PANGEA-v16'), join(local,'PANGEA-Data')] : []),
    join(dirname(base),'pangea-desktop','launch-root'), join(dirname(base),'launch-root'),
  ]
  const source = roots.find(path => {
    if (path.toLowerCase() === base.toLowerCase()) return false
    try {
      return [join(path,'instances','workbench','work','pangea-data'),join(path,'pangea-data')]
        .some(dir=>lstatSync(dir,{throwIfNoEntry:false})?.isDirectory())
    } catch { return false }
  })
  if (source) return {message:{action:'import',source,roaming,automatic:true}}
}

export async function beforeStartup(base, profile, show) {
  const home = isolatedEnvironment('workbench').HOME
  const unlock = claimGuard(home)
  try {
    const pending = importRequest(home,base,profile)
    if (!pending) return
    const choice = await show(pending.message)
    if (existsSync(join(home,'.pangea-legacy-import-v1','prepared.json'))) {
      await show({action:'readonly',reason:'IMPORT_INCOMPLETE'})
      return false
    }
    if (pending.request && ['done','dismiss'].includes(choice)) {
      try { unlinkSync(pending.request) } catch { /* The next preview remains idempotent. */ }
    }
  } finally { unlock() }
}

export async function recoverStartup(reason, show, templateRoot = join(installDir,'..','runtime','agent')) {
  const home = isolatedEnvironment('workbench').HOME
  const unlock = claimGuard(home)
  try {
    if (['AGENT_TEMPLATE_LOCAL_CHANGES','AGENT_TEMPLATE_UNMANAGED_CODE'].includes(reason)) {
      let review
      try { review = preflightAgentTemplate(templateRoot,home) }
      catch { await show({action:'readonly',reason:'AGENT_TEMPLATE_CHANGED'}); return false }
      if (!review.conflicts.length) return true
      const selection = await show({action:'template', count:review.conflicts.length,
        paths:review.conflicts.slice(0,16).map(item=>item.path)})
      if (selection !== 'restore') return false
      let backup
      try { backup = restoreAgentTemplate(templateRoot,home,review) }
      catch (error) {
        await show({action:'readonly',reason:error.message==='AGENT_TEMPLATE_CHANGED' ?
          'AGENT_TEMPLATE_CHANGED' : 'AGENT_TEMPLATE_BACKUP_FAILED'})
        return false
      }
      await show({action:'restored',backupDir:backup.backupDir})
      return true
    }
    await show({action:'readonly',reason})
    return false
  } finally { unlock() }
}
