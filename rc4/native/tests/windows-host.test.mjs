import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, win32 } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { claimGuard, claimProfile, instanceDir, installDir, isolatedEnvironment, runWriterIdle } from '../isolation.mjs'
import { containWindowsHost, jobId, tryWindowsLock, windowsJobDrained, windowsRuntimeEnvironment } from '../windows-host.mjs'

const windows = process.platform === 'win32'
const fresh = () => isolatedEnvironment('guard-' + randomUUID(), true)

test('instance override survives child isolation and cannot be a drive root or a relative path', () => {
  const before = process.env.PANGEA_RC4_INSTANCE_ROOT
  try {
    const env = fresh()
    const custom = join(env.HOME, 'new root', '隔离用户')
    process.env.PANGEA_RC4_INSTANCE_ROOT = custom
    const child = fresh()
    assert.equal(dirname(child.HOME), custom)
    assert.equal(child.PANGEA_RC4_INSTANCE_ROOT, custom)
    assert.equal(child.USERPROFILE, child.HOME)
    assert.equal(child.PANGEA_DATA_ROOT, join(child.HOME, 'work', 'pangea-data'))
    assert.equal(child.APPDATA, join(child.HOME, 'roaming'))
    assert.equal(child.LOCALAPPDATA, join(child.HOME, 'local'))
    if (windows) {
      assert.equal(child.PANGEA_PYTHON, join(installDir, '..', 'runtime', 'python', 'python.exe'))
      assert.equal(child.PANGEA_VERIFY_ROOT, join(installDir, 'node_modules', 'dsh-pangea-companion', 'vendor', 'pangea-verify'))
    }
    for (const forbidden of ['CON', 'nul', 'lpt3', 'com1', '../out']) assert.throws(() => instanceDir(forbidden), /INVALID_INSTANCE/)
    for (const path of ['relative', windows ? 'C:\\' : '/', ...(windows ? ['C:\\work;extra', 'C:folder'] : [])]) {
      process.env.PANGEA_RC4_INSTANCE_ROOT = path
      assert.throws(() => instanceDir('profile'), /ISOLATION_PATH/)
    }
  } finally {
    if (before == null) delete process.env.PANGEA_RC4_INSTANCE_ROOT
    else process.env.PANGEA_RC4_INSTANCE_ROOT = before
  }
})

test('Windows search path includes the packaged runtime and OS utilities, with no parent PATH or secrets', () => {
  const root = win32.resolve('C:/Windows'), home = win32.resolve('D:/实例/测 试')
  const env = windowsRuntimeEnvironment(win32.resolve('E:/包/rc4/native'), home, win32.resolve('E:/包/node/node.exe'), root)
  assert.equal(env.ComSpec, win32.join(root,'System32','cmd.exe'))
  assert.equal(env.SystemRoot, root)
  assert.equal(env.HOMEDRIVE + env.HOMEPATH, home)
  assert.equal(env.PYTHONNOUSERSITE, '1')
  assert.equal(env.PATHEXT, '.COM;.EXE;.BAT;.CMD')
  assert.deepEqual(env.PATH.split(';'), ['E:/包/node', 'E:/包/rc4/runtime/git/cmd', 'E:/包/rc4/runtime/python', 'E:/包/rc4/runtime/python/Scripts',
    'C:/Windows/System32', 'C:/Windows', 'C:/Windows/System32/WindowsPowerShell/v1.0'].map(v => win32.resolve(v)))
  assert.throws(() => windowsRuntimeEnvironment('E:/temp;extra',home,'E:/node.exe',root), /ISOLATION_PATH/)
  assert.throws(() => windowsRuntimeEnvironment('E:/temp',home,'E:/node.exe',undefined), /ISOLATION_PATH/)
})

