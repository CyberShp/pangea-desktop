import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { win32 } from 'node:path'
import koffi from 'koffi'

export function windowsRuntimeEnvironment(installDir, home, execPath, systemRoot) {
  if (!/^[a-z]:[\\/]/i.test(systemRoot) || [installDir, home, execPath, systemRoot].some(p => /[;\0]/.test(p))) {
    throw new Error('ISOLATION_PATH')
  }
  const system = win32.join(systemRoot, 'System32')
  const python = win32.join(installDir, '..', 'runtime', 'python')
  const git = win32.join(installDir, '..', 'runtime', 'git', 'cmd')
  return {
    SystemRoot: systemRoot, WINDIR: systemRoot, ComSpec: win32.join(system, 'cmd.exe'),
    HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
    PATH: [win32.dirname(execPath), git, python, win32.join(python, 'Scripts'), system,
      systemRoot, win32.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD', PYTHONUTF8: '1', PYTHONNOUSERSITE: '1',
    // MinGit's etc/gitconfig includes installed Git configurations and GCM.
    // An empty global path also tells Companion's withGitLongPaths to include
    // no files. The ACP environment scrubber drops GIT_CONFIG_KEY_n, so pass
    // these constant git -c settings together without indexed variables.
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '',
    GIT_CONFIG_PARAMETERS: "'credential.helper=' 'credential.interactive=false' 'core.askpass=false'",
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: 'false',
    SSH_ASKPASS_REQUIRE: 'never', GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oIdentityAgent=none',
  }
}

// Only used by Windows x64 host-worker. No native handle is inherited by a child.
let bindings
function native() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('WINDOWS_X64_REQUIRED')
  if (bindings) return bindings
  const dll = koffi.load('kernel32.dll')
  const bind = (name, type, ...args) => dll.func('__stdcall', name, type, args)
  const handle = 'void *', dword = 'uint32'
  bindings = {
    createFile: bind('CreateFileW', handle, 'str16', dword, dword, handle, dword, dword, handle),
    fileInfo: bind('GetFileInformationByHandle', 'int', handle, handle),
    lock: bind('LockFileEx', 'int', handle, dword, dword, dword, dword, handle),
    unlock: bind('UnlockFileEx', 'int', handle, dword, dword, dword, handle),
    close: bind('CloseHandle', 'int', handle),
    createJob: bind('CreateJobObjectW', handle, handle, 'str16'),
    setJob: bind('SetInformationJobObject', 'int', handle, 'int', handle, dword),
    query: bind('QueryInformationJobObject', 'int', handle, 'int', handle, dword, handle),
    current: bind('GetCurrentProcess', handle),
    assign: bind('AssignProcessToJobObject', 'int', handle, handle),
  }
  return bindings
}

const valid = h => h != null && h !== 0n && h !== -1n && h !== 0xffffffffffffffffn

// Match Python msvcrt.locking(..., 1) at offset zero. A writer probe may
// neither create nor modify a run lock. Do not share deletion of the guard.
export function tryWindowsLock(file, guard, api = native()) {
  const h = api.createFile(win32.toNamespacedPath(file), guard ? 0xc0000000 : 0x80000000,
    3, null, guard ? 4 : 3, 0x00200000, null) // OPEN_ALWAYS / OPEN_EXISTING, OPEN_REPARSE_POINT
  if (!valid(h)) throw new Error('INSTANCE_LOCKED')
  let held = false
  const offset = Buffer.alloc(32) // OVERLAPPED, x64
  try {
    // BY_HANDLE_FILE_INFORMATION: refuse reparse points, directories, hard
    // links and path swaps. Keep the full NTFS file index, not a JS double.
    const info = Buffer.alloc(52)
    const stat = lstatSync(file, { bigint: true })
    if (!api.fileInfo(h, info) || (info.readUInt32LE(0) & 0x410) || info.readUInt32LE(40) !== 1
      || !stat.isFile() || stat.nlink !== 1n
      || stat.ino !== ((BigInt(info.readUInt32LE(44)) << 32n) | BigInt(info.readUInt32LE(48)))) {
      throw new Error('INSTANCE_LOCKED')
    }
    // LOCKFILE_FAIL_IMMEDIATELY and, for the instance, EXCLUSIVE_LOCK.
    if (!api.lock(h, guard ? 3 : 1, 0, 1, 0, offset)) return null
    held = true
    return () => {
      if (!held) return
      held = false
      try { api.unlock(h, 0, 1, 0, offset) } finally { api.close(h) }
    }
  } finally { if (!held) api.close(h) }
}

export const jobId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
const jobName = id => 'Global\\PangeaDshHost-' + id

// The ACP plugin creates a nested, private Job per worker. Its handles die
// with the host, so they cannot prove tree exit on a cold restart. Enclose
// host-worker itself BEFORE loading DSH or spawning tools. Leave this single
// handle open until process teardown, including an uncatchable termination.
export function containWindowsHost(api = native()) {
  const id = randomUUID()
  const job = api.createJob(null, jobName(id))
  if (!valid(job)) throw new Error('HOST_JOB_UNAVAILABLE')
  try {
    // Never rely on a thread's GetLastError surviving a round trip via JS.
    // New Jobs start with both counters zero (DWORD offsets 36 and 40).
    const accounting = Buffer.alloc(48)
    if (!api.query(job, 1, accounting, accounting.length, null)
      || accounting.readUInt32LE(36) || accounting.readUInt32LE(40)) throw new Error('HOST_JOB_UNAVAILABLE')
    const limits = Buffer.alloc(144) // JOBOBJECT_EXTENDED_LIMIT_INFORMATION x64
    limits.writeUInt32LE(0x2000, 16) // KILL_ON_JOB_CLOSE, no breakaway flags
    if (!api.setJob(job, 9, limits, limits.length) || !api.assign(job, api.current())) {
      throw new Error('HOST_JOB_UNAVAILABLE')
    }
    return id
  } catch (error) {
    api.close(job)
    throw error
  }
}

// CreateJobObject opens the original Job if still present, or a fresh
// empty one after destruction. An access failure can never stand for zero.
// No termination, assignment or modification of the previous Job is allowed.
export function windowsJobDrained(id, api = native()) {
  if (!jobId(id)) return false
  const job = api.createJob(null, jobName(id))
  if (!valid(job)) return false
  try {
    const accounting = Buffer.alloc(48)
    return !!api.query(job, 1, accounting, accounting.length, null) && accounting.readUInt32LE(40) === 0
  } finally { api.close(job) }
}
