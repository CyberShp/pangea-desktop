import type { PortableLayout, PortableTrial } from '../state/portable-layout'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

const PENDING_STATES = new Set([
  'preparing', 'candidate_ready', 'original_move_pending', 'original_moved',
  'activate_pending', 'activated', 'rollback_pending', 'rollback_displaced'
])

export interface PendingPortableTransaction {
  journalPath: string
  planPath: string
  installRoot: string
  state: string
  plan: Record<string, unknown>
  healthMarker?: string
  planMissing?: boolean
  targetVersion: string
  newVersionStarted: boolean
  workerPid?: number
  workerStartedAt?: string
}

function equalPath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

export async function portableTransactionLocation(installRoot: string): Promise<{ installRoot: string; journalPath: string }> {
  const supplied = resolve(installRoot)
  const parent = await realpath(dirname(supplied))
  const canonical = join(parent, basename(supplied))
  const hash = createHash('sha256').update(canonical.toLowerCase(), 'utf8').digest('hex')
  return { installRoot: canonical, journalPath: join(parent, `.pangea-update-${hash}.json`) }
}

/** Read only. The independent helper revalidates and locks before any mutation. */
export async function readPendingPortableTransaction(
  installRoot: string,
  userData: string
): Promise<PendingPortableTransaction | undefined> {
  const location = await portableTransactionLocation(installRoot)
  let serialized: string
  try {
    const info = await lstat(location.journalPath)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error('升级事务记录类型或大小无效。')
    serialized = await readFile(location.journalPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const record = JSON.parse(serialized.replace(/^\uFEFF/, ''))
  if (record.schema_version !== 1 || typeof record.install_root !== 'string' || !isAbsolute(record.install_root)
    || !equalPath(resolve(record.install_root), location.installRoot)) throw new Error('升级事务记录与当前安装目录不匹配。')
  if (['committed', 'restored'].includes(record.state)) return undefined
  if (!PENDING_STATES.has(record.state) || typeof record.plan_path !== 'string' || !isAbsolute(record.plan_path)
    || typeof record.target_version !== 'string' || !record.target_version) throw new Error('无法识别未完成的升级事务，请保留备份并查看升级日志。')
  const updatesRaw = join(userData, 'updates')
  const updates = await realpath(updatesRaw).catch(async error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return join(await realpath(userData).catch(() => resolve(userData)), 'updates')
    }
    throw error
  })
  const resolvedPlan = await canonicalizeExistingPrefix(record.plan_path)
  const relCheck = relative(updates, resolvedPlan)
  if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) throw new Error('升级恢复计划不在当前用户的升级目录中。')
  let planExists = true
  try {
    const preInfo = await lstat(record.plan_path)
    if (preInfo.isSymbolicLink()) throw new Error('升级恢复计划不能是符号链接。')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') planExists = false
    else throw error
  }
  if (!planExists) {
    const plan: Record<string, unknown> = {
      schema_version: 2,
      install_root: location.installRoot,
      executable_name: basename(process.execPath),
      expected_version: record.target_version,
      package_path: join(updates, 'missing-package.zip'),
      expected_size: 0,
      expected_sha256: ''
    }
    return {
      ...location, planPath: resolvedPlan, state: record.state, plan, healthMarker: undefined, planMissing: true,
      targetVersion: record.target_version,
      newVersionStarted: record.new_version_started === true,
      workerPid: Number.isSafeInteger(record.worker_pid) && record.worker_pid > 0 ? record.worker_pid : undefined,
      workerStartedAt: typeof record.worker_started_at === 'string' ? record.worker_started_at : undefined
    }
  }
  const planPath = await realpath(record.plan_path)
  const child = relative(updates, planPath)
  if (!child || child.startsWith('..') || isAbsolute(child)) throw new Error('升级恢复计划不在当前用户的升级目录中。')
  const info = await lstat(planPath)
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error('升级恢复计划类型或大小无效。')
  const plan = JSON.parse((await readFile(planPath, 'utf8')).replace(/^\uFEFF/, ''))
  if (![1, 2].includes(plan.schema_version) || typeof plan.install_root !== 'string'
    || !equalPath(resolve(plan.install_root), location.installRoot)
    || plan.expected_version !== record.target_version) throw new Error('升级恢复计划与事务记录不匹配。')
  let healthMarker: string | undefined
  if (typeof plan.health_marker === 'string') {
    if (!isAbsolute(plan.health_marker)) throw new Error('升级健康标记必须是绝对路径。')
    const markerParent = await realpath(dirname(plan.health_marker))
    healthMarker = join(markerParent, basename(plan.health_marker))
    const markerChild = relative(updates, healthMarker)
    if (!markerChild || markerChild.startsWith('..') || isAbsolute(markerChild)) throw new Error('升级健康标记不在当前用户的升级目录中。')
  }
  return {
    ...location, planPath, state: record.state, plan, healthMarker,
    targetVersion: record.target_version,
    newVersionStarted: record.new_version_started === true,
    workerPid: Number.isSafeInteger(record.worker_pid) && record.worker_pid > 0 ? record.worker_pid : undefined,
    workerStartedAt: typeof record.worker_started_at === 'string' ? record.worker_started_at : undefined
  }
}

async function canonicalizeExistingPrefix(targetPath: string): Promise<string> {
  let current = resolve(targetPath)
  const suffix: string[] = []
  while (true) {
    try {
      const base = await realpath(current)
      return suffix.length ? join(base, ...suffix.reverse()) : base
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) return resolve(targetPath)
      suffix.push(basename(current))
      current = parent
    }
  }
}

export interface PortableHealthLaunchIdentity {
  workerPid: number
  workerStartedAt: string
  parentPid: number
  executable: string
}