test('Git ignores user and system configuration, local credential helpers and prompts even through ACP', () => {
  const env = fresh()
  if (!windows) {
    // Exercise the exact Windows Git settings using the local Git executable.
    const runtime = windowsRuntimeEnvironment('C:/rc4/native', 'D:/instance', 'C:/node.exe', 'C:/Windows')
    for (const [key, value] of Object.entries(runtime)) if (/^(GIT_|GCM_|SSH_)/.test(key)) env[key] = value
  }
  assert.equal(env.GIT_TERMINAL_PROMPT,'0')
  assert.equal(env.GIT_LFS_SKIP_SMUDGE,'1')
  assert.equal(env.GCM_INTERACTIVE,'never')
  assert.equal(env.GIT_CONFIG_NOSYSTEM,'1')
  assert.equal(env.SSH_ASKPASS_REQUIRE,'never')
  assert.match(env.GIT_SSH_COMMAND, /BatchMode=yes/)
  const cwd = env.PANGEA_WORKSPACE_ROOT
  const options = { cwd, env, windowsHide:true, timeout:15000, encoding:'utf8' }
  const git = (...args) => {
    const result = spawnSync('git', args, options)
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return result.stdout.trim()
  }
  if (windows) {
    const exe = join(installDir, '..', 'runtime', 'git', 'cmd', 'git.exe')
    assert.equal(existsSync(exe), true)
    assert.equal(git('--version'), spawnSync(exe,['--version'],options).stdout.trim())
  }
  writeFileSync(join(env.HOME,'.gitconfig'), '[test]\n inherited = yes\n', {flag:'wx'})
  git('init','--quiet')
  const config = git('config','--show-scope','--list')
  assert.doesNotMatch(config,/^(system|global)\s|test\.inherited/m)
  assert.equal(git('config','--get','credential.interactive'), 'false')
  assert.equal(git('config','--get','credential.helper'), '')
  git('config','--local','credential.helper','!echo called > invoked')
  const attempt = spawnSync('git',['credential','fill'],{
    ...options, input:'protocol=https\nhost=offline-fixture.invalid\n\n',
  })
  assert.equal(attempt.status,128)
  assert.equal(attempt.stdout,'')
  assert.equal(existsSync(join(cwd,'invoked')), false)
  // Resolve the same public process export used by the Windows crash test
  // from native/, then verify the child scrubber preserves usable Git config.
  const source = [
    "import { createAcpProcessBackend, createWindowsRecoveryFence } from 'dsh-pangea-acp/process'",
    "if (typeof createWindowsRecoveryFence !== 'function') throw Error('missing ACP fence')",
    "await import('./isolation.mjs')",
    "await import('./windows-host.mjs')",
    "const backend = createAcpProcessBackend()",
    "try {",
    "  const child = backend.spawn({argv:['git','config','--get','credential.interactive'],",
    "    cwd:process.env.PANGEA_WORKSPACE_ROOT, stdio:{stdin:'ignore', stdout:{maxBytes:128}}})",
    "  if ((await child.done).exitCode !== 0 || child.collected.stdout.readFrom(0).text.trim() !== 'false')",
    "    throw Error('Git setting unavailable to ACP')",
    "} finally { await backend.dispose() }",
  ].join('\n')
  const probe = spawnSync(process.execPath,['--input-type=module','-e',source],{...options,cwd:installDir})
  assert.equal(probe.status,0,probe.error?.message ?? probe.stderr)
})

test('the instance guard and application host exclude one another without touching the PID marker', () => {
  const { HOME:home } = fresh()
  const unlock = claimGuard(home)
  try {
    assert.throws(() => claimProfile(home), /INSTANCE_LOCKED/)
    assert.equal(existsSync(join(home,'.running')), false)
  } finally { unlock() }
  const stop = claimProfile(home)
  try {
    unlock()
    assert.throws(() => claimGuard(home), /INSTANCE_LOCKED/)
  } finally { stop() }
})

