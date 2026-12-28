import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync, lstatSync, linkSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { claimProfile, isolatedEnvironment } from '../isolation.mjs'
import { superviseHost } from '../launcher.mjs'

const read = path => readFileSync(path, 'utf8')
const write = (path, value) => writeFileSync(path, String(value), { flag: 'wx', mode: 0o600 })
function fresh() {
  const instance = 'test-recovery-' + randomUUID()
  const env = isolatedEnvironment(instance, false)
  const home = env.HOME
  const marker = join(home, '.running')
  const guard = join(home, '.running.guard')
  const previous = () => readdirSync(home).filter(x => x.startsWith('.running.crash-')).map(x => read(join(home, x)))
  return { instance, home, env, marker, guard, previous }
}

// Obtain a genuinely dead PID without sampling any unrelated process.
function stale({ home, env, marker }) {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { cwd: home, env, timeout: 5000 })
  assert.equal(child.status, 0)
  assert.ok(child.pid > 1)
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
  write(marker, child.pid)
  return child.pid
}

test('a live kernel guard excludes claimants even if the PID marker is missing', () => {
  const { home, marker, guard } = fresh()
  const release = claimProfile(home)
  const inode = lstatSync(guard).ino
  try {
    assert.equal(release.previousPid, undefined)
    assert.equal(read(marker), String(process.pid))
    assert.throws(() => claimProfile(home), /INSTANCE_LOCKED/)
    unlinkSync(marker)
    assert.throws(() => claimProfile(home), /INSTANCE_LOCKED/)
  } finally { release() }
  const next = claimProfile(home)
  try {
    release() // old cleanup must remain idempotent
    assert.equal(read(marker), String(process.pid))
    assert.equal(lstatSync(guard).ino, inode)
  } finally { next() }
  assert.equal(existsSync(marker), false)
})

test('live legacy PID, unknown, malformed and oversized markers fail closed and stay intact', () => {
  for (const value of [String(process.pid), '', '0', '-1', '001', '3\n', 'unknown', '2147483648', '1'.repeat(32)]) {
    const { home, marker, previous } = fresh()
    write(marker, value)
    const inode = lstatSync(marker).ino
    assert.throws(() => claimProfile(home), /INSTANCE_LOCKED/)
    assert.equal(lstatSync(marker).ino, inode)
    assert.equal(read(marker), value)
    assert.deepEqual(previous(), [])
  }
})

test('neither the guard nor the marker can be redirected through a symlink or hard link', () => {
  for (const key of ['guard', 'marker']) {
    for (const link of [symlinkSync, linkSync]) {
      const profile = fresh()
      const source = join(profile.home, 'untouched')
      write(source, '123')
      link(source, profile[key])
      assert.throws(() => claimProfile(profile.home), /INSTANCE_LOCKED/)
      assert.equal(read(source), '123')
      assert.equal(lstatSync(profile[key]).isSymbolicLink(), link === symlinkSync)
      assert.equal(lstatSync(source).nlink, link === linkSync ? 2 : 1)
      assert.deepEqual(profile.previous(), [])
    }
  }
})

test('rollback restores only the abandoned marker and permits another real claim', () => {
  const profile = fresh()
  const dead = stale(profile)
  const release = claimProfile(profile.home)
  try {
    assert.equal(release.previousPid, dead)
    assert.equal(read(profile.marker), String(process.pid))
    assert.deepEqual(profile.previous(), [String(dead)])
  } finally {
    release.rollback = true
    release()
  }
  assert.equal(read(profile.marker), String(dead))
  const next = claimProfile(profile.home)
  try { assert.equal(next.previousPid, dead) } finally { next() }
  assert.equal(existsSync(profile.marker), false)
})

test('normal release and rollback preserve a new inode even with identical PID text', () => {
  for (const rollback of [false, true]) {
    const profile = fresh()
    const { home, marker } = profile
    stale(profile)
    const release = claimProfile(home)
    const replacement = join(home, 'replacement')
    write(replacement, process.pid)
    const inode = lstatSync(replacement).ino
    assert.notEqual(inode, lstatSync(marker).ino)
    renameSync(replacement, marker)
    release.rollback = rollback
    release()
    assert.equal(lstatSync(marker).ino, inode)
    assert.equal(read(marker), String(process.pid))
  }
})

