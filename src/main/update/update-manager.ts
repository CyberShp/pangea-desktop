import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell, type OpenDialogOptions } from 'electron'
import type { UpdateInstallResult, UpdateStatus } from '../../shared/contracts'
import { stagePortablePackage, type StagedPortablePackage } from './portable-package-validator'
import { isPortablePatchArchive, PortablePatchBaseVersionMismatch, stagePortablePatch, type StagedPortablePatch } from './portable-patch-validator'
import { createUpdateTransport } from './update-network'
import { IntranetUpdateClient, intranetIndexUrl } from './intranet-update'
import { assertSupportedPortableUpgradeSource } from './portable-update'
import type { PortableUpdateConfig } from './portable-update'
import { initialUpdateStatus, reduceUpdateStatus, type UpdateStateEvent } from './update-state'
import { resolvePortableLayout, type PortableTrial } from '../state/portable-layout'
import { assertPackageStagingSpace } from './portable-package-io'
import type { OnlineUpdate } from './online-update'
import { findPreparedCandidate, forgetPreparedCandidate, rememberPreparedCandidate, type PreparedCandidate } from './prepared-candidate'
import { preparePortableHelper } from './prepare-portable-helper'
import { launchPortableHelper } from './launch-portable-helper'
import { stageUpdateHelper } from './stage-update-helper'
import { canImportPortableUpdate } from './update-capability'
import { isAuthorizedPortableHealthLaunch, isAuthorizedPortableTrial, readPendingPortableTransaction } from './portable-update-recovery'

interface LoadedUpdateConfig {
  publicKeyPem: string
}

interface PortableUpdateResult {
  schema_version: 1
  status: 'success' | 'failed'
  version: string
  message?: string
  rollback?: 'restored' | 'not_needed' | 'failed' | 'unknown'
  log_path?: string
}

const LAST_UPDATE_RESULT = 'last-update-result.json'

let status = initialUpdateStatus(app.getVersion())
type ReleaseUpdateAdmission = () => Promise<void>
let prepareToInstall: ((force?: boolean) => Promise<void | ReleaseUpdateAdmission>) | undefined
let handlersRegistered = false
let lastNotifiedVersion: string | undefined
let stagingController: AbortController | undefined
let startupTimer: ReturnType<typeof setTimeout> | undefined
let importing = false
let installing = false
let loadedConfig: LoadedUpdateConfig | undefined
type StagedImport = StagedPortablePackage | StagedPortablePatch

let stagedPackage: { imported: StagedImport; candidate: PreparedCandidate } | undefined
let stagedRoot: string | undefined

export function getUpdateStatus(): UpdateStatus {
  return { ...status }
}

export function registerUpdateHandlers(): void {
  if (handlersRegistered) return
  handlersRegistered = true
  ipcMain.handle('updates:claim-notice', (_event, version: unknown) => {
    if (status.phase !== 'available' || status.manual || version !== status.availableVersion || typeof version !== 'string') return false
    const path = join(app.getPath('userData'), 'update-notice.json')
    if (lastNotifiedVersion === version) return false
    try { if (JSON.parse(readFileSync(path, 'utf8')).version === version) return false } catch { /* first notification */ }
    lastNotifiedVersion = version
    try { mkdirSync(app.getPath('userData'), { recursive: true }); writeFileSync(path, JSON.stringify({ version })) } catch { /* retain session deduplication */ }
    return true
  })
  ipcMain.handle('updates:status', () => getUpdateStatus())
  ipcMain.handle('updates:check', () => checkForOnlineUpdate(true))
  ipcMain.handle('updates:download', () => downloadOnlineUpdate())
  ipcMain.handle('updates:import', () => importPortableUpdatePackage())
  ipcMain.handle('updates:install', (_event, force?: unknown) => installImportedUpdate(force === true))
}

export function startUpdateManager(options: { prepareToInstall: (force?: boolean) => Promise<void | ReleaseUpdateAdmission> }): void {
  prepareToInstall = options.prepareToInstall
  loadedConfig = loadUpdateConfig()
  restoreLastUpdateFailure()
  if (startupTimer) clearTimeout(startupTimer)
  if (loadedConfig && app.isPackaged && process.platform === 'win32' && process.arch === 'x64' && status.phase !== 'install-error') {
    startupTimer = setTimeout(() => { void checkForOnlineUpdate(false) }, 15_000)
    startupTimer.unref()
  }
}

