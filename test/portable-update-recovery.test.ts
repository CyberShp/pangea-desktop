import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { portableTransactionLocation, readPendingPortableTransaction, isAuthorizedPortableHealthLaunch, isAuthorizedPortableTrial } from '../src/main/update/portable-update-recovery'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'pangea-recovery-'))
  roots.push(root)
  const install = join(root, 'desktop')
  const userData = join(root, 'profile')
  await mkdir(join(userData, 'updates', 'run-1'), { recursive: true })
  const planPath = join(userData, 'updates', 'run-1', 'update-plan.json')
  const location = await portableTransactionLocation(install)
  const record = { schema_version: 1, install_root: location.installRoot, target_version: '2.0.14', state: 'original_move_pending', plan_path: planPath, new_version_started: true, worker_pid: 7331, worker_started_at: '2026-10-20T00:00:00.1234567Z' }
  await writeFile(planPath, JSON.stringify({ schema_version: 2, install_root: location.installRoot, expected_version: '2.0.14', health_marker: join(userData, 'updates', 'run-1', 'healthy.json') }))
  const save = async () => writeFile(location.journalPath, JSON.stringify(record))
  await save()
  return { install, userData, record, save, planPath }
}

it('finds an interrupted transaction even while the install directory is missing', async () => {
  const f = await fixture()
  // Recovery returns a canonical path; Windows TEMP may use an 8.3 alias.
  expect(await readPendingPortableTransaction(f.install, f.userData)).toMatchObject({ state: 'original_move_pending', planPath: await realpath(f.planPath) })
  f.record.state = 'restored'; await f.save()
  expect(await readPendingPortableTransaction(f.install, f.userData)).toBeUndefined()
})

it('rejects mismatched install and outside-profile recovery plans without running them', async () => {
  const f = await fixture()
  f.record.install_root = join(f.install, 'different'); await f.save()
  await expect(readPendingPortableTransaction(f.install, f.userData)).rejects.toThrow('不匹配')
  f.record.install_root = (await portableTransactionLocation(f.install)).installRoot
  const outside = join(f.userData, 'outside.json')
  await writeFile(outside, '{}')
  f.record.plan_path = outside; await f.save()
  await expect(readPendingPortableTransaction(f.install, f.userData)).rejects.toThrow('不在当前用户')
})

it('fails closed on unrecognized state or plan version mismatch', async () => {
  const f = await fixture()
  f.record.state = 'unknown'; await f.save()
  await expect(readPendingPortableTransaction(f.install, f.userData)).rejects.toThrow('无法识别')
  f.record.state = 'activated'; await f.save()
  await writeFile(f.planPath, JSON.stringify({ schema_version: 2, install_root: f.record.install_root, expected_version: '2.0.15' }))
  await expect(readPendingPortableTransaction(f.install, f.userData)).rejects.toThrow('不匹配')
})


it('allows only the live transaction worker child to bypass pending recovery for health reporting', async () => {
  const f = await fixture()
  f.record.state = 'activated'; await f.save()
  const pending = (await readPendingPortableTransaction(f.install, f.userData))!
  const identity = {
    workerPid: f.record.worker_pid, workerStartedAt: f.record.worker_started_at,
    parentPid: f.record.worker_pid, executable: process.execPath
  }
  const authorize = (marker = pending.healthMarker, version = '2.0.14', current = identity) =>
    isAuthorizedPortableHealthLaunch(pending, marker, version, async () => current)
  await expect(authorize()).resolves.toBe(true)
  await expect(authorize(join(f.userData, 'updates', 'arbitrary.json'))).resolves.toBe(false)
  await expect(authorize(pending.healthMarker, '2.0.7')).resolves.toBe(false)
  await expect(authorize(pending.healthMarker, '2.0.14', { ...identity, parentPid: 7332 })).resolves.toBe(false)
  await expect(authorize(pending.healthMarker, '2.0.14', { ...identity, executable: join(f.install, 'other.exe') })).resolves.toBe(false)
  // A reused PID within the same millisecond must still fail identity checking.
  await expect(authorize(pending.healthMarker, '2.0.14', { ...identity, workerStartedAt: '2026-10-20T00:00:00.1234568Z' })).resolves.toBe(false)
  await expect(isAuthorizedPortableHealthLaunch(pending, pending.healthMarker, '2.0.14', async () => { throw new Error('worker exited') })).resolves.toBe(false)
  await expect(isAuthorizedPortableHealthLaunch({ ...pending, state: 'candidate_ready' }, pending.healthMarker, '2.0.14', async () => identity)).resolves.toBe(false)
  await expect(isAuthorizedPortableHealthLaunch({ ...pending, newVersionStarted: false }, pending.healthMarker, '2.0.14', async () => identity)).resolves.toBe(false)
})