const contender = `
  import { claimProfile } from ${JSON.stringify(new URL('../isolation.mjs', import.meta.url).href)}
  process.once('message', () => {
    try {
      const release = claimProfile(process.cwd())
      process.once('message', () => { release(); process.disconnect() })
      process.send({ kind: 'held', previousPid: release.previousPid })
    } catch (error) {
      process.send({ kind: error.message }, () => process.disconnect())
    }
  })
  process.send({ kind: 'ready' })
`
test('four competing processes reclaim one stale marker exactly once', async () => {
  const profile = fresh()
  const dead = stale(profile)
  const contenders = Array.from({ length: 4 }, () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', contender], {
      cwd: profile.home, env: profile.env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const exit = once(child, 'exit')
    const receive = () => once(child, 'message', { signal: AbortSignal.timeout(15000) }).then(([message]) => message)
    return { child, exit, receive, ready: receive() }
  })
  try {
    const ready = await Promise.all(contenders.map(c => c.ready))
    assert.ok(ready.every(m => m.kind === 'ready'))
    const waiting = contenders.map(c => c.receive())
    for (const { child } of contenders) child.send('claim')
    const results = await Promise.all(waiting)
    assert.equal(results.filter(m => m.kind === 'INSTANCE_LOCKED').length, 3)
    const winner = results.findIndex(m => m.kind === 'held')
    assert.notEqual(winner, -1)
    assert.equal(results[winner].previousPid, dead)
    assert.equal(read(profile.marker), String(contenders[winner].child.pid))
    assert.deepEqual(profile.previous(), [String(dead)])
    contenders[winner].child.send('release')
    for (const result of await Promise.all(contenders.map(c => c.exit))) assert.deepEqual(result, [0, null])
    assert.equal(existsSync(profile.marker), false)
  } finally {
    for (const { child } of contenders) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    }
    await Promise.all(contenders.map(c => c.exit))
  }
})

async function crashOwnHost(host, profile) {
  assert.ok(host.pid > 1 && host.pid !== process.pid)
  assert.equal(host.exited, undefined)
  assert.equal(read(profile.marker), String(host.pid))
  assert.equal(host.evidence.pageStatus, 200)
  assert.equal(host.evidence.modelConfigured, false)
  assert.equal(host.evidence.acpProviders, undefined)
  process.kill(host.pid, 'SIGKILL')
  assert.deepEqual(await host.exit, { code: null, signal: 'SIGKILL' })
  assert.equal(read(profile.marker), String(host.pid))
}

test('real base DSH restarts after SIGKILL, keeps its profile, and exits cleanly', async () => {
  const profile = fresh()
  const seen = []
  const events = []
  const prepareDesktop = instance => {
    assert.equal(instance, profile.instance)
    assert.ok(existsSync(profile.marker))
    events.push('prepare')
    return {dispose:async()=>events.push('dispose')}
  }
  const result = await superviseHost({ instance: profile.instance, acp: false }, async (host, attempt, desktop) => {
    assert.ok(desktop)
    events.push('serve')
    assert.equal(attempt, seen.length)
    seen.push(host.pid)
    if (attempt === 0) {
      assert.equal(host.evidence.firstRun, true)
      await crashOwnHost(host, profile)
      return
    }
    assert.notEqual(host.pid, seen[0])
    assert.equal(host.evidence.firstRun, false)
    assert.equal(host.evidence.pageStatus, 200)
    assert.deepEqual(profile.previous(), [String(seen[0])])
    assert.equal(read(profile.marker), String(host.pid))
    return 'reconnected'
  }, {prepareDesktop})
  assert.deepEqual(events, ['prepare','serve','dispose','prepare','serve','dispose'])
  assert.equal(result, 'reconnected')
  assert.equal(seen.length, 2)
  assert.equal(existsSync(profile.marker), false)
})

test('a second SIGKILL reaches the restart limit and preserves the second marker', async () => {
  const profile = fresh()
  const seen = []
  await assert.rejects(superviseHost({ instance: profile.instance, acp: false }, async (host, attempt) => {
    assert.equal(attempt, seen.length)
    seen.push(host.pid)
    assert.ok(seen.length <= 2)
    await crashOwnHost(host, profile)
  }), /HOST_RESTART_LIMIT/)
  assert.equal(seen.length, 2)
  assert.deepEqual(profile.previous(), [String(seen[0])])
  assert.equal(read(profile.marker), String(seen[1]))
})

test('ordinary serve completion stops its base host exactly once and never relaunches it', async () => {
  const profile = fresh()
  const attempts = []
  let exit
  const result = await superviseHost({ instance: profile.instance, acp: false }, async (host, attempt) => {
    attempts.push(attempt)
    exit = host.exit
    return 'done'
  })
  assert.equal(result, 'done')
  assert.deepEqual(attempts, [0])
  assert.deepEqual(await exit, { code: 0, signal: null })
  assert.equal(existsSync(profile.marker), false)
  assert.deepEqual(profile.previous(), [])
})

test('failed bootstrap rolls back the stale PID without retrying or entering serve', async () => {
  const profile = fresh()
  const dead = stale(profile)
  const dir = join(profile.env.DSH_HOME, 'profiles', 'web')
  write(join(dir, 'package.json'), JSON.stringify({
    name: 'isolated-recovery-test', private: true, dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }))
  write(join(dir, 'cordis.patch.yml'), '[]')
  const events = []
  const prepareDesktop = () => {
    events.push('prepare')
    return {dispose:async()=>events.push('dispose')}
  }
  await assert.rejects(superviseHost({ instance: profile.instance, acp: false },
    () => assert.fail('unexpected readiness'), {prepareDesktop}), /MISSING_BUNDLE/)
  assert.deepEqual(events,['prepare','dispose'])
  assert.equal(read(profile.marker), String(dead))
  assert.deepEqual(profile.previous(), [String(dead)])
})

