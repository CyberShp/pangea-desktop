import { constants as fs, openSync, closeSync, fstatSync, renameSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import koffi from 'koffi'
import { identityEnvironment, readDesktopIdentity } from './desktop-identity.mjs'
import knowledgeSettings from './knowledge-env.cjs'

import { mkdirSync, realpathSync, lstatSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { join, dirname, resolve, isAbsolute } from 'node:path'
import { jobId, tryWindowsLock, windowsRuntimeEnvironment } from './windows-host.mjs'

const windows = process.platform === 'win32'
export const installDir = realpathSync(import.meta.dirname)
const desktopIdentity = readDesktopIdentity(installDir)
export function instanceDir(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,60}$/i.test(name)
    || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)) throw new Error('INVALID_INSTANCE')
  const root = process.env.PANGEA_RC4_INSTANCE_ROOT ?? join(installDir, '.instances')
  if (!isAbsolute(root) || dirname(resolve(root)) === resolve(root) ||
    (windows && (!/^[a-z]:[\\/]/i.test(root) || /[:;]/.test(root.slice(2))))) throw new Error('ISOLATION_PATH')
  return join(resolve(root), name)
}

// Validate existing parents before creating a missing directory. Recursive
// mkdir alone would follow a redirect and create files outside the instance.
function ensureDirectory(path) {
  if (!lstatSync(path, {throwIfNoEntry:false})) {
    if (dirname(path) === path) throw new Error('ISOLATION_PATH')
    ensureDirectory(dirname(path))
    try { mkdirSync(path, {mode:0o700}) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const actual = realpathSync.native(path)
  if (!lstatSync(path).isDirectory() || (windows ? actual.toLowerCase() !== path.toLowerCase() : actual !== path)) {
    throw new Error('ISOLATION_PATH')
  }
}

export function isolatedEnvironment(name, acp = false) {
  const home = instanceDir(name)
  const dsh = join(home, 'dsh')
  const tmp = join(home, 'tmp')
  for (const path of [dirname(home), home, tmp, dsh, join(home,'work'), join(dsh, 'profiles'), join(dsh,'profiles','web')]) {
    ensureDirectory(path)
  }
  const env = {
    HOME: home, USERPROFILE: home, DSH_HOME: dsh, DSH_TELEMETRY_DISABLED: '1',
    GIT_LFS_SKIP_SMUDGE: '1', GIT_TERMINAL_PROMPT:'0', TMP: tmp, TEMP: tmp, TMPDIR: tmp, LANG: 'en_US.UTF-8',
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'), APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
    PANGEA_RC4_INSTANCE_ROOT: dirname(home),
    ...(windows ? windowsRuntimeEnvironment(installDir, home, process.execPath, process.env.SystemRoot)
      : { PATH: [dirname(process.execPath), '/usr/bin','/bin'].join(':') }),
  }
  if (acp) {
    const work = join(home, 'work')
    const knowledge = join(home, 'knowledge')
    ensureDirectory(knowledge)
    ensureDirectory(join(knowledge, 'tickets'))
    const settings = knowledgeSettings(process.env)
    const localSkills = join(home, 'local-skills')
    // Only create our own default. Never write to a deployment's existing mount.
    if (!isAbsolute(settings.PANGEA_LOCAL_SKILLS_ROOT || '') || settings.PANGEA_LOCAL_SKILLS_ROOT === localSkills) {
      settings.PANGEA_LOCAL_SKILLS_ROOT = localSkills
      try { ensureDirectory(localSkills) } catch { delete settings.PANGEA_LOCAL_SKILLS_ROOT }
    }
    Object.assign(env, settings, identityEnvironment(desktopIdentity), {
      PANGEA_KNOWLEDGE_HOME: knowledge,
      PANGEA_PYTHON: windows ? join(installDir, '..', 'runtime', 'python', 'python.exe')
        : join(installDir, '..', 'runtime', 'env', 'bin', 'python'),
      PANGEA_WORKSPACE_ROOT: work, PANGEA_RUNTIME_ROOT: work,
      PANGEA_DATA_ROOT: join(work, 'pangea-data'),
      PANGEA_VERIFY_ROOT: join(installDir,'node_modules','dsh-pangea-companion','vendor','pangea-verify'),
      PYTHONPATH: join(work, 'src'), PYTHONDONTWRITEBYTECODE: '1',
      ...(process.env.PANGEA_ACP_RUNTIME_CONFIG?.trim()
        ? {PANGEA_ACP_RUNTIME_CONFIG:process.env.PANGEA_ACP_RUNTIME_CONFIG} : {}),
    })
  }
  return env
}

export function enterIsolation(name, acp) {
  const env = isolatedEnvironment(name, acp)
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key]
  Object.assign(process.env, env)
  process.chdir(join(env.HOME, 'work'))
  process.umask(0o077)
  return env
}

// The guard inode is permanent. The kernel releases its advisory lock even
// after SIGKILL. The small PID marker is evidence, never itself the mutex.
const flock = ['darwin','linux'].includes(process.platform)
  ? koffi.load(null).func('int flock(int fd, int operation)') : null
const locked = () => { throw new Error('INSTANCE_LOCKED') }
function regular(stat) {
  return stat.isFile() && stat.nlink === 1n && (windows || stat.uid === BigInt(process.getuid()))
}
const fileStat = path => lstatSync(path,{bigint:true,throwIfNoEntry:false})
function readLocal(path, limit) {
  const initial = fileStat(path)
  if (!initial) return null
  if (!regular(initial) || initial.size > limit) locked()
  const fd = openSync(path, windows ? fs.O_RDONLY : fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK)
  try {
    const stat = fstatSync(fd, {bigint:true})
    if (!regular(stat) || initial.ino !== stat.ino || initial.dev !== stat.dev) locked()
    const value = readFileSync(fd,'utf8')
    return {value, ino:stat.ino, dev:stat.dev, modified:stat.mtimeNs}
  } finally { closeSync(fd) }
}
function parseHost(value) {
  const [number, job, ...extra] = value.split(' ')
  if (!/^[1-9][0-9]{0,9}$/.test(number) || Number(number)>2147483647 || extra.length
    || (job !== undefined && (!windows || !jobId(job)))) locked()
  return {pid:Number(number), job, value}
}
function marker(path) {
  const file = readLocal(path, windows ? 47n : 10n)
  return file && {...file, ...parseHost(file.value)}
}
// During bootstrap only, the task store can still reference several hosts:
// a second crash may interrupt recovery between two independent task starts.
// Bind the handoff to this exact marker. Never search historical archives.
const maxHosts = 32
function handoff(home, file) {
  const key = createHash('sha256').update([file.value,file.dev,file.ino,file.modified].join(':')).digest('hex')
  return join(home, '.running.resume-' + key.slice(0,32))
}
function pending(home, file) {
  if (!file) return []
  const saved = readLocal(handoff(home, file), BigInt(48 * maxHosts))
  if (!saved) return []
  const chain = saved.value.split('\n').map(parseHost)
  if (chain.length > maxHosts) locked()
  return chain
}
function publish(home, file, hosts) {
  if (hosts.length) writeFileSync(handoff(home, file), hosts.map(x=>x.value).join('\n'),
    {flag:'wx', mode:0o600, flush:true})
}
function retire(home, file) {
  try { unlinkSync(handoff(home,file)) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
function same(a,b) {
  return !!a && !!b && a.value===b.value && a.ino===b.ino && a.dev===b.dev
}
export function claimGuard(home) {
  const guard = join(home,'.running.guard')
  const before = fileStat(guard)
  if (before && !regular(before)) locked()
  if (windows) return tryWindowsLock(guard, true) ?? locked()
  if (!flock) locked()
  const fd = openSync(guard, fs.O_RDWR | fs.O_CREAT | fs.O_NOFOLLOW | fs.O_NONBLOCK, 0o600)
  try {
    const stat = fstatSync(fd, {bigint:true})
    if (!regular(stat) || flock(fd, 2 | 4) !== 0) locked()
    const current = fileStat(guard)
    if (stat.ino!==current?.ino || stat.dev!==current.dev) locked()
    let released = false
    return () => {
      if (released) return
      released = true
      closeSync(fd)
    }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}
export function claimProfile(home, hostJob, {recover=false}={}) {
  if (hostJob !== undefined && (!windows || !jobId(hostJob))) locked()
  const path = join(home,'.running')
  const unlock = claimGuard(home)
  try {
    const old = marker(path)
    const predecessors = recover ? pending(home, old) : []
    const id = randomUUID()
    const archive = join(home,'.running.crash-'+id)
    if (old) {
      try { process.kill(old.pid,0); locked() }
      catch (error) { if (error.code!=='ESRCH') locked() }
      writeFileSync(archive,old.value,{flag:'wx',mode:0o600,flush:true})
    }
    const tmp=join(home,'.running.new-'+id)
    writeFileSync(tmp,hostJob ? process.pid+' '+hostJob : String(process.pid),{flag:'wx',mode:0o600,flush:true})
    const mine=marker(tmp)
    if (old ? !same(marker(path),old) : marker(path) !== null) locked()
    const hosts = recover && old ? [old,...predecessors].slice(0,maxHosts) : []
    // Write before switching the marker. A kill on either side of the rename
    // leaves a matched marker and handoff. A caught boot failure rolls back both.
    publish(home, mine, hosts)
    renameSync(tmp,path)
    // A superseded marker cannot be followed, even if a scanner temporarily
    // prevents removal of its now unreachable handoff.
    if (predecessors.length) {
      try { retire(home,old) } catch { /* no further reads of this file */ }
    }
    let released = false
    let pendingBoot = hosts.length > 0
    function finishRecovery() {
      if (!pendingBoot) return
      retire(home,mine)
      pendingBoot = false
    }
    // Non-zero exit, including an uncaught exception, must leave the
    // original PID for recovery just as a fatal signal would.
    function onExit(code) { if (code === 0) release() }
    function release() {
      if (released) return
      released = true
      process.off('exit',onExit)
      try {
        if (same(marker(path),mine)) {
          if (release.rollback && old) {
            writeFileSync(tmp,old.value,{flag:'wx',mode:0o600,flush:true})
            publish(home,marker(tmp),predecessors)
            renameSync(tmp,path)
          } else unlinkSync(path)
        }
        finishRecovery()
      } finally { unlock() }
    }
    release.previousPid = old?.pid
    release.previousJob = old?.job
    release.predecessors = predecessors.slice(0,maxHosts-1).map(({pid,job})=>({pid,job}))
    release.finishRecovery = finishRecovery
    process.once('exit',onExit)
    return release
  } catch (error) {
    unlock()
    throw error
  }
}

// OpenCode may start a tool in another process group. An outstanding Python
// transaction owns this same lock even if the ACP parent has exited.
// Probe without rewriting it. Graph itself serializes the resume transaction.
export function runWriterIdle(dir) {
  const file = join(dir,'.progress.lock')
  const stat = fileStat(file)
  if (!stat || !regular(stat)) locked()
  if (windows) {
    const unlock = tryWindowsLock(file, false)
    if (!unlock) return false
    unlock()
    return true
  }
  if (!flock) locked()
  const fd = openSync(file,fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK)
  try {
    const opened=fstatSync(fd, {bigint:true})
    if (!regular(opened) || stat.ino!==opened.ino || stat.dev!==opened.dev) locked()
    return flock(fd, 1 | 4) === 0 // LOCK_SH | LOCK_NB
  } finally { closeSync(fd) }
}
