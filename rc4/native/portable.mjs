// Only the designated Git, CodeHub and external Agent adapters receive full profiles.
// A normal reopen always selects the same workbench as the first launch.
import { basename, dirname, join, isAbsolute, resolve, relative } from 'node:path'
import { writeFileSync, appendFileSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { superviseHost } from './launcher.mjs'
import { DesktopCheckError, maintenanceDesktop, openDesktop, prepareDesktop } from './desktop.mjs'

function directory(path) {
  if (!path || !isAbsolute(path) || resolve(path) !== path || dirname(path) === path) throw Error('INVALID_PORTABLE_ROOT')
  if (!lstatSync(path,{throwIfNoEntry:false})) {
    // Never create data through an existing symlink or junction.
    if (relative(realpathSync.native(dirname(path)),dirname(path))) throw Error('INVALID_PORTABLE_ROOT')
    try { mkdirSync(path,{mode:0o700}) } catch(error) { if (error.code!=='EEXIST') throw error }
  }
  if (!lstatSync(path).isDirectory() || relative(realpathSync.native(path),path)) throw Error('INVALID_PORTABLE_ROOT')
  return path
}

const modes = new Set(['--open','--self-test','--check-dual-start','--verify'])

async function readDesktopProfiles(mode) {
  if (mode !== '--open' || process.env.PANGEA_GIT_PROFILE_STDIN !== '1') return
  delete process.env.PANGEA_GIT_PROFILE_STDIN
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  try {
    const {git, agent, codehub = {}} = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const valid = value => value && typeof value === 'object' && !Array.isArray(value)
      && Object.values(value).every(item => typeof item === 'string')
    if (valid(git) && valid(agent) && valid(codehub)) {
      return {projectGitProfile:git, agentProfile:agent, codeHubProfile:codehub}
    }
  } catch { /* Do not include JSON parser excerpts in the startup log. */ }
  throw Error('INVALID_DESKTOP_PROFILES')
}

export async function runPortable(base, mode, progress) {
  if (!modes.has(mode)) throw Error('UNKNOWN_MODE')
  if (mode === '--self-test') {
    const {verifyPackage} = await import('./checks/package.mjs')
    return verifyPackage(base,progress)
  }
  const token = process.env.PANGEA_BOOT_TOKEN
  const verify = mode==='--verify'
  if ((token || verify) && !/^[a-f0-9]{12}$/.test(token || '')) throw Error('INVALID_STARTUP_TOKEN')
  const initialTest = mode === '--check-dual-start'
  const instance = 'workbench'
  process.env.PANGEA_RC4_INSTANCE_ROOT = join(base,'instances')
  const home = join(process.env.PANGEA_RC4_INSTANCE_ROOT,instance)
  if (verify && existsSync(join(home,'.running'))) throw Error('INSTANCE_LOCKED')
  const lab = dirname(dirname(base))
  if (initialTest) {
    const config = JSON.parse(process.env.PANGEA_ACP_RUNTIME_CONFIG || '{}')
    if (basename(dirname(base)) !== 'local' || existsSync(join(home,'.seeded')) ||
        !existsSync(join(home,'work','.dual-probe','armed')) ||
        config.providers?.['pangea-opencode']?.command !== join(lab,'bin','opencode.cmd')) throw Error('INVALID_DUAL_FIXTURE')
  }
  let confirmed = false
  const profiles = await readDesktopProfiles(mode)
  const interactive = mode==='--open' && process.platform==='win32'
  // The launcher already sends the original Windows paths over its private
  // pipe. Never pass the whole adapter profile to Electron or change process.env.
  const {USERPROFILE, HOMEDRIVE, HOMEPATH} = profiles?.agentProfile ?? {}
  const shellFolders = interactive ? {USERPROFILE, HOMEDRIVE, HOMEPATH} : undefined
  const showMaintenance = payload => maintenanceDesktop(payload, shellFolders)
  if (interactive) {
    const {beforeStartup} = await import('./maintenance.mjs')
    if (await beforeStartup(base, profiles?.agentProfile, showMaintenance) === false) {
      progress({stage:'maintenance',reason:'IMPORT_INCOMPLETE'})
      return {closed:true,maintenance:true}
    }
  }
  const open = () => superviseHost({instance,acp:true,...profiles},async (host,attempt,desktop)=>{
    const {firstRun,recovery={resumed:[],skipped:[]}} = host.evidence
    progress({stage:'host',attempt,firstRun,hostPid:host.pid,recovery})
    if (initialTest && (attempt || !firstRun)) throw Error('INVALID_DUAL_RETRY')
    // Only seed the first request. A normal reopen cannot invoke the fixture.
    let initialChat
    if (initialTest) {
      const {createCase} = await import('./checks/case/start.mjs')
      const start = await createCase({host,home,root:lab})
      initialChat = {taskId:start.task_id,sessionId:start.chat_id,workspaceId:start.workspaceId}
    }
    await openDesktop(host,{instance,desktop,shellFolders,check:verify,initialChat,onRendered:meta=>{
      progress({stage:'window',...meta})
      if (token && !confirmed && meta.policyApplied && !meta.securityAlerts) {
        writeFileSync(join(base,'.ready-'+token),token,{flag:'wx',mode:0o600,flush:true})
        confirmed=true
      }
    }})
  },{prepareDesktop:mode==='--open' ? name => prepareDesktop(name,shellFolders) : undefined})
  try { await open() }
  catch (error) {
    if (!interactive || !/^(AGENT_TEMPLATE_[A-Z_]+|UNEXPECTED_DEFAULT_MODEL|MISSING_SERVICE_[a-zA-Z]+|PRODUCT_TOOLS_INCOMPLETE|ACP_SERVICE_INCOMPLETE)$/.test(error.message)) throw error
    // The failed host has exited and released the profile before this point.
    const {recoverStartup} = await import('./maintenance.mjs')
    progress({stage:'maintenance',reason:error.message})
    if (!await recoverStartup(error.message, showMaintenance)) return {closed:true, maintenance:true}
    await open()
  }
  return {closed:true}
}

if (import.meta.main) {
  const mode = process.argv[2] ?? '--open'
  if (process.argv.length>3 || !modes.has(mode)) {
    console.error('UNKNOWN_MODE')
    process.exit(2)
  }
  const base = directory(process.env.PANGEA_RC4_DATA)
  const log = join(base, 'status-'+Date.now()+'-'+randomUUID()+'.jsonl')
  const progress = data => appendFileSync(log,JSON.stringify({at:new Date().toISOString(),...data})+'\n',{mode:0o600})
  progress({stage:'start',mode,platform:process.platform,arch:process.arch,node:process.version})
  try {
    const result = await runPortable(base, mode, progress)
    progress({stage:'done',ok:true,...result})
  } catch(error) {
    const reason = /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message : 'OPERATION_FAILED'
    const detail = mode==='--self-test' && error instanceof DesktopCheckError ? error.diagnostic : {}
    progress({stage:'failed',ok:false,reason,...detail})
    process.exitCode = 1
  }
}