it('rejects a plan health marker that escapes the active user profile', async () => {
  const f = await fixture()
  await writeFile(f.planPath, JSON.stringify({
    schema_version: 2, install_root: f.record.install_root, expected_version: '2.0.14',
    health_marker: join(f.userData, 'outside.json')
  }))
  await expect(readPendingPortableTransaction(f.install, f.userData)).rejects.toThrow('健康标记不在当前用户')
})

it('tolerates a cleaned plan_path inside the user updates directory with a synthetic recovery plan', async () => {
  const f = await fixture()
  await rm(join(f.userData, 'updates'), { recursive: true, force: true })
  const pending = await readPendingPortableTransaction(f.install, f.userData)
  expect(pending).toMatchObject({
    state: 'original_move_pending',
    planMissing: true,
    healthMarker: undefined,
    targetVersion: '2.0.14',
    plan: {
      schema_version: 2,
      install_root: f.record.install_root,
      expected_version: '2.0.14',
      expected_size: 0,
      expected_sha256: ''
    }
  })
})

it('still rejects a missing plan_path that escapes the user updates directory', async () => {
  const f = await fixture()
  f.record.plan_path = join(f.userData, 'escaped-missing.json')
  await f.save()
  await expect(readPendingPortableTransaction(f.install, f.userData)).rejects.toThrow('不在当前用户')
})