/** Download and local import share a single staging/install lock and trust boundary. */
export function checkForOnlineUpdate(manual = true): Promise<UpdateStatus> {
  return runOnlineUpdate(manual, false)
}

/** Revalidate signed release metadata when the user explicitly requests a download. */
export function downloadOnlineUpdate(): Promise<UpdateStatus> {
  return runOnlineUpdate(true, true)
}

async function runOnlineUpdate(manual: boolean, download: boolean): Promise<UpdateStatus> {
  if (manual && startupTimer) { clearTimeout(startupTimer); startupTimer = undefined }
  if (importing || installing) return getUpdateStatus()
  recordUpdateEvent(download ? 'download-requested' : 'check-requested', { manual })
  if (status.phase === 'downloaded' && stagedPackage) {
    // Explicit checking also reopens a previously dismissed ready card.
    const ready = getUpdateStatus()
    transition({ type: 'check', manual, source: ready.source })
    transition({ type: 'release-info', releaseNotes: ready.releaseNotes, publishedAt: ready.publishedAt })
    transition({ type: 'downloaded', version: ready.availableVersion!, packageType: ready.packageType, baseVersion: ready.baseVersion })
    return getUpdateStatus()
  }
  if (!canImportPortableUpdate(app.isPackaged, process.platform) || process.arch !== 'x64') {
    transition({ type: 'unsupported', message: '在线升级仅支持已打包的 Windows x64 版本。' }, manual)
    return getUpdateStatus()
  }
  const config = loadedConfig ?? loadUpdateConfig()
  if (!config) {
    transition({ type: 'unsupported', message: '当前版本未配置升级包校验密钥。' }, manual)
    return getUpdateStatus()
  }
  importing = true
  const controller = new AbortController()
  stagingController = controller
  transition({ type: 'check', manual, source: 'intranet' })
  let transport: Awaited<ReturnType<typeof createUpdateTransport>> | undefined
  try {
    assertSupportedPortableUpgradeSource(app.getVersion())
    transport = await createUpdateTransport(summary => {
      transition({ type: 'network', summary })
    })
    const client = new IntranetUpdateClient(transport.fetch, controller.signal, intranetIndexUrl(app.getVersion()))
    const update = await client.check(app.getVersion(), config.publicKeyPem)
    if (!update) {
      transition({ type: 'up-to-date' })
      return getUpdateStatus()
    }
    transition({ type: 'release-info', releaseNotes: update.releaseNotes, publishedAt: update.publishedAt })
    if (!download) {
      transition({ type: 'available', version: update.version, packageSize: update.asset.size, releaseNotes: update.releaseNotes, publishedAt: update.publishedAt })
      return getUpdateStatus()
    }
    try {
      await stageOnlineUpdate(client, update, config, controller.signal)
    } catch (error) {
      // Only an unreadable or modified local base can be repaired with the
      // full package. Never mask verification failures with a second download.
      if (!update.fullFallback || controller.signal.aborted ||
        (error as NodeJS.ErrnoException).code !== 'PATCH_BASE_UNAVAILABLE') throw error
      recordUpdateEvent('patch-base-unavailable', { version: update.version })
      await stageOnlineUpdate(client, update.fullFallback, config, controller.signal)
    }
  } catch (error) {
    try { await clearStagedPackage() }
    catch (cleanupError) { console.warn('[portable-updater] staging cleanup failed', cleanupError) }
    transition({ type: 'error', message: controller.signal.aborted ? '在线更新已取消。' : errorMessage(error) }, manual)
  } finally {
    try { await transport?.close() } catch { console.warn('[portable-updater] network session cleanup failed') }
    stagingController = undefined
    importing = false
  }
  return getUpdateStatus()
}