test('simulated Win32 guard and writer use one byte, distinct lock modes and full file identity', () => {
  const file = join(fresh().HOME, '.progress.lock')
  writeFileSync(file, '0', {flag:'wx'})
  const stat = lstatSync(file, {bigint:true})
  const opened = [], locks = [], closed = [], unlocks = []
  let inode = stat.ino, flags = 0, links = 1, acquired = 1
  const api = {
    createFile(...args) { opened.push(args); return 5n },
    fileInfo(handle, info) {
      assert.equal(handle, 5n)
      info.writeUInt32LE(flags)
      info.writeUInt32LE(links, 40)
      info.writeUInt32LE(Number(inode >> 32n), 44)
      info.writeUInt32LE(Number(inode & 0xffffffffn), 48)
      return 1
    },
    lock(...args) { locks.push(args); return acquired },
    unlock(...args) { unlocks.push(args); return 1 },
    close(handle) { closed.push(handle) },
  }
  const release = tryWindowsLock(file, true, api)
  assert.equal(closed.length, 0)
  release()
  release()
  assert.deepEqual(locks, [[5n, 3, 0, 1, 0, Buffer.alloc(32)]])
  assert.deepEqual(unlocks, [[5n, 0, 1, 0, Buffer.alloc(32)]])
  assert.deepEqual(opened[0].slice(1), [0xc0000000, 3, null, 4, 0x00200000, null])
  acquired = 0
  assert.equal(tryWindowsLock(file, false, api), null)
  assert.deepEqual(opened[1].slice(1), [0x80000000, 3, null, 3, 0x00200000, null])
  assert.deepEqual(locks[1], [5n, 1, 0, 1, 0, Buffer.alloc(32)])
  assert.equal(unlocks.length, 1)
  flags = 0x400
  assert.throws(() => tryWindowsLock(file, false, api), /INSTANCE_LOCKED/)
  flags = 0
  links = 2
  assert.throws(() => tryWindowsLock(file, false, api), /INSTANCE_LOCKED/)
  links = 1
  inode ^= 1n
  assert.throws(() => tryWindowsLock(file, false, api), /INSTANCE_LOCKED/)
  assert.equal(locks.length, 2)
  assert.deepEqual(closed, Array(5).fill(5n))
  assert.equal(readFileSync(file, 'utf8'), '0')
})

test('simulated outer Job requests kill on close with no breakaway and rejects unknown or occupied Jobs', () => {
  const names = [], closed = []
  let active = 0, total = 0, query = 1, assignment = 1, handle = 7n
  const api = {
    createJob(attributes, name) { assert.equal(attributes,null); names.push(name); return handle },
    current() { return 42n },
    query(job, type, info, size) {
      assert.equal(job, handle)
      assert.equal(type, 1)
      assert.equal(size, 48)
      info.writeUInt32LE(total, 36)
      info.writeUInt32LE(active, 40)
      return query
    },
    setJob(job, type, limits, size) {
      assert.equal(job, handle)
      assert.equal(type, 9)
      assert.equal(size, 144)
      assert.equal(limits.readUInt32LE(16), 0x2000)
      return 1
    },
    assign(job, root) { assert.equal(job, handle); assert.equal(root,42n); return assignment },
    close(job) { closed.push(job) },
  }
  const id = containWindowsHost(api)
  assert.equal(jobId(id), true)
  assert.equal(closed.length, 0)
  assert.equal(windowsJobDrained(undefined, api), false)
  assert.equal(windowsJobDrained('../untrusted', api), false)
  assert.equal(names.length, 1)
  handle = 8n
  total = 4
  active = 2
  assert.equal(windowsJobDrained(id, api), false)
  assert.equal(names[1], names[0])
  active = 0
  assert.equal(windowsJobDrained(id, api), true)
  assert.throws(() => containWindowsHost(api), /HOST_JOB_UNAVAILABLE/)
  total = 0
  assignment = 0
  assert.throws(() => containWindowsHost(api), /HOST_JOB_UNAVAILABLE/)
  query = 0
  assert.equal(windowsJobDrained(id, api), false)
  handle = null
  assert.equal(windowsJobDrained(id, api), false)
  assert.deepEqual(closed, Array(5).fill(8n))
})