it('binds a managed trial to the live worker, current profile, actual executable and generation', async () => {
  const f = await fixture()
  const candidateId = 'vabcdeffedcba'
  const transactionPath = join(f.install, '.pangea-switch', 'transaction.json')
  const healthMarker = join(f.userData, 'updates', 'run-1', 'healthy.json')
  const trial = {
    id: 'a'.repeat(32), candidateId, transactionPath, workerPid: f.record.worker_pid, version: f.record.target_version,
    previousRoot: f.install, generation: 1, manifestSha256: 'a'.repeat(64)
  }
  const layout = { installRoot: f.install, activeRoot: join(f.install, 'versions', candidateId), managed: true, generation: 0 }
  const worker = {
    workerPid: trial.workerPid, parentPid: trial.workerPid, workerStartedAt: f.record.worker_started_at,
    executable: join(layout.activeRoot, 'PANGEA Desktop.exe')
  }
  const record = { ...f.record, install_root: layout.installRoot, schema_version: 2, state: 'testing', id: trial.id,
    candidate_id: candidateId, health_marker: healthMarker, child_pid: process.pid,
    manifest_sha256: trial.manifestSha256, source_id: 'legacy', generation: 0 }
  await mkdir(join(f.install, '.pangea-switch'), { recursive: true })
  await writeFile(transactionPath, JSON.stringify(record))
  const savePlan = (properties = {}) => writeFile(f.planPath, JSON.stringify({
    schema_version: 2, install_root: f.install, expected_version: trial.version, health_marker: healthMarker,
    ...properties
  }))
  const authorize = (changes = {}) => isAuthorizedPortableTrial(trial, layout, f.userData,
    healthMarker, trial.version, async () => ({ ...worker, ...changes }))
  await savePlan() // First hop from a legacy client with no candidate fields.
  await expect(authorize()).resolves.toBe(true)
  const activation = { operation: 'activate', candidate_id: candidateId, active_root: f.install, expected_generation: 0 }
  await savePlan(activation)
  await expect(authorize()).resolves.toBe(true)
  await savePlan({ ...activation, operation: 'prepare' })
  await expect(authorize()).resolves.toBe(false)
  await savePlan(activation)
  await writeFile(transactionPath, JSON.stringify({ ...record, child_pid: process.pid + 1 }))
  await expect(authorize()).resolves.toBe(false)
  await writeFile(transactionPath, JSON.stringify({ ...record, manifest_sha256: 'b'.repeat(64) }))
  await expect(authorize()).resolves.toBe(false)
  await writeFile(transactionPath, JSON.stringify({ ...record, child_pid: 0 }))
  await expect(authorize()).resolves.toBe(true)
  await expect(authorize({ workerStartedAt: '2026-10-20T00:00:00.1234568Z' })).resolves.toBe(false)
  await expect(authorize({ parentPid: trial.workerPid + 1 })).resolves.toBe(false)
  await expect(authorize({ executable: join(f.install, 'PANGEA Desktop.exe') })).resolves.toBe(false)
  await savePlan({ ...activation, candidate_id: 'v123456789abc' })
  await expect(authorize()).resolves.toBe(false)
  await savePlan({ ...activation, expected_generation: 1 })
  await expect(authorize()).resolves.toBe(false)
  await savePlan()
  await expect(isAuthorizedPortableTrial(trial, layout, f.userData, healthMarker, trial.version, async () => {
    await writeFile(transactionPath, JSON.stringify({ ...record, state: 'restored' }))
    return worker
  })).resolves.toBe(false)
})

it('requires a matching activation plan on the next managed upgrade', async () => {
  const f = await fixture()
  const candidateId = 'v333333333333'
  const sourceId = 'v111111111111'
  const transactionPath = join(f.install, '.pangea-switch', 'transaction.json')
  const healthMarker = join(f.userData, 'updates', 'run-1', 'healthy.json')
  const trial = {
    id: 'b'.repeat(32), candidateId, transactionPath, workerPid: f.record.worker_pid, version: f.record.target_version,
    previousRoot: join(f.install, 'versions', sourceId), generation: 2, manifestSha256: 'a'.repeat(64)
  }
  const layout = { installRoot: f.install, activeRoot: join(f.install, 'versions', candidateId), managed: true, generation: 1 }
  await mkdir(join(f.install, '.pangea-switch'), { recursive: true })
  await mkdir(trial.previousRoot, { recursive: true })
  await writeFile(transactionPath, JSON.stringify({
    ...f.record, schema_version: 2, install_root: f.install, state: 'testing', id: trial.id, child_pid: process.pid,
    source_id: sourceId, generation: 1, manifest_sha256: trial.manifestSha256, candidate_id: candidateId, health_marker: healthMarker
  }))
  const authorize = () => isAuthorizedPortableTrial(trial, layout, f.userData, healthMarker, trial.version, async () => ({
    workerPid: trial.workerPid, parentPid: trial.workerPid, workerStartedAt: f.record.worker_started_at,
    executable: join(layout.activeRoot, 'PANGEA Desktop.exe')
  }))
  await expect(authorize()).resolves.toBe(false)
  const plan = {
    schema_version: 2, install_root: f.install, expected_version: trial.version, health_marker: healthMarker,
    operation: 'activate', candidate_id: candidateId, active_root: trial.previousRoot, expected_generation: 1
  }
  await writeFile(f.planPath, JSON.stringify(plan))
  await expect(authorize()).resolves.toBe(true)
  await writeFile(f.planPath, JSON.stringify({ ...plan, active_root: f.install }))
  await expect(authorize()).resolves.toBe(false)
})
