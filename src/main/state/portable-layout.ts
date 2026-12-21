import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const VERSION_ID = /^v[0-9a-f]{12}$/
const TRANSACTION_ID = /^[0-9a-f]{32}$/
const MANIFEST_DIGEST = /^[0-9a-f]{64}$/

export interface PortableLayout {
  installRoot: string
  activeRoot: string
  generation: number
  managed: boolean
}

export interface PortableTrial {
  id: string
  candidateId: string
  workerPid: number
  transactionPath: string
  previousRoot: string
  generation: number
  version: string
  manifestSha256: string
}

export type PortableLaunch =
  | { kind: 'current' }
  | { kind: 'redirect'; executable: string }
  | { kind: 'trial'; trial: PortableTrial }

/** Flat packages still own their own workspace. Version directories never do,
 * even when the switch record has been lost or damaged. */
export function portableInstallRoot(programRoot: string): string {
  const versions = dirname(programRoot)
  return basename(versions).toLowerCase() === 'versions' && VERSION_ID.test(basename(programRoot).toLowerCase())
    ? dirname(versions) : programRoot
}

function readRecord(file: string): Record<string, unknown> | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error(`升级记录类型或大小无效：${file}`)
  const record = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error(`升级记录无效：${file}`)
  return record
}

function readCurrent(root: string) {
  const record = readRecord(join(root, '.pangea-switch', 'current.json'))
  if (!record) return undefined
  const { active, previous, transaction_id: id, generation, version, manifest_sha256: manifestSha256 } = record
  if (record.schema_version !== 1 || typeof active !== 'string' || !VERSION_ID.test(active) ||
      typeof previous !== 'string' || (previous !== 'legacy' && !VERSION_ID.test(previous)) || previous === active ||
      typeof manifestSha256 !== 'string' || !MANIFEST_DIGEST.test(manifestSha256) ||
      typeof id !== 'string' || !TRANSACTION_ID.test(id) || typeof version !== 'string' || !version ||
      typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
    throw new Error('当前版本记录无效，已保留工作区。')
  }
  return { active, id, generation, version, manifestSha256 }
}

export function resolvePortableLayout(executable = process.execPath): PortableLayout {
  const activeRoot = dirname(resolve(executable))
  const installRoot = portableInstallRoot(activeRoot)
  const managed = activeRoot !== installRoot
  if (managed) {
    for (const dir of [installRoot, dirname(activeRoot), activeRoot, join(installRoot, '.pangea-switch')]) {
      if (!lstatSync(dir).isDirectory()) throw new Error(`版本目录不能是链接：${dir}`)
    }
  }
  return { activeRoot, installRoot, managed, generation: managed ? readCurrent(installRoot)?.generation ?? 0 : 0 }
}

/** Called before taking Electron's single-instance lock. The asynchronous
 * recovery gate also authenticates the worker before any shared writes. */
export function inspectPortableLaunch(
  layout: PortableLayout,
  version: string,
  healthMarker: string | undefined,
  parentPid = process.ppid
): PortableLaunch {
  const { installRoot, activeRoot, managed } = layout
  const transactionPath = join(installRoot, '.pangea-switch', 'transaction.json')
  const transaction = readRecord(transactionPath)
  const current = readCurrent(installRoot)
  const candidateId = basename(activeRoot)
  if (transaction && (transaction.schema_version !== 2 || typeof transaction.id !== 'string' ||
      !TRANSACTION_ID.test(transaction.id) || typeof transaction.candidate_id !== 'string' ||
      !VERSION_ID.test(transaction.candidate_id))) throw new Error('升级记录无效，已保留原工作区。')
  if (transaction?.state === 'committed') {
    if (current?.id !== transaction.id || current?.active !== transaction.candidate_id) {
      throw new Error('当前版本和已完成的升级记录不一致。')
    }
  } else if (transaction && transaction.state !== 'restored') {
    if (managed && transaction.state === 'testing' && typeof transaction.id === 'string' &&
        transaction.snapshot_ready === true && transaction.source_id === (current?.active ?? 'legacy') &&
        transaction.generation === (current?.generation ?? 0) && current?.active !== candidateId &&
        typeof transaction.manifest_sha256 === 'string' && MANIFEST_DIGEST.test(transaction.manifest_sha256) &&
        transaction.candidate_id === candidateId && transaction.target_version === version &&
        parentPid > 0 && transaction.worker_pid === parentPid && healthMarker &&
        typeof transaction.health_marker === 'string' &&
        resolve(healthMarker).toLowerCase() === resolve(transaction.health_marker).toLowerCase()) {
      return { kind: 'trial', trial: {
        id: transaction.id, candidateId, workerPid: parentPid, transactionPath,
        previousRoot: current ? join(installRoot, 'versions', current.active) : installRoot,
        generation: (current?.generation ?? 0) + 1, version, manifestSha256: transaction.manifest_sha256
      } }
    }
    throw new Error('PANGEA Desktop 正在切换版本，请从安装目录的启动器查看进度或恢复。')
  }
  if (!current) {
    if (managed) throw new Error('未找到当前版本记录，已保留原工作区。请从安装目录的启动器恢复。')
    return { kind: 'current' }
  }
  if (!managed) throw new Error('请从安装目录的 PANGEA Desktop.exe 启动当前版本。')
  if (current.active !== candidateId) {
    return { kind: 'redirect', executable: join(installRoot, 'PANGEA Desktop.exe') }
  }
  if (current.version !== version) throw new Error('当前程序版本与升级记录不一致。')
  return { kind: 'current' }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

/** A crashed worker may already have committed current.json. Only that exact
 * transaction can release the trial's write gate, regardless of process state. */
export function portableTrialStatus(
  trial: PortableTrial,
  isAlive: (pid: number) => boolean = processAlive
): 'pending' | 'committed' | 'aborted' {
  const root = dirname(dirname(trial.transactionPath))
  const published = () => {
    const current = readCurrent(root)
    return current?.id === trial.id && current.generation === trial.generation &&
      current.version === trial.version && current.active === trial.candidateId &&
      current.manifestSha256 === trial.manifestSha256
  }
  if (published()) return 'committed'
  const transaction = readRecord(trial.transactionPath)
  if (transaction?.id !== trial.id || transaction.worker_pid !== trial.workerPid ||
      transaction.state !== 'testing' || !isAlive(trial.workerPid)) {
    // Recheck after observing a worker exit or journal change. Publication can
    // race this poll between reading the pointer and observing the exit.
    return published() ? 'committed' : 'aborted'
  }
  return 'pending'
}