test('a rejected second launch cannot start another Electron on the same profile', async () => {
  const profile = fresh()
  const release = claimProfile(profile.home)
  try {
    await assert.rejects(superviseHost({instance:profile.instance,acp:true},
      () => assert.fail('unexpected readiness'),
      {prepareDesktop:()=>assert.fail('unexpected second desktop')}), /INSTANCE_LOCKED/)
  } finally { release() }
})

test('uncaught nonzero exit preserves the dead owner for the next start', () => {
  const profile=fresh()
  const script="import {claimProfile} from "+JSON.stringify(new URL('../isolation.mjs',import.meta.url).href)+";claimProfile(process.cwd());throw Error('test-crash')"
  const child=spawnSync(process.execPath,['--input-type=module','-e',script],{cwd:profile.home,env:profile.env})
  assert.equal(child.status,1)
  assert.equal(read(profile.marker),String(child.pid))
  const release=claimProfile(profile.home)
  try { assert.equal(release.previousPid,child.pid) } finally { release() }
})

// Every PID in these tests belongs to a throwaway child of this test.
const interruptedBoot = `
  import { claimProfile } from ${JSON.stringify(new URL('../isolation.mjs', import.meta.url).href)}
  const release = claimProfile(process.cwd(), undefined, {recover:true})
  if (process.argv[1] === 'ready') release.finishRecovery()
  process.kill(process.pid, 'SIGKILL')
`
function interrupt(profile, ready=false) {
  const child = spawnSync(process.execPath, ['--input-type=module','-e',interruptedBoot,ready?'ready':'starting'],
    {cwd:profile.home,env:profile.env,timeout:5000})
  assert.equal(child.signal, 'SIGKILL')
  assert.equal(read(profile.marker), String(child.pid))
  return child.pid
}
const pending = profile=>readdirSync(profile.home).filter(n=>n.startsWith('.running.resume-'))

test('interrupted recovery keeps the earlier hosts until startup finishes, even through a boot rollback', () => {
  const profile=fresh()
  const first=stale(profile)
  const second=interrupt(profile)
  const third=interrupt(profile)
  assert.equal(pending(profile).length,1)
  for (const rollback of [true,false]) {
    const lease=claimProfile(profile.home,undefined,{recover:true})
    try {
      assert.equal(lease.previousPid,third)
      assert.deepEqual(lease.predecessors.map(x=>x.pid),[second,first])
      assert.equal(pending(profile).length,1)
      assert.throws(()=>claimProfile(profile.home,undefined,{recover:true}),/INSTANCE_LOCKED/)
      lease.rollback=rollback
      if (!rollback) {
        lease.finishRecovery()
        lease.finishRecovery()
        assert.equal(pending(profile).length,0)
        assert.equal(read(profile.marker),String(process.pid))
      }
    } finally { lease() }
  }
  assert.equal(existsSync(profile.marker),false)
  const clean=claimProfile(profile.home,undefined,{recover:true})
  try { assert.equal(clean.previousPid,undefined); assert.deepEqual(clean.predecessors,[]) }
  finally { clean() }
})

test('crash after startup never replays previous hosts, even when crash archives remain', () => {
  const profile=fresh()
  const first=stale(profile)
  interrupt(profile)
  const ready=interrupt(profile,true)
  assert.ok(profile.previous().includes(String(first)))
  assert.equal(pending(profile).length,0)
  const lease=claimProfile(profile.home,undefined,{recover:true})
  try { assert.equal(lease.previousPid,ready); assert.deepEqual(lease.predecessors,[]) }
  finally { lease() }
})

test('an obsolete handoff cannot authorize a different inode carrying the same PID', () => {
  const profile=fresh()
  stale(profile)
  const dead=interrupt(profile)
  const replacement=join(profile.home,'replacement')
  write(replacement,dead)
  renameSync(replacement,profile.marker)
  const lease=claimProfile(profile.home,undefined,{recover:true})
  try { assert.equal(lease.previousPid,dead); assert.deepEqual(lease.predecessors,[]) }
  finally { lease() }
})

test('linked recovery handoff is refused without replacing the stale marker', () => {
  const profile=fresh()
  stale(profile)
  const dead=interrupt(profile)
  const file=join(profile.home,pending(profile)[0])
  const target=join(profile.home,'other')
  write(target,'1234')
  unlinkSync(file)
  symlinkSync(target,file)
  assert.throws(()=>claimProfile(profile.home,undefined,{recover:true}),/INSTANCE_LOCKED/)
  assert.equal(read(profile.marker),String(dead))
  assert.equal(read(target),'1234')
})