const execFileAsync = promisify(execFile)
async function inspectPortableHealthLaunch(workerPid: number): Promise<PortableHealthLaunchIdentity> {
  // The updater creates Desktop directly with CreateProcessW. Match both the
  // live worker's creation time and this child's actual parent, not a reused PID.
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=New-Object Text.UTF8Encoding($false); $worker=Get-Process -Id ${workerPid} -ErrorAction Stop; @{workerPid=$worker.Id; workerStartedAt=$worker.StartTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress`
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')
  ], { windowsHide: true, timeout: 25_000, maxBuffer: 64 * 1024,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath')) })
  const worker = JSON.parse(stdout.replace(/^\uFEFF/, '').trim()) as { workerPid: number; workerStartedAt: string }
  return {
    workerPid: worker.workerPid,
    workerStartedAt: worker.workerStartedAt,
    parentPid: process.ppid,
    executable: process.execPath
  }
}

/** A command-line marker alone never bypasses interrupted-transaction recovery. */
export async function isAuthorizedPortableHealthLaunch(
  pending: PendingPortableTransaction,
  marker: string | undefined,
  version: string,
  inspect: (workerPid: number) => Promise<PortableHealthLaunchIdentity> = inspectPortableHealthLaunch
): Promise<boolean> {
  if (!marker || !pending.healthMarker || pending.state !== 'activated' || !pending.newVersionStarted
    || version !== pending.targetVersion || !pending.workerPid || !pending.workerStartedAt
    || !equalPath(resolve(marker), pending.healthMarker)) return false
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(pending.workerStartedAt)) return false
  try {
    const identity = await inspect(pending.workerPid)
    return identity.workerPid === pending.workerPid && identity.parentPid === pending.workerPid
      && identity.workerStartedAt === pending.workerStartedAt
      && typeof identity.executable === 'string' && equalPath(resolve(identity.executable), resolve(process.execPath))
  } catch { return false }
}

/** Recheck the worker and signed-package launch identity after Electron's
 * single-instance gate, before any of the candidate's workspace writes. */
export async function isAuthorizedPortableTrial(
  trial: PortableTrial,
  layout: PortableLayout,
  userData: string,
  marker: string | undefined,
  version: string,
  inspect: (workerPid: number) => Promise<PortableHealthLaunchIdentity> = inspectPortableHealthLaunch
): Promise<boolean> {
  if (!marker || !layout.managed || trial.version !== version || layout.generation + 1 !== trial.generation ||
    !equalPath(trial.transactionPath, join(layout.installRoot, '.pangea-switch', 'transaction.json')) ||
    !equalPath(layout.activeRoot, join(layout.installRoot, 'versions', trial.candidateId))) return false
  try {
    const readRecord = async (file: string) => {
      const info = await lstat(file)
      if (!info.isFile() || info.size > 1024 * 1024) return undefined
      return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    }
    const sourceId = layout.generation === 0 ? 'legacy' : basename(trial.previousRoot)
    const matchesTrial = (tx: Record<string, unknown> | undefined) =>
      tx?.schema_version === 2 && tx.state === 'testing' && tx.id === trial.id &&
      tx.worker_pid === trial.workerPid && tx.candidate_id === trial.candidateId &&
      tx.generation === layout.generation && tx.source_id === sourceId && tx.target_version === version &&
      tx.manifest_sha256 === trial.manifestSha256 &&
      typeof tx.health_marker === 'string' && isAbsolute(tx.health_marker) && equalPath(resolve(tx.health_marker), resolve(marker)) &&
      typeof tx.install_root === 'string' && isAbsolute(tx.install_root) && equalPath(resolve(tx.install_root), layout.installRoot) &&
      // The worker publishes child_pid immediately after CreateProcess returns.
      (tx.child_pid === 0 || tx.child_pid === process.pid)
    const transaction = await readRecord(trial.transactionPath)
    if (!matchesTrial(transaction) || !isAbsolute(transaction.plan_path) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(transaction.worker_started_at)) return false
    const updates = await realpath(join(userData, 'updates'))
    const attempt = await realpath(dirname(transaction.plan_path))
    if (!equalPath(dirname(attempt), updates) || !equalPath(await realpath(dirname(marker)), attempt)) return false
    const plan = await readRecord(transaction.plan_path)
    if (plan?.schema_version !== 2 || plan.expected_version !== version ||
      !isAbsolute(plan.install_root) || !isAbsolute(plan.health_marker) ||
      !equalPath(await realpath(plan.install_root), await realpath(layout.installRoot)) ||
      !equalPath(resolve(plan.health_marker), resolve(marker))) return false
    // Only the first upgrade from a flat legacy client can omit the switch fields.
    const legacy = layout.generation === 0 && plan.operation === undefined && plan.candidate_id === undefined &&
      plan.active_root === undefined && plan.expected_generation === undefined
    if (!legacy && (plan.operation !== 'activate' || plan.candidate_id !== trial.candidateId ||
      plan.expected_generation !== layout.generation || !isAbsolute(plan.active_root) ||
      !equalPath(await realpath(plan.active_root), await realpath(trial.previousRoot)))) return false
    const worker = await inspect(trial.workerPid)
    if (worker.workerPid !== trial.workerPid || worker.parentPid !== trial.workerPid ||
      worker.workerStartedAt !== transaction.worker_started_at ||
      !equalPath(resolve(worker.executable), join(layout.activeRoot, 'PANGEA Desktop.exe'))) return false
    const current = await readRecord(trial.transactionPath)
    return matchesTrial(current) && current.worker_started_at === worker.workerStartedAt && current.plan_path === transaction.plan_path
  } catch { return false }
}