async function stageOnlineUpdate(
  client: IntranetUpdateClient, update: OnlineUpdate, config: LoadedUpdateConfig, signal: AbortSignal
): Promise<void> {
  await clearStagedPackage()
  const updatesRoot = join(app.getPath('userData'), 'updates')
  await mkdir(updatesRoot, { recursive: true })
  const layout = resolvePortableLayout()
  const saved = await findPreparedCandidate(updatesRoot, layout, app.getVersion())
  const reuse = saved?.packageSha256 === update.sha256
  let sourcePath: string, destinationPath: string
  if (reuse) {
    sourcePath = destinationPath = saved.packagePath
  } else {
    const root = await mkdtemp(join(updatesRoot, 'online-'))
    stagedRoot = root
    sourcePath = join(root, 'download.zip')
    destinationPath = join(root, 'pangea-desktop.zip')
    await assertPackageStagingSpace(sourcePath, update.asset.size * 2)
    transition({ type: 'online-download', version: update.version, packageName: update.asset.name })
    await client.download(update, sourcePath, percent => transition({ type: 'progress', percent }))
  }
  signal.throwIfAborted()
  transition({ type: 'verify' })
  try {
    const staged = await (update.packageType === 'patch' ? stagePortablePatch : stagePortablePackage)({
      sourcePath, destinationPath, revalidateStaged: reuse,
      publicKeyPem: config.publicKeyPem, currentVersion: app.getVersion(),
      onProgress: percent => transition({ type: 'progress', percent })
    })
    const version = staged.kind === 'patch' ? staged.manifest.to_version : staged.manifest.version
    if (version !== update.version || (staged.kind === 'patch' && staged.manifest.from_version !== update.baseVersion) ||
      staged.packageSha256 !== update.sha256 || staged.packageSize !== update.asset.size) {
      throw new Error('已验证的升级包与选定更新版本不一致。')
    }
    if (!reuse) await rm(sourcePath, { force: true })
    await prepareStagedPackage(staged, signal)
  } catch (error) {
    // A corrupt cache must not permanently block the next explicit download.
    if (reuse && !signal.aborted) await forgetPreparedCandidate(updatesRoot, layout.installRoot).catch(() => {})
    throw error
  }
}

/** Run before profile/workspace migration, so a normal launch cannot alter an
 * interrupted transaction's shared data. Only the live updater's verified child
 * can proceed while a new version is awaiting its health confirmation. */
export async function handleInterruptedPortableUpdate(healthMarker?: string, trial?: PortableTrial): Promise<boolean> {
  if (!app.isPackaged || process.platform !== 'win32') return false
  const updatesDir = join(app.getPath('userData'), 'updates')
  try {
    const layout = resolvePortableLayout()
    if (trial) {
      if (await isAuthorizedPortableTrial(trial, layout, app.getPath('userData'), healthMarker, app.getVersion())) return false
      throw new Error('候选进程与本次升级助手的身份不匹配。')
    }
    const pending = await readPendingPortableTransaction(layout.installRoot, app.getPath('userData'))
    if (!pending) return false
    if (await isAuthorizedPortableHealthLaunch(pending, healthMarker, app.getVersion())) return false
    const preSwitchIntact = pending.state === 'preparing' || pending.state === 'candidate_ready'
    const result = await dialog.showMessageBox(preSwitchIntact
      ? {
          type: 'warning', title: '上次升级尚未完成',
          message: '检测到未完成的升级准备操作，原版本程序目录尚未切换。',
          detail: '若升级窗口仍在运行，请等待它完成。您可以选择恢复上次升级，或直接打开当前版本继续使用。',
          buttons: ['恢复上次升级', '直接打开当前版本', '退出'], defaultId: 0, cancelId: 2, noLink: true
        }
      : {
          type: 'warning', title: '上次升级尚未完成',
          message: '检测到未完成的版本切换，需要先恢复工作台。',
          detail: '若升级窗口仍在运行，请等待它完成。恢复操作会先检查升级是否仍在进行，并保留原版本和用户数据。',
          buttons: ['恢复上次升级', '打开升级日志目录', '退出'], defaultId: 0, cancelId: 2, noLink: true
        })
    if (result.response === 0) {
      await mkdir(updatesDir, { recursive: true })
      const updateRoot = await mkdtemp(join(updatesDir, 'run-'))
      const helperPath = join(updateRoot, 'apply-update.ps1')
      const planPath = join(updateRoot, 'update-plan.json')
      await copyFile(join(process.resourcesPath, 'update', 'apply-portable-update.ps1'), helperPath)
      await writeFile(planPath, JSON.stringify({
        ...pending.plan, schema_version: 2, parent_pid: process.pid,
        handoff_required: true, allow_owned_process_cleanup: true,
        user_data_root: app.getPath('userData'),
        health_marker: join(updateRoot, 'healthy.json'),
        log_path: join(updateRoot, 'apply-update.log'),
        result_path: join(updatesDir, LAST_UPDATE_RESULT)
      }, null, 2), 'utf8')
      await launchPortableHelper(helperPath, planPath, { requireUiReady: true, recoverOnly: true })
    } else if (result.response === 1) {
      if (preSwitchIntact) {
        console.warn('[portable-updater] user bypassed pre-switch interrupted transaction', pending.state, pending.journalPath)
        return false
      }
      await shell.openPath(updatesDir).catch(() => {})
    }
    app.quit()
    return true
  } catch (error) {
    if (trial) {
      // A failed trial must not hold a live worker's rollback behind a modal dialog.
      console.warn('[portable-updater] trial launch refused', error)
      app.quit()
      return true
    }
    const result = await dialog.showMessageBox({
      type: 'error', title: '升级恢复遇到问题',
      message: '无法自动完成上次升级的恢复检查。',
      detail: `${errorMessage(error)}\n\n升级日志目录：${updatesDir}`,
      buttons: ['打开升级日志目录', '退出'], defaultId: 0, cancelId: 1, noLink: true
    }).catch(() => ({ response: 1 }))
    if (result.response === 0) {
      await shell.openPath(updatesDir).catch(() => {})
    }
    app.quit()
    return true
  }
}