test('a second crashed bootstrap preserves the first PID and native Job until readiness', () => {
  const env=fresh()
  const script=`
    import {claimProfile} from './isolation.mjs'
    import {containWindowsHost} from './windows-host.mjs'
    const job=process.platform==='win32'?containWindowsHost():undefined
    const lease=claimProfile(process.env.HOME,job,{recover:true})
    if (process.argv[1]==='ready') lease.finishRecovery()
    process.exit(31)
  `
  const crash = stage=>{
    const child=spawnSync(process.execPath,['--input-type=module','-e',script,stage],{cwd:installDir,env,windowsHide:true,timeout:10000})
    assert.equal(child.status,31)
    const [pid,job]=readFileSync(join(env.HOME,'.running'),'utf8').split(' ')
    assert.equal(Number(pid),child.pid)
    if (windows) assert.equal(jobId(job),true)
    return {pid:child.pid,job}
  }
  const old=crash('ready')
  const bootstrap=crash('starting')
  const lease=claimProfile(env.HOME,undefined,{recover:true})
  try {
    assert.equal(lease.previousPid,bootstrap.pid)
    assert.equal(lease.previousJob,bootstrap.job)
    assert.deepEqual(lease.predecessors,[old])
    lease.rollback=true
  } finally { lease() }
  const ready=crash('ready')
  const next=claimProfile(env.HOME,undefined,{recover:true})
  try {
    assert.equal(next.previousPid,ready.pid)
    assert.equal(next.previousJob,ready.job)
    assert.deepEqual(next.predecessors,[])
  } finally {next()}
})

// The test child runs from the same native directory as host-worker. The
// parent never joins its Job, and only kills the exact child it created.
const writerHost = `
  import { spawn } from 'node:child_process'
  import { once } from 'node:events'
  import { createWindowsRecoveryFence } from 'dsh-pangea-acp/process'
  import { containWindowsHost } from './windows-host.mjs'
  import { claimProfile } from './isolation.mjs'
  const job = containWindowsHost()
  claimProfile(process.env.HOME, job)
  const python = spawn(process.env.PANGEA_PYTHON, ['-c', [
    'import msvcrt,sys,time',
    'sys.stdin.readline()',
    'stream = open(".progress.lock", "a+b")',
    'stream.write(b"0")',
    'stream.flush()',
    'stream.seek(0)',
    'msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK, 1)',
    'print("locked", flush=True)',
    'time.sleep(30)',
  ].join('\\n')], {cwd:process.env.HOME, windowsHide:true, stdio:['pipe','pipe','inherit']})
  const fence = createWindowsRecoveryFence(python.pid)
  if (!fence.supported) {
    python.kill()
    throw new Error(fence.reason)
  }
  const ready = once(python.stdout,'data')
  python.stdin.end('start\\n')
  const [data] = await ready
  if (data.toString().trim() !== 'locked') throw new Error('Python lock missing')
  process.send({job, pid:python.pid})
`

test('Windows x64 native nested ACP Job, Python msvcrt writer, host death and stale lease recovery',
  {skip: !windows, timeout:45000}, async () => {
    const env = fresh()
    const host = spawn(process.execPath, ['--input-type=module','-e',writerHost], {
      cwd:installDir, env, windowsHide:true, stdio:['ignore','ignore','inherit','ipc'],
    })
    const exit = once(host, 'exit')
    try {
      const [info] = await Promise.race([
        once(host,'message',{ signal:AbortSignal.timeout(20000) }),
        exit.then(([code]) => { throw new Error('Windows test host exited before locking: ' + code) }),
      ])
      assert.ok(info.pid > 1 && info.pid !== process.pid && info.pid !== host.pid)
      assert.equal(windowsJobDrained(info.job), false)
      assert.throws(() => claimProfile(env.HOME), /INSTANCE_LOCKED/)
      assert.equal(runWriterIdle(env.HOME), false)
      assert.equal(host.kill('SIGKILL'), true)
      await exit
      const end = Date.now() + 8000
      while (Date.now() < end && (!windowsJobDrained(info.job) || !runWriterIdle(env.HOME))) await delay(50)
      assert.equal(windowsJobDrained(info.job), true)
      assert.throws(() => process.kill(info.pid, 0), {code:'ESRCH'})
      assert.equal(runWriterIdle(env.HOME), true)
      assert.equal(readFileSync(join(env.HOME,'.progress.lock'),'utf8'), '0')
      const first = claimProfile(env.HOME)
      try {
        first.rollback = true
        assert.equal(first.previousPid,host.pid)
        assert.equal(first.previousJob,info.job)
      } finally { first() }
      const second = claimProfile(env.HOME)
      try { assert.equal(second.previousJob,info.job) } finally { second() }
      assert.equal(existsSync(join(env.HOME,'.running')), false)
    } finally {
      if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL')
      await exit
    }
  })