export async function importPortableUpdatePackage(): Promise<UpdateStatus> {
  if (importing || installing) return getUpdateStatus()
  if (!canImportPortableUpdate(app.isPackaged, process.platform)) {
    transition({ type: 'unsupported', message: 'ZIP 升级包只能在已打包的 Windows 版本中导入。' }, true)
    return getUpdateStatus()
  }
  const config = loadedConfig ?? loadUpdateConfig()
  if (!config) {
    transition({ type: 'unsupported', message: '当前版本未配置升级包校验密钥。' }, true)
    return getUpdateStatus()
  }

  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const dialogOptions: OpenDialogOptions = {
    title: '导入 PANGEA Desktop 升级包',
    properties: ['openFile'],
    filters: [{ name: 'PANGEA Desktop ZIP', extensions: ['zip'] }]
  }
  importing = true
  let result
  try {
    result = window
      ? await dialog.showOpenDialog(window, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
  } catch (error) {
    importing = false
    transition({ type: 'error', message: errorMessage(error) }, true)
    return getUpdateStatus()
  }
  const sourcePath = result.filePaths[0]
  if (result.canceled || !sourcePath) { importing = false; return getUpdateStatus() }

  const controller = new AbortController()
  stagingController = controller
  transition({ type: 'check', manual: true, packageName: basename(sourcePath) })
  try {
    await clearStagedPackage()
    const updatesRoot = join(app.getPath('userData'), 'updates')
    await mkdir(updatesRoot, { recursive: true })
    const root = await mkdtemp(join(updatesRoot, 'import-'))
    const destination = join(root, 'pangea-desktop.zip')
    stagedRoot = root
    const patch = await isPortablePatchArchive(sourcePath)
    const staged = await (patch ? stagePortablePatch : stagePortablePackage)({
      sourcePath, destinationPath: destination, publicKeyPem: config.publicKeyPem, currentVersion: app.getVersion(),
      onProgress: (percent) => transition({ type: 'progress', percent })
    })
    await prepareStagedPackage(staged, controller.signal)
  } catch (error) {
    try { await clearStagedPackage() }
    catch (cleanupError) { console.warn('[portable-updater] staging cleanup failed', cleanupError) }
    transition(controller.signal.aborted ? { type: 'error', message: '升级包导入已取消。' }
      : error instanceof PortablePatchBaseVersionMismatch
      ? { type: 'error', message: error.message, packageType: error.packageType, baseVersion: error.baseVersion, availableVersion: error.availableVersion }
      : { type: 'error', message: errorMessage(error) }, true)
  } finally {
    stagingController = undefined
    importing = false
  }
  return getUpdateStatus()
}

async function prepareStagedPackage(imported: StagedImport, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const manifest = imported.kind === 'patch' ? imported.targetManifest : imported.manifest
  if (!manifest.files.some(file => file.path.toLowerCase() === 'resources/update/pangea-launcher.exe' && file.size > 0)) {
    throw new Error('升级包缺少已签名的独立启动器，请选择支持多版本安装的升级包。')
  }
  transition({ type: 'prepare', version: manifest.version })
  const layout = resolvePortableLayout()
  const updates = join(app.getPath('userData'), 'updates')
  const saved = await findPreparedCandidate(updates, layout, app.getVersion())
  const reuse = saved?.packageSha256 === imported.packageSha256
  const candidate: PreparedCandidate = {
    installRoot: layout.installRoot, activeRoot: layout.activeRoot, generation: layout.generation,
    candidateId: reuse ? saved.candidateId : 'v' + randomBytes(6).toString('hex')
  }
  // Re-publish a reused ID only after the worker has checked every file.
  // A cancellation or damaged candidate must leave the next attempt a fresh ID.
  if (reuse) await forgetPreparedCandidate(updates, layout.installRoot)
  const { helperPath, planPath } = await createPortablePlan(imported, candidate, 'prepare')
  await preparePortableHelper(helperPath, planPath, signal)
  signal.throwIfAborted()
  await rememberPreparedCandidate(updates, candidate, app.getVersion(), imported.packagePath, imported.packageSha256)
    .catch(error => console.warn('[portable-updater] could not cache the prepared candidate', error))
  signal.throwIfAborted()
  stagedPackage = { imported, candidate }
  transition({
    type: 'downloaded', version: manifest.version, packageType: imported.kind,
    baseVersion: imported.kind === 'patch' ? imported.manifest.from_version : undefined
  })
}

export async function installImportedUpdate(force = false): Promise<UpdateInstallResult> {
  const staged = stagedPackage
  if (status.phase !== 'downloaded' || !staged || importing || installing) return { helperLaunched: false }
  installing = true
  recordUpdateEvent('install-requested', { force, version: status.availableVersion })
  let releaseAdmission: void | ReleaseUpdateAdmission = undefined
  try {
    if (!prepareToInstall) throw new Error('升级安装保护尚未就绪，请稍后重试。')
    if (force && status.canForceStop !== true) throw new Error('请先检查升级任务状态。')
    const { imported, candidate } = staged
    const layout = resolvePortableLayout()
    if (layout.installRoot !== candidate.installRoot || layout.activeRoot !== candidate.activeRoot ||
      layout.generation !== candidate.generation) {
      stagedPackage = undefined
      installing = false
      transition({ type: 'error', message: '当前版本已变化，请重新准备升级包。' }, true)
      return { helperLaunched: false }
    }
    const { helperPath, planPath } = await createPortablePlan(imported, candidate, 'activate')
    releaseAdmission = await prepareToInstall(force)
    await rm(join(app.getPath('userData'), 'updates', LAST_UPDATE_RESULT), { force: true })
    await launchPortableHelper(helperPath, planPath, { requireUiReady: true })
    recordUpdateEvent('installer-started', { version: status.availableVersion })
    // Let the IPC reply render the confirmed handoff before Desktop exits.
    setTimeout(() => app.quit(), 1000)
    return { helperLaunched: true }
  } catch (error) {
    let message = errorMessage(error)
    if (releaseAdmission) {
      try { await releaseAdmission() }
      catch { message += ' 任务保护解除未确认，请重新启动工作台后继续使用。' }
    }
    installing = false
    transition({ type: 'install-error', message, canForceStop: (error as { code?: string })?.code === 'PANGEA_UPDATE_BUSY' }, true)
    return { helperLaunched: false }
  }
}

async function createPortablePlan(
  imported: StagedImport, candidate: PreparedCandidate, operation: 'prepare' | 'activate'
): Promise<{ helperPath: string; planPath: string }> {
  const patch = imported.kind === 'patch'
  const version = imported.kind === 'patch' ? imported.manifest.to_version : imported.manifest.version
  const baseVersion = imported.kind === 'patch' ? imported.manifest.from_version : undefined
  // A short, exclusively created directory isolates every launch attempt. Fixed
  // filenames remain readable and retries cannot consume earlier handoff markers.
  // Keep runs directly below updates so recovery also finds these update plans.
  const updateRoot = await mkdtemp(join(app.getPath('userData'), 'updates', 'run-'))
  const helperPath = join(updateRoot, 'apply-update.ps1')
  const planPath = join(updateRoot, 'update-plan.json')
  const healthMarker = join(updateRoot, 'healthy.json')
  const resultPath = join(app.getPath('userData'), 'updates', LAST_UPDATE_RESULT)
  const helperSource = join(process.resourcesPath, 'update', 'apply-portable-update.ps1')
  await stageUpdateHelper(imported, helperSource, helperPath)
  if (!/^# PANGEA_SIDE_BY_SIDE=1\s*$/m.test((await readFile(helperPath, 'utf8')).replace(/^\uFEFF/, ''))) {
    throw new Error('升级包中的更新器不支持多版本安装，请选择新版升级包。')
  }
  await writeFile(planPath, JSON.stringify({
    schema_version: 2,
    operation,
    handoff_required: operation === 'activate',
    package_type: patch ? 'patch' : 'full',
    parent_pid: process.pid,
    allow_owned_process_cleanup: operation === 'activate',
    package_path: imported.packagePath,
    install_root: candidate.installRoot,
    active_root: candidate.activeRoot,
    candidate_id: candidate.candidateId,
    expected_generation: candidate.generation,
    executable_name: basename(process.execPath),
    expected_version: version,
    expected_base_version: baseVersion,
    package_channel: imported.manifest.channel,
    expected_size: imported.packageSize,
    expected_sha256: imported.packageSha256,
    health_marker: healthMarker,
    result_path: resultPath,
    user_data_root: app.getPath('userData'),
    startup_health_timeout_seconds: 300,
    log_path: join(updateRoot, 'apply-update.log')
  }, null, 2), 'utf8')

  return { helperPath, planPath }
}

function restoreLastUpdateFailure(): void {
  try {
    const resultPath = join(app.getPath('userData'), 'updates', LAST_UPDATE_RESULT)
    const serialized = readFileSync(resultPath, 'utf8').replace(/^\uFEFF/, '')
    const result = JSON.parse(serialized) as PortableUpdateResult
    if (
      result.schema_version !== 1
      || result.status !== 'failed'
      || typeof result.version !== 'string'
      || typeof result.message !== 'string'
    ) return
    const recovery = result.rollback === 'restored' ? '已恢复原版本。'
      : result.rollback === 'not_needed' ? '安装目录未切换，原版本仍保留。'
        : result.rollback === 'failed' ? '自动恢复未完成，请查看升级窗口中的恢复信息。' : ''
    transition({
      type: 'restore-error',
      version: result.version,
      message: `上次升级到 v${result.version} 失败：${result.message}${recovery ? `\n${recovery}` : ''}${typeof result.log_path === 'string' ? `\n升级日志：${result.log_path}` : ''}`
    }, true)
  } catch {
    // A missing result means there is no previous update outcome to report.
  }
}

export function stopUpdateManager(): void {
  if (startupTimer) clearTimeout(startupTimer)
  startupTimer = undefined
  stagingController?.abort()
}

async function clearStagedPackage(): Promise<void> {
  const root = stagedRoot
  stagedPackage = undefined
  stagedRoot = undefined
  if (root) await rm(root, { recursive: true, force: true })
}

function loadUpdateConfig(): LoadedUpdateConfig | undefined {
  try {
    const configPath = join(process.resourcesPath, 'update', 'pangea-update.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as PortableUpdateConfig
    if (config.schema_version !== 1 || config.enabled !== true || !config.public_key_file) {
      return undefined
    }
    if (basename(config.public_key_file) !== config.public_key_file) return undefined
    const publicKeyPem = readFileSync(
      join(process.resourcesPath, 'update', config.public_key_file),
      'utf8'
    )
    return { publicKeyPem }
  } catch (error) {
    console.warn('[portable-updater] package verification configuration is unavailable', error)
    return undefined
  }
}

/** Only explicit, non-secret fields are persisted; never serialize transport settings or URLs. */
function recordUpdateEvent(event: string, details: Record<string, unknown>): void {
  try {
    const logs = app.getPath('logs')
    mkdirSync(logs, { recursive: true })
    appendFileSync(join(logs, 'online-update.log'), JSON.stringify({ at: new Date().toISOString(), event, ...details }) + '\n', 'utf8')
  } catch {
    console.warn('[portable-updater] unable to persist update diagnostics')
  }
}

function transition(event: UpdateStateEvent, manualOverride?: boolean): void {
  status = reduceUpdateStatus(status, event)
  if (manualOverride !== undefined) status.manual = manualOverride
  if (event.type !== 'progress') recordUpdateEvent(event.type, {
    phase: status.phase, manual: status.manual, version: status.availableVersion, network: status.networkSummary
  })
  console.info('[portable-updater] status', status.phase, status.percent ?? '')
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('updates:status-changed', getUpdateStatus())
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
