import { spawn } from 'node:child_process'
import { selectPrecisionInputs } from './runtime/precision-selection'
import { join } from 'node:path'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { parse } from 'yaml'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  shell,
  utilityProcess,
  type IpcMainInvokeEvent,
  type MessageBoxOptions
} from 'electron'
import { extractFailureCause, HarnessRuntime, resolveShellEnvironmentAsync } from './runtime/harness-runtime'
import { extensionRoot, extensionSettings, assertExtensionOrigin } from './runtime/extension-settings'
import { launchDisclaimedUtilityProcess } from './runtime/disclaimed-utility-process'
import {
  installProfileDependenciesWithDsh,
  removeProfilePluginWithDsh
} from './runtime/profile-plugin-command'
import { clearDamagedPackageDirectories, findDamagedPackageDirectories, hasProfile } from './state/profile-repair'
import {
  clearProfileInstallMarker,
  isProfileInstallComplete,
  markProfileInstallComplete
} from './state/profile-install-marker'
import { inspectProfileConsistency } from './state/profile-consistency'
import { ensureStoreDirPinned, inspectStoreConsistency } from './state/profile-store'
import { LanMobileBridge, configuredMobilePort } from './mobile/lan-mobile-bridge'
import {
  detectPluginRecovery,
  PLUGIN_RECOVERY_EVIDENCE_TIMEOUT_MS
} from './plugin-recovery-detection'
import { isDaemonLaunch, isUserInitiatedInstance } from './launchd-guard'
import { secureWindow } from './security'
import { ensureLaunchRoot } from './state/launch-root'
import { retireBundledCodeSkill } from './state/retired-skill'
import {
  inspectPortableLaunch,
  portableTrialStatus,
  resolvePortableLayout,
  type PortableTrial
} from './state/portable-layout'
import { resolveUserDataPath } from './state/user-data-path'
import {
  listInstalledProfilePlugins,
  pruneMissingProfileBundles,
  resetPluginProfile,
  uninstallPluginFromProfile
} from './state/plugin-recovery'
import { ensureSafeModeProfile, SAFE_MODE_PROFILE } from './state/safe-mode-profile'
import { cleanupPluginOwnedComponents } from './state/plugin-component-cleanup'
import { appBundlePathFromExecutable, auditLaunchAgents } from './state/launch-agent-audit'
import {
  desktopHarnessUrl,
  isAbortedNavigationError,
  shouldLoadHarnessUrl
} from './window-navigation'
import {
  raiseWindowWithoutStealingFocus,
  type WindowFocusIntent
} from './window-raise'
import {
  checkForOnlineUpdate,
  importPortableUpdatePackage,
  handleInterruptedPortableUpdate,
  registerUpdateHandlers,
  startUpdateManager,
  stopUpdateManager
} from './update/update-manager'
import {
  createPortableHealthReporter,
  portableUpdateHealthMarker
} from './update/portable-update-health'
import { acquirePortableUpdateAdmission } from './update/portable-update-admission'
import type { RuntimeSnapshot } from '../shared/contracts'
import { resolveHarnessLocale } from './application-locale'
import { installContextMenu } from './context-menu'
import {
  isDesktopMenuCommand,
  isZoomMenuCommand,
  type DesktopMenuCommand
} from '../shared/desktop-menu'
import { buildPluginRecoveryViewModel } from './plugin-recovery-view'
import { buildSafeModeViewModel, shouldStartInSafeMode } from './safe-mode'
import { aboutDetail, bundledHarnessVersion, desktopRuntimeIdentity } from './version-info'
import { ensurePangeaWebProfile } from './state/pangea-profile'
import {
  adoptOrRefreshInitializedWorkspace,
  assertPortableTaskIndex,
  ensurePangeaWorkspace,
  hasMeaningfulPangeaData,
  pangeaEnvironment,
  pangeaProductPaths
} from './pangea-product'

type PluginRecoveryAction = 'uninstall' | 'show-log' | 'quit' | 'restart' | 'refresh' | 'safe-mode'
type SafeModeAction =
  | { type: 'uninstall'; plugins: string[] }
  | { type: 'agent' }
  | { type: 'restart' }
  | { type: 'quit' }

const PLUGIN_RECOVERY_ACTIONS = new Set<PluginRecoveryAction>([
  'uninstall',
  'show-log',
  'quit',
  'restart',
  'safe-mode'
])

let mainWindow: BrowserWindow | undefined
let mobileWindow: BrowserWindow | undefined
let runtime: HarnessRuntime
let mobileBridge: LanMobileBridge
let launchDirectory: string
let portableTrial: PortableTrial | undefined
let quitting = false
let failureRecoveryVisible = false
let harnessLaunchOperation: Promise<void> | undefined
let pluginRecoveryActionResolver: ((action: PluginRecoveryAction) => void) | undefined
let mainWindowNavigationVersion = 0
let rendererPluginFailureLogs: string[] = []
let pluginRecoveryRemovedPlugins: string[] = []
let pluginRecoveryResetTimer: ReturnType<typeof setTimeout> | undefined
let pendingFrontendPluginRecovery = false
let pendingFrontendPluginRecoveryMessage: string | undefined
let safeModeVisible = false
let safeModeManagerVisible = false
let safeModeManagerWindow: BrowserWindow | undefined
let safeModeActionResolver: ((action: SafeModeAction) => void) | undefined
const startInSafeMode = shouldStartInSafeMode(process.argv)

function appendRendererPluginFailureLog(message: string): void {
  const trimmed = message.trim()
  if (!trimmed) return
  const logLine = `[stderr] ${trimmed}`
  if (rendererPluginFailureLogs.at(-1) === logLine) return
  rendererPluginFailureLogs.push(logLine)
  rendererPluginFailureLogs = rendererPluginFailureLogs.slice(-50)
}

function queuePendingFrontendPluginRecovery(message?: string): void {
  pendingFrontendPluginRecovery = true
  if (message) pendingFrontendPluginRecoveryMessage = message
  resolvePluginRecoveryAction('refresh')
}

function takePendingFrontendPluginRecovery(): {
  pending: boolean
  message?: string
} {
  const pending = pendingFrontendPluginRecovery
  const message = pendingFrontendPluginRecoveryMessage
  pendingFrontendPluginRecovery = false
  pendingFrontendPluginRecoveryMessage = undefined
  return { pending, message }
}

function cancelPluginRecoverySessionReset(): void {
  if (pluginRecoveryResetTimer) clearTimeout(pluginRecoveryResetTimer)
  pluginRecoveryResetTimer = undefined
}

function schedulePluginRecoverySessionReset(): void {
  cancelPluginRecoverySessionReset()
  pluginRecoveryResetTimer = setTimeout(() => {
    pluginRecoveryResetTimer = undefined
    pluginRecoveryRemovedPlugins = []
  // Keep the chain alive long enough for slower Windows machines to finish
  // rendering a frontend plugin failure after the backend reports ready.
  }, 60_000)
}

function appendRendererPluginRecoveryLog(logs: readonly string[]): void {
  if (logs.length === 0) return

  try {
    const evidence = logs
      .slice(-50)
      .join('\n')
      .slice(-20_000)
      .split(/\r?\n/)
      .map((line) => `[renderer] ${line}`)
      .join('\n')
    appendFileSync(
      join(app.getPath('logs'), 'harness.log'),
      `\n[desktop] frontend plugin recovery ${new Date().toISOString()}\n${evidence}\n`,
      'utf8'
    )
  } catch (error) {
    console.warn('[desktop] failed to persist frontend plugin recovery evidence', error)
  }
}

function appendPluginRecoveryDetectionLog(plugins: readonly string[]): void {
  try {
    const result = plugins.length > 0 ? plugins.join(', ') : 'unresolved'
    appendFileSync(
      join(app.getPath('logs'), 'harness.log'),
      `[desktop] plugin recovery detection: ${result}\n`,
      'utf8'
    )
  } catch (error) {
    console.warn('[desktop] failed to persist plugin recovery detection', error)
  }
}

function isDevelopmentBuild(): boolean {
  if (!app.isPackaged) return true

  try {
    const metadata = JSON.parse(
      readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')
    ) as { dshDesktopChannel?: unknown }
    return metadata.dshDesktopChannel === 'development'
  } catch {
    return false
  }
}

const developmentBuild = isDevelopmentBuild()

function applyWindowChromeTheme(window: BrowserWindow, isDark: boolean): void {
  if (window.isDestroyed()) return
  window.setBackgroundColor(isDark ? '#141416' : '#ffffff')
}

function configureAppIdentity(): void {
  if (developmentBuild) {
    app.setName('PANGEA Desktop Dev')
  } else {
    app.setName('PANGEA Desktop')
  }

  // Keep the historical lowercase directory stable across product-name and
  // branding changes. Harness stores workspaces, sessions, credentials, and
  // custom presets below userData, so deriving this path from app.getName()
  // would make an ordinary upgrade look like a fresh installation.
  app.setPath('userData', resolveUserDataPath({
    configuredPath: process.env.PANGEA_USER_DATA_DIR,
    appDataPath: app.getPath('appData'),
    developmentBuild
  }))
}

async function configurePangeaProduct(): Promise<void> {
  if (!app.isPackaged) return
  const paths = pangeaProductPaths(process.resourcesPath)
  if (!existsSync(paths.pythonExecutable)) {
    throw new Error(`Embedded PANGEA Python runtime was not found: ${paths.pythonExecutable}`)
  }
  if (!existsSync(paths.manifestPath)) {
    throw new Error(`PANGEA component manifest was not found: ${paths.manifestPath}`)
  }
  const desktopVersion = app.getVersion()
  if (portableTrial) await assertPortableTaskIndex(join(app.getPath('userData'), 'harness'))
  const dataRoot = await ensurePangeaWorkspace(launchDirectory, paths.runtimeRoot, {
    pythonExecutable: paths.pythonExecutable,
    trial: portableTrial,
    desktopVersion
  })
  Object.assign(
    process.env,
    pangeaEnvironment(paths, launchDirectory, dataRoot, process.env, desktopVersion)
  )
}

async function syncNativeTheme(window: BrowserWindow): Promise<void> {
  if (window.isDestroyed()) return

  // The sidebar already reserves enough room for macOS traffic lights. Read
  // Harness's resolved theme before showing the window so the native surface
  // matches the first rendered frame. The transparent drag strip restores the
  // native window gesture without adding a visual titlebar or covering the
  // traffic lights and right-side header actions.
  const isDark = await window.webContents.executeJavaScript(
    `(() => {
      if (${process.platform === 'darwin'}) {
        let dragRegion = document.getElementById('dsh-desktop-drag-region')
        if (!dragRegion) {
          dragRegion = document.createElement('div')
          dragRegion.id = 'dsh-desktop-drag-region'
          dragRegion.setAttribute('aria-hidden', 'true')
          Object.assign(dragRegion.style, {
            position: 'fixed',
            zIndex: '18',
            top: '0',
            left: '80px',
            right: '220px',
            height: '24px',
            background: 'transparent',
            pointerEvents: 'auto',
            userSelect: 'none'
          })
          dragRegion.style.setProperty('-webkit-app-region', 'drag')
          document.body.appendChild(dragRegion)
        }
      }
      if (document.body.hasAttribute('data-ds-dark-theme')) {
        document.body.removeAttribute('data-ds-dark-theme')
      }
      document.documentElement.style.colorScheme = 'light'
      return false
    })()`
  )
  applyWindowChromeTheme(window, isDark)
}

function dshEntryPath(): string {
  if (app.isPackaged) {
    return join(
      process.resourcesPath,
      'app',
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'lib',
      'bin.js'
    )
  }
  return join(app.getAppPath(), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
}

function bundledNodePath(): string {
  const executable = process.platform === 'win32' ? 'node.exe' : 'node'
  return join(app.getAppPath(), 'node_modules', 'node', 'bin', executable)
}

/**
 * The packaged lock-recovery runner. The Harness-side installer stages its own
 * copy into .desktop-bin; the desktop writes shims to that same directory, so
 * it points at the same runner rather than replacing them with a plain pnpm
 * call that would silently drop the recovery.
 */
function bundledPnpmRunnerPath(): string {
  return join(
    app.getAppPath(),
    'node_modules',
    'dsh-desktop-market-installer',
    'pnpm-runner.mjs'
  )
}

function bundledPnpmEntryPath(): string {
  const root = join(app.getAppPath(), 'node_modules', 'pnpm', 'bin')
  const candidates = [join(root, 'pnpm.cjs'), join(root, 'pnpm.mjs')]
  return candidates.find((candidate) => existsSync(candidate)) ?? join(root, 'pnpm.cjs')
}

function harnessNodeEntryPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'harness-node-entry.mjs')
    : join(app.getAppPath(), 'build', 'harness-node-entry.mjs')
}

function desktopResourcePath(name: string): string {
  return app.isPackaged ? join(process.resourcesPath, name) : join(app.getAppPath(), 'build', name)
}

function desktopIconPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'icon.png')
    : join(app.getAppPath(), 'build', 'app-icon.png')
}

function dshBrandLogoPath(variant: 'light' | 'dark'): string {
  return join(
    app.getAppPath(),
    'node_modules',
    '@deepseek-ai',
    'dsh-web-frontend',
    'dist',
    `dsh-desktop-logo-${variant}.png`
  )
}

function harnessLocale(): 'en' | 'zh' {
  try {
    const settings = parse(
      readFileSync(join(app.getPath('userData'), 'harness', 'settings.yaml'), 'utf8')
    ) as { locale?: { preference?: unknown } }
    return resolveHarnessLocale(
      settings.locale?.preference,
      app.getPreferredSystemLanguages()
    )
  } catch {
    return resolveHarnessLocale(undefined, app.getPreferredSystemLanguages())
  }
}

function configureApplicationLocale(): void {
  app.commandLine.appendSwitch('lang', harnessLocale() === 'zh' ? 'zh-CN' : 'en-US')
}

function harnessThemePreference(): 'light' | 'dark' | 'system' {
  return 'light'
}

function isPluginRecoveryPage(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'file:' && parsed.pathname.endsWith('/plugin-recovery.html')
  } catch {
    return false
  }
}

function resolvePluginRecoveryAction(action: PluginRecoveryAction): void {
  const resolve = pluginRecoveryActionResolver
  pluginRecoveryActionResolver = undefined
  resolve?.(action)
}

function resolveSafeModeAction(action: SafeModeAction): void {
  const resolve = safeModeActionResolver
  safeModeActionResolver = undefined
  resolve?.(action)
}

function installPluginRecoveryNavigation(window: BrowserWindow): void {
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (!targetUrl.startsWith('dsh-recovery://')) return
    event.preventDefault()
    if (!isPluginRecoveryPage(window.webContents.getURL())) return

    try {
      const action = new URL(targetUrl).hostname as PluginRecoveryAction
      if (PLUGIN_RECOVERY_ACTIONS.has(action)) resolvePluginRecoveryAction(action)
    } catch {
      // Ignore malformed recovery actions and keep the current recovery page visible.
    }
  })
}

function createWindow(): BrowserWindow {
  const isWindows = process.platform === 'win32'
  const window = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 900,
    minHeight: 640,
    show: false,
    title: '',
    icon: desktopIconPath(),
    frame: process.platform !== 'darwin',
    ...(isWindows
      ? {
          autoHideMenuBar: true
        }
      : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141416' : '#f3f4f7',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      webSecurity: true
    }
  })
  if (process.platform === 'darwin') {
    window.setWindowButtonVisibility(true)
    window.setWindowButtonPosition({ x: 12, y: 9 })
  } else if (isWindows) {
    window.setMenuBarVisibility(false)
  }
  window.on('page-title-updated', (event) => {
    event.preventDefault()
    window.setTitle('')
  })
  window.webContents.on('console-message', (details) => {
    if (details.level !== 'error') return
    const sourceUrl = details.sourceId || window.webContents.getURL()
    if (!sourceUrl.startsWith('http://127.0.0.1:')) return
    appendRendererPluginFailureLog(details.message)
    runtime?.note(`[renderer] ${details.message}`)
  })
  installPluginRecoveryNavigation(window)
  secureWindow(window)
  installContextMenu(window, harnessLocale)
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = undefined
    resolvePluginRecoveryAction('quit')
    resolveSafeModeAction({ type: 'quit' })
  })
  if (portableTrial) window.setEnabled(false)
  mainWindow = window
  return window
}

async function openHarness(
  url: string,
  focusIntent: WindowFocusIntent = 'automatic'
): Promise<void> {
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow()
  const rendererUrl = desktopHarnessUrl(url, process.platform)
  if (shouldLoadHarnessUrl(window.webContents.getURL(), url)) {
    const navigationVersion = ++mainWindowNavigationVersion
    rendererPluginFailureLogs = []
    window.webContents.stop()
    try {
      await window.loadURL(rendererUrl)
    } catch (error) {
      if (navigationVersion !== mainWindowNavigationVersion) return
      if (isAbortedNavigationError(error)) return
      const snapshot = runtime.snapshot()
      if (snapshot.phase !== 'ready' || snapshot.url !== url) return
      throw error
    }
    if (navigationVersion !== mainWindowNavigationVersion || window.isDestroyed()) return
    // Splash/recovery pages are bootstrap states, never valid history destinations.
    window.webContents.navigationHistory.clear()
  }
  if (runtime.snapshot().url !== url || window.isDestroyed()) return
  await syncNativeTheme(window)
  raiseWindowWithoutStealingFocus(
    window,
    process.platform,
    () => app.isActive(),
    focusIntent
  )
}

async function showSplash(): Promise<void> {
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow()
  const navigationVersion = ++mainWindowNavigationVersion
  window.webContents.stop()
  await window.loadFile(desktopResourcePath('splash.html'), {
    query: { theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light' }
  })
  if (window.isDestroyed() || navigationVersion !== mainWindowNavigationVersion) return
  raiseWindowWithoutStealingFocus(window, process.platform, () => app.isActive())
}

/**
 * Clear what an earlier failed package operation left behind, then put the
 * packages back — both while Harness is stopped, the only moment either is
 * safe. A profile damaged by an older build heals on the first launch of this
 * one; an undamaged profile costs a directory scan. Failure here is not fatal:
 * the prune below still keeps the profile bootable, and Harness reports
 * whatever remains.
 */
async function repairProfilePackages(dshHome: string): Promise<void> {
  try {
    if (!hasProfile(dshHome)) return
    const removed = await clearDamagedPackageDirectories(dshHome)
    // An install that never finished leaves nothing a damage scan can see: the
    // directories it did write are real packages, and the ones it never
    // reached are simply absent. Skipping the install on "nothing damaged" is
    // what let a half-built profile stay half-built across every later launch.
    const complete = await isProfileInstallComplete(dshHome)
    if (removed.length === 0 && complete) return

    runtime.note(
      removed.length === 0
        ? '[desktop] repairing profile: the last install did not finish'
        : `[desktop] repairing profile: cleared ${removed.length} damaged package ${
            removed.length === 1 ? 'directory' : 'directories'
          }`
    )
    // Withdrawn first: whatever happens to the run below, an interrupted
    // install must not leave a marker claiming the profile is whole.
    await clearProfileInstallMarker(dshHome)
    const result = await installProfileDependenciesWithDsh({
      dshHome,
      dshEntryPath: dshEntryPath(),
      nodeExecutablePath: bundledNodePath(),
      pnpmEntryPath: bundledPnpmEntryPath(),
      pnpmRunnerPath: bundledPnpmRunnerPath()
    })
    if (result.ok) await markProfileInstallComplete(dshHome)
    runtime.note(
      result.ok
        ? '[desktop] profile repair completed'
        : `[desktop] profile repair failed: ${result.detail ?? 'unknown error'}`
    )
  } catch (error) {
    runtime.note(
      `[desktop] profile repair failed: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

/**
 * Name what the profile contradicts about itself, once the repair above has
 * had its turn. A dangling declaration does not throw — it leaves a service
 * waiting on a provider that never arrives — so without this the profile reads
 * as a slow start and the fault is found by reading logs for an afternoon.
 * Reporting only: the launch continues either way.
 */
async function reportProfileConsistency(dshHome: string): Promise<void> {
  try {
    const findings = await inspectProfileConsistency(dshHome)
    const store = await inspectStoreConsistency(dshHome)
    if (store) findings.push(store)
    for (const finding of findings) runtime.note(`[desktop] profile inconsistency: ${finding}`)
  } catch {
    // A profile that cannot be inspected is not a reason to refuse a launch.
  }
}

/**
 * Correct any LaunchAgent that would have launchd start this bundle as a
 * desktop process. Those agents steal focus and crash on every restart, and
 * the daemon guard only silences the symptom for as long as the job keeps
 * failing, so the job itself is repaired here.
 */
async function auditInstalledLaunchAgents(dshHome: string): Promise<void> {
  const appBundlePath = appBundlePathFromExecutable(process.execPath)
  if (appBundlePath === undefined) return
  try {
    const result = await auditLaunchAgents({
      dshHome,
      appBundlePath,
      log: (message) => runtime.note(message)
    })
    for (const finding of result.findings) {
      const owner = finding.owner === undefined ? '' : ` installed by ${finding.owner}`
      runtime.note(
        finding.action === 'escalated'
          ? `[desktop] ${finding.label}${owner} keeps recreating a background service that starts PANGEA Desktop; consider removing that plugin`
          : `[desktop] ${finding.action} the background service ${finding.label}${owner}`
      )
    }
    for (const failure of result.failures) runtime.note(`[desktop] launch agent audit: ${failure}`)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    runtime.note(`[desktop] launch agent audit failed: ${detail}`)
  }
}

function launchHarness(): Promise<void> {
  if (harnessLaunchOperation) return harnessLaunchOperation

  harnessLaunchOperation = (async () => {
    safeModeVisible = false
    const dshHome = join(app.getPath('userData'), 'harness')
    await showSplash()
    // The repair only holds on a stopped Harness, and a restart still has the
    // previous one running: start() stops it, but that is after the repair.
    // Stopping here is what makes the window this launch path assumes.
    await runtime.stop()
    await ensurePangeaWebProfile(dshHome)
    // Before anything else runs pnpm: a store the profile does not pin makes
    // every package operation fail, repairs included.
    const pinned = await ensureStoreDirPinned(dshHome).catch(() => undefined)
    if (pinned) runtime.note(`[desktop] pinned the profile's pnpm store: ${pinned}`)
    if (portableTrial) {
      if ((await findDamagedPackageDirectories(dshHome)).length) {
        throw new Error('工作台插件需要修复，本次升级未修改插件目录。')
      }
    } else {
      await repairProfilePackages(dshHome)
      await pruneMissingProfileBundles(dshHome).catch(() => false)
    }
    await reportProfileConsistency(dshHome)
    await auditInstalledLaunchAgents(dshHome)
    await runtime.start(launchDirectory)
  })().finally(() => {
    harnessLaunchOperation = undefined
  })
  return harnessLaunchOperation
}

function launchSafeHarness(): Promise<void> {
  if (harnessLaunchOperation) return harnessLaunchOperation

  harnessLaunchOperation = (async () => {
    safeModeVisible = true
    const dshHome = join(app.getPath('userData'), 'harness')
    await showSplash()
    await runtime.stop()
    await ensureSafeModeProfile(dshHome)
    runtime.note('[desktop] safe mode: third-party web profile bundles are blocked')
    await runtime.start(launchDirectory, SAFE_MODE_PROFILE)
    if (runtime.snapshot().phase === 'ready') {
      void mobileBridge.start().catch(showUnexpectedError)
    }
  })().finally(() => {
    harnessLaunchOperation = undefined
  })
  return harnessLaunchOperation
}

function restartHarness(): Promise<void> {
  if (failureRecoveryVisible) resolvePluginRecoveryAction('restart')
  if (safeModeVisible) {
    resolveSafeModeAction({ type: 'agent' })
    return launchSafeHarness()
  }
  return launchHarness()
}

function registerHarnessHandlers(onProductWorkspaceReady: () => void): void {
  const extensions = extensionSettings({
    root: extensionRoot(app.getPath('userData')),
    workspace: launchDirectory,
    localSkills: process.env.PANGEA_LOCAL_SKILLS_ROOT,
    environment: resolveShellEnvironmentAsync,
    async pickDirectory() {
      const result = await dialog.showOpenDialog(mainWindow!, {
        title: '选择包含 SKILL.md 的技能文件夹', properties: ['openDirectory']
      })
      return result.canceled ? undefined : result.filePaths[0]
    },
    async confirm(server, test) {
      const scopes = [server.analysis && '分析执行器', server.assistant && '讨论助手'].filter(Boolean)
      const ssh = server.transport === 'ssh'
      const detail = ssh ? [
        '所选环境 ID 为 ' + server.environmentId + '。',
        scopes.join('、') + '可使用环境管理中保存的账号，在已配置的主机或阵列上执行 SSH 命令。',
        '命令可能改变设备状态。更换环境后需要重新启用，真机核验独立运行。'
      ] : [
        server.transport === 'stdio' ? '将以当前用户身份运行以下程序。' : '将连接以下 MCP 服务。',
        server.transport === 'stdio' ? JSON.stringify([server.command, ...(server.args ?? [])]) : server.url,
        ...Object.entries(server.env ?? server.headers ?? {}).map(([key, value]) => key + ' = ' + value),
        test ? '本次只请求工具列表，不调用业务工具。' : '允许使用此服务的范围为' + scopes.join('、') + '。',
        '请确认你信任此服务及其来源。'
      ]
      const result = await dialog.showMessageBox(mainWindow!, {
        type: 'warning', title: 'MCP 服务', message: ssh ? '启用内置 SSH MCP？' : (test ? '测试连接 ' : '允许使用 ') + server.name + '？',
        detail: detail.join('\n'), buttons: ['取消', test ? '测试连接' : '允许'], defaultId: 0, cancelId: 0, noLink: true
      })
      if (result.response !== 1) throw new Error('已取消 MCP 操作。')
    }
  })
  for (const key of ['list', 'read', 'change', 'test'] as const) {
    const channel = 'pangea:extensions:' + key
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, argument) => {
      assertTrustedMainWindowEvent(event)
      const state = runtime.snapshot()
      assertExtensionOrigin(event.senderFrame!.url, state.phase === 'ready' && !safeModeVisible ? state.url : undefined)
      return extensions[key](argument)
    })
  }

  ipcMain.removeHandler('pangea:product-workspace')
  ipcMain.handle('pangea:product-workspace', (event) => {
    assertTrustedMainWindowEvent(event)
    return launchDirectory
  })
  ipcMain.removeHandler('pangea:product-workspace-ready')
  ipcMain.handle('pangea:product-workspace-ready', (event) => {
    assertTrustedMainWindowEvent(event)
    runtime?.note(`[desktop] product workspace ready: ${launchDirectory}`)
    onProductWorkspaceReady()
    return { ok: true }
  })

  ipcMain.removeHandler('harness:restart')
  ipcMain.handle('harness:restart', async (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('Harness restart is only available from the PANGEA Desktop window.')
    }
    if (portableTrial || runtime.snapshot().phase !== 'ready') {
      throw new Error('Harness is not ready to restart.')
    }

    await restartHarness()
    return { ok: runtime.snapshot().phase === 'ready' }
  })

  ipcMain.removeHandler('desktop-menu:execute')
  ipcMain.handle('desktop-menu:execute', async (event, command: unknown) => {
    assertTrustedDesktopMenuEvent(event)
    if (portableTrial) throw new Error('请等待升级完成再操作。')
    if (!isDesktopMenuCommand(command)) {
      throw new Error('Unknown PANGEA Desktop menu command.')
    }
    const zoomFactor = await executeDesktopMenuCommand(command)
    return zoomFactor === undefined ? { ok: true } : { ok: true, zoomFactor }
  })

  ipcMain.removeHandler('desktop-menu:get-zoom-factor')
  ipcMain.handle('desktop-menu:get-zoom-factor', (event) => {
    assertTrustedDesktopMenuEvent(event)
    return { zoomFactor: mainWindow?.webContents.getZoomFactor() ?? 1 }
  })

  ipcMain.removeHandler('desktop-titlebar:set-theme')
  ipcMain.handle('desktop-titlebar:set-theme', (event, isDark: unknown) => {
    assertTrustedMainWindowEvent(event)
    if (typeof isDark !== 'boolean') {
      throw new Error('The PANGEA Desktop titlebar theme must be a boolean.')
    }
    if (process.platform === 'win32' && mainWindow) {
      applyWindowChromeTheme(mainWindow, false)
    }
    return { ok: true }
  })
}

function assertTrustedDesktopMenuEvent(event: IpcMainInvokeEvent): void {
  assertTrustedMainWindowEvent(event)
}

function assertTrustedMainWindowEvent(event: IpcMainInvokeEvent): void {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== mainWindow.webContents.mainFrame
  ) {
    throw new Error('This action is only available from the main PANGEA Desktop window.')
  }
}

function assertTrustedSafeModeManagerEvent(event: IpcMainInvokeEvent): void {
  if (
    !safeModeManagerWindow ||
    safeModeManagerWindow.isDestroyed() ||
    event.sender !== safeModeManagerWindow.webContents ||
    event.senderFrame !== safeModeManagerWindow.webContents.mainFrame
  ) {
    throw new Error('This action is only available from the Safe Mode manager.')
  }
}

async function showAbout(window: BrowserWindow): Promise<void> {
  const locale = harnessLocale()
  await dialog.showMessageBox(window, {
    type: 'info',
    title: 'PANGEA Desktop',
    message: locale === 'zh' ? '关于 PANGEA Desktop' : 'About PANGEA Desktop',
    detail: aboutDetail(
      app.getVersion(),
      bundledHarnessVersion(app.getAppPath()),
      locale
    ),
    buttons: [locale === 'zh' ? '关闭' : 'Close'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
}

async function executeDesktopMenuCommand(command: DesktopMenuCommand): Promise<number | undefined> {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  const contents = window.webContents

  switch (command) {
    case 'check-for-updates':
      await checkForOnlineUpdate(true)
      return
    case 'import-update-package':
      await importPortableUpdatePackage()
      break
    case 'connect-phone':
      await showMobilePairing()
      break
    case 'restart-harness':
      await restartHarness()
      break
    case 'safe-mode':
      void showSafeMode().catch(showUnexpectedError)
      break
    case 'show-harness-log':
      shell.showItemInFolder(join(app.getPath('logs'), 'harness.log'))
      break
    case 'undo':
      contents.undo()
      break
    case 'redo':
      contents.redo()
      break
    case 'cut':
      contents.cut()
      break
    case 'copy':
      contents.copy()
      break
    case 'paste':
      contents.paste()
      break
    case 'select-all':
      contents.selectAll()
      break
    case 'reload':
      contents.reload()
      break
    case 'toggle-devtools':
      contents.toggleDevTools()
      break
    case 'zoom-reset':
      contents.setZoomLevel(0)
      break
    case 'zoom-in':
      contents.setZoomLevel(Math.min(3, contents.getZoomLevel() + 0.5))
      break
    case 'zoom-out':
      contents.setZoomLevel(Math.max(-3, contents.getZoomLevel() - 0.5))
      break
    case 'toggle-fullscreen':
      window.setFullScreen(!window.isFullScreen())
      break
    case 'about':
      await showAbout(window)
      break
    case 'quit':
      app.quit()
      break
  }

  return isZoomMenuCommand(command) ? contents.getZoomFactor() : undefined
}

async function waitForPluginRecoveryAction(options: {
  snapshot: RuntimeSnapshot
  plugins: readonly string[]
  removedPlugins: readonly string[]
  notice?: string
}): Promise<PluginRecoveryAction> {
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow()
  const state = buildPluginRecoveryViewModel({
    ...options,
    locale: harnessLocale()
  })
  const actionPromise = new Promise<PluginRecoveryAction>((resolve) => {
    pluginRecoveryActionResolver = resolve
  })
  const navigationVersion = ++mainWindowNavigationVersion
  window.webContents.stop()

  try {
    await window.loadFile(desktopResourcePath('plugin-recovery.html'), {
      query: {
        state: JSON.stringify(state),
        icon: app.isPackaged ? 'icon.png' : 'app-icon.png',
        theme: harnessThemePreference()
      }
    })
  } catch (error) {
    pluginRecoveryActionResolver = undefined
    throw error
  }

  if (window.isDestroyed() || navigationVersion !== mainWindowNavigationVersion) return 'quit'
  raiseWindowWithoutStealingFocus(window, process.platform, () => app.isActive())
  return actionPromise
}

function showUnexpectedError(error: unknown): void {
  if (portableTrial) {
    console.error('[desktop] candidate failed', error)
    if (!quitting) app.quit()
    return
  }
  const message = error instanceof Error ? error.stack ?? error.message : String(error)
  console.error('[pangea-desktop] Unexpected error:', message)
  dialog.showErrorBox('PANGEA Desktop encountered an error', message)
}

async function showPluginRecovery(options?: {
  message?: string
  logs?: readonly string[]
  followRendererLogs?: boolean
}): Promise<void> {
  if (failureRecoveryVisible || quitting) return
  if (portableTrial) {
    const reason = `[desktop] candidate failed: ${options?.message || '工作台插件需要修复。'}`
    runtime.note(reason)
    console.error(reason)
    app.quit()
    return
  }
  failureRecoveryVisible = true

  const dshHome = join(app.getPath('userData'), 'harness')
  const isChinese = harnessLocale() === 'zh'
  cancelPluginRecoverySessionReset()
  const removedPlugins = pluginRecoveryRemovedPlugins
  let notice: string | undefined
  let recoveryMessage = options?.message
  let recoveryLogs = options?.logs
  let followRendererLogs = options?.followRendererLogs === true
  let waitForRendererEvidence = followRendererLogs

  const applyPendingFrontendEvidence = (): boolean => {
    const pending = takePendingFrontendPluginRecovery()
    if (!pending.pending) return false
    recoveryMessage = pending.message ?? recoveryMessage
    recoveryLogs = [...rendererPluginFailureLogs]
    followRendererLogs = true
    waitForRendererEvidence = false
    return true
  }

  try {
    while (!quitting) {
      const snapshot = runtime.snapshot()
      const message = recoveryMessage ?? snapshot.message
      const detection = await detectPluginRecovery({
        dshHome,
        initialLogs: recoveryLogs ?? snapshot.logs,
        readLatestLogs: followRendererLogs ? () => rendererPluginFailureLogs : undefined,
        excludedPlugins: removedPlugins,
        slotProviderNodeModulesPaths: [join(app.getAppPath(), 'node_modules')],
        timeoutMs: waitForRendererEvidence ? PLUGIN_RECOVERY_EVIDENCE_TIMEOUT_MS : 0
      })
      appendPluginRecoveryDetectionLog(detection.plugins)
      waitForRendererEvidence = false
      if (applyPendingFrontendEvidence()) continue
      const action = await waitForPluginRecoveryAction({
        snapshot: {
          ...snapshot,
          message: message || snapshot.message,
          logs: detection.logs
        },
        plugins: detection.plugins,
        removedPlugins,
        notice
      })
      notice = undefined

      if (action === 'refresh') {
        applyPendingFrontendEvidence()
        continue
      } else if (action === 'uninstall' && detection.plugins.length > 0) {
        const failedPlugins: string[] = []
        for (const plugin of detection.plugins) {
          const removed = await removeProfilePluginCompletely(
            dshHome,
            plugin,
            await resolveShellEnvironmentAsync(),
            'plugin-recovery'
          )
          if (removed) {
            if (!removedPlugins.includes(plugin)) removedPlugins.push(plugin)
          } else {
            failedPlugins.push(plugin)
          }
        }

        if (failedPlugins.length === detection.plugins.length) {
          notice = isChinese
            ? '未能修改插件配置。请打开 Harness 日志查看详情，或选择其他恢复方式。'
            : 'The plugin profile could not be updated. Open the Harness log for details or choose another recovery option.'
          continue
        }
        if (failedPlugins.length > 0) {
          notice = isChinese
            ? `以下插件未能移除：${failedPlugins.join('、')}`
            : `These plugins could not be removed: ${failedPlugins.join(', ')}`
        }
        await launchHarness()
        if (applyPendingFrontendEvidence()) continue
        if (runtime.snapshot().phase === 'ready') {
          schedulePluginRecoverySessionReset()
          return
        }
        continue
      } else if (action === 'restart') {
        await (safeModeVisible ? launchSafeHarness() : launchHarness())
        if (applyPendingFrontendEvidence()) continue
        if (runtime.snapshot().phase === 'ready') {
          schedulePluginRecoverySessionReset()
          return
        }
        continue
      } else if (action === 'show-log') {
        shell.showItemInFolder(join(app.getPath('logs'), 'harness.log'))
        continue
      } else if (action === 'safe-mode') {
        takePendingFrontendPluginRecovery()
        queueMicrotask(() => void showSafeMode().catch(showUnexpectedError))
        return
      } else {
        app.quit()
        return
      }
    }
  } catch (error) {
    showUnexpectedError(error)
  } finally {
    failureRecoveryVisible = false
    const pending = takePendingFrontendPluginRecovery()
    if (pending.pending && !quitting) {
      queueMicrotask(() => {
        void showPluginRecovery({
          message: pending.message,
          logs: [...rendererPluginFailureLogs],
          followRendererLogs: true
        })
      })
    }
  }
}

async function showRuntimeFailure(snapshot: RuntimeSnapshot): Promise<void> {
  await showPluginRecovery({ message: snapshot.message, logs: snapshot.logs })
}

async function waitForSafeModeAction(options: {
  plugins: readonly string[]
  notice?: string
  noticeTone?: 'success' | 'error'
}): Promise<SafeModeAction> {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow()
  const window = safeModeManagerWindow && !safeModeManagerWindow.isDestroyed()
    ? safeModeManagerWindow
    : (() => {
        const bounds = parent.getBounds()
        const manager = new BrowserWindow({
          parent,
          modal: true,
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          minWidth: 640,
          minHeight: 520,
          show: false,
          frame: false,
          transparent: true,
          backgroundColor: '#00000000',
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            preload: join(import.meta.dirname, '../preload/index.cjs'),
            sandbox: true,
            webSecurity: true
          }
        })
        secureWindow(manager)
        manager.on('closed', () => {
          if (safeModeManagerWindow === manager) safeModeManagerWindow = undefined
          resolveSafeModeAction({ type: 'agent' })
        })
        safeModeManagerWindow = manager
        return manager
      })()
  const model = buildSafeModeViewModel({
    locale: harnessLocale(),
    plugins: options.plugins,
    notice: options.notice,
    noticeTone: options.noticeTone
  })
  const actionPromise = new Promise<SafeModeAction>((resolve) => {
    safeModeActionResolver = resolve
  })
  window.webContents.stop()
  try {
    await window.loadFile(desktopResourcePath('safe-mode.html'), {
      query: {
        state: JSON.stringify(model),
        icon: app.isPackaged ? 'icon.png' : 'app-icon.png',
        theme: harnessThemePreference()
      }
    })
  } catch (error) {
    safeModeActionResolver = undefined
    throw error
  }
  if (window.isDestroyed()) {
    return { type: 'quit' }
  }
  raiseWindowWithoutStealingFocus(window, process.platform, () => app.isActive())
  return actionPromise
}

async function removeSafeModePlugin(dshHome: string, pluginName: string): Promise<boolean> {
  return removeProfilePluginCompletely(
    dshHome,
    pluginName,
    process.env,
    'safe-mode'
  )
}

async function removeProfilePluginCompletely(
  dshHome: string,
  pluginName: string,
  environment: NodeJS.ProcessEnv,
  logPrefix: string
): Promise<boolean> {
  const cleanup = await cleanupPluginOwnedComponents({
    dshHome,
    pluginName,
    log: (message) => runtime.note(`[${logPrefix}] ${message}`)
  })
  if (!cleanup.ok) {
    for (const failure of cleanup.failures) {
      runtime.note(`[${logPrefix}] failed to clean components for ${pluginName}: ${failure}`)
    }
    return false
  }

  const removed = await uninstallPluginFromProfile(dshHome, pluginName, async (name) => {
    const result = await removeProfilePluginWithDsh(
      {
        dshHome,
        dshEntryPath: dshEntryPath(),
        nodeExecutablePath: bundledNodePath(),
        pnpmEntryPath: bundledPnpmEntryPath(),
        pnpmRunnerPath: bundledPnpmRunnerPath(),
        environment
      },
      name
    )
    if (!result.ok) {
      runtime.note(`[${logPrefix}] failed to remove ${name}: ${result.detail ?? 'unknown error'}`)
    }
    return result.ok
  })
  // Both recovery paths pass an exact configured root bundle. The fallback
  // must not widen that ownership to similarly-named or same-scope siblings.
  if (removed || await resetPluginProfile(dshHome, pluginName, false)) return true
  // A package command can finish the profile edit but fail its own final
  // verification (for example after a lockfile cleanup). Treat the observable
  // profile state as authoritative instead of reporting a false failure.
  return !(await listInstalledProfilePlugins(dshHome)).includes(pluginName)
}

async function showSafeMode(): Promise<void> {
  if (quitting) return
  if (failureRecoveryVisible) {
    resolvePluginRecoveryAction('safe-mode')
    return
  }
  if (safeModeVisible) {
    await launchSafeHarness()
    return
  }
  await launchSafeHarness()
}

async function showSafeModeManager(): Promise<void> {
  if (!safeModeVisible || safeModeManagerVisible || quitting) return
  safeModeManagerVisible = true
  const dshHome = join(app.getPath('userData'), 'harness')
  const isChinese = harnessLocale() === 'zh'
  let notice: string | undefined
  let noticeTone: 'success' | 'error' | undefined

  try {
    while (!quitting) {
      const installed = await listInstalledProfilePlugins(dshHome)
      const action = await waitForSafeModeAction({ plugins: installed, notice, noticeTone })
      notice = undefined
      noticeTone = undefined

      if (action.type === 'quit') {
        app.quit()
        return
      }
      if (action.type === 'agent') {
        const snapshot = runtime.snapshot()
        if (snapshot.phase === 'ready' && snapshot.url) await openHarness(snapshot.url)
        return
      }
      if (action.type === 'restart') {
        await launchHarness()
        void mobileBridge.start().catch(showUnexpectedError)
        return
      }

      const installedSet = new Set(installed)
      const selected = [...new Set(action.plugins)].filter((plugin) => installedSet.has(plugin))
      if (selected.length === 0) {
        notice = isChinese ? '请选择要卸载的插件。' : 'Select at least one plugin to remove.'
        noticeTone = 'error'
        continue
      }

      const failed: string[] = []
      for (const plugin of selected) {
        if (!(await removeSafeModePlugin(dshHome, plugin))) failed.push(plugin)
      }
      notice = failed.length === 0
        ? isChinese
          ? `成功卸载 ${selected.length} 个插件。`
          : `Successfully removed ${selected.length} plugin${selected.length === 1 ? '' : 's'}.`
        : isChinese
          ? `以下插件未能卸载：${failed.join('、')}`
          : `These plugins could not be removed: ${failed.join(', ')}`
      noticeTone = failed.length === 0 ? 'success' : 'error'
    }
  } finally {
    safeModeActionResolver = undefined
    safeModeManagerVisible = false
    const window = safeModeManagerWindow
    safeModeManagerWindow = undefined
    if (window && !window.isDestroyed()) window.close()
  }
}

function installMenu(): void {
  const isChinese = harnessLocale() === 'zh'
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin'
      ? [
          {
            label: app.name,
            submenu: [
              {
                label: isChinese ? '关于 PANGEA Desktop' : 'About PANGEA Desktop',
                click: () => {
                  if (mainWindow && !mainWindow.isDestroyed()) {
                    void showAbout(mainWindow).catch(showUnexpectedError)
                  }
                }
              },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const }
            ]
          }
        ]
      : []),
    {
      label: 'Harness',
      submenu: [
        ...(process.platform === 'win32'
          ? [
              {
                label: isChinese ? '检查在线更新…' : 'Check for Updates…',
                accelerator: 'CmdOrCtrl+Shift+U',
                click: () => void checkForOnlineUpdate(true).catch(showUnexpectedError)
              },
              {
                label: isChinese ? '导入升级包…' : 'Import Update Package…',
                accelerator: 'CmdOrCtrl+U',
                click: () => void importPortableUpdatePackage().catch(showUnexpectedError)
              },
              { type: 'separator' as const }
            ]
          : []),
        {
          label: isChinese ? '连接手机…' : 'Connect Phone…',
          accelerator: 'CmdOrCtrl+Shift+M',
          click: () => void showMobilePairing().catch(showUnexpectedError)
        },
        { type: 'separator' },
        {
          label: isChinese ? '重启 Harness' : 'Restart Harness',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => void restartHarness().catch(showUnexpectedError)
        },
        {
          label: isChinese ? '以安全模式重启…' : 'Restart as Safe Mode…',
          click: () => void showSafeMode().catch(showUnexpectedError)
        },
        {
          label: isChinese ? '查看 Harness 日志' : 'Show Harness Log',
          click: () => shell.showItemInFolder(join(app.getPath('logs'), 'harness.log'))
        },
        ...(process.platform === 'darwin'
          ? []
          : [{ type: 'separator' as const }, { role: 'quit' as const }])
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }] }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setMenuBarVisibility(false)
  }
}

async function showMobilePairing(): Promise<void> {
  if (portableTrial) return
  if (runtime.snapshot().phase !== 'ready') {
    const options: MessageBoxOptions = {
      type: 'info',
      message: 'Harness is still starting.',
      detail: 'Wait until PANGEA Desktop is ready, then connect your phone again.',
      buttons: ['OK']
    }
    await (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options))
    return
  }

  let snapshot = await mobileBridge.start()
  if (!snapshot.desktopUrl) {
    await mobileBridge.stop()
    const options: MessageBoxOptions = {
      type: 'warning',
      message: 'Failed to start mobile bridge.',
      detail: 'Please try again.',
      buttons: ['OK']
    }
    await (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options))
    return
  }

  if (!snapshot.pairingUrl && !snapshot.tunnelActive) {
    snapshot = await mobileBridge.toggleTunnel(true)
  }

  if (mobileWindow && !mobileWindow.isDestroyed()) mobileWindow.destroy()
  nativeTheme.themeSource = harnessThemePreference()
  mobileWindow = new BrowserWindow({
    width: 560,
    height: 720,
    minWidth: 420,
    minHeight: 560,
    title: harnessLocale() === 'zh' ? '连接移动设备' : 'Connect Mobile Device',
    icon: desktopIconPath(),
    parent: mainWindow,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141416' : '#ffffff',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  })
  secureWindow(mobileWindow)
  mobileWindow.on('closed', () => {
    mobileWindow = undefined
  })
  if (!snapshot.desktopUrl) return
  await mobileWindow.loadURL(snapshot.desktopUrl)
  mobileWindow.show()
  mobileWindow.focus()
}

function allowPortableLaunch(): boolean {
  if (!app.isPackaged || process.platform !== 'win32') return true
  try {
    const marker = portableUpdateHealthMarker(process.argv, app.getPath('userData'))
    const launch = inspectPortableLaunch(resolvePortableLayout(), app.getVersion(), marker)
    if (launch.kind === 'redirect') {
      app.relaunch({
        execPath: launch.executable,
        args: process.argv.slice(1).filter(arg => !arg.startsWith('--pangea-update-health='))
      })
      return false
    }
    if (launch.kind === 'trial') {
      if (startInSafeMode) return false
      portableTrial = launch.trial
    }
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (process.argv.some(arg => arg.startsWith('--pangea-update-health='))) console.error('[desktop] candidate failed', message)
    else dialog.showErrorBox('PANGEA Desktop', message)
    return false
  }
}

function waitForPublication(trial: PortableTrial): Promise<boolean> {
  return new Promise(resolve => {
    let retries = 0
    const timer = setInterval(() => {
      try {
        const status = portableTrialStatus(trial)
        retries = 0
        if (status === 'pending' && !quitting) return
        if (status === 'committed' && !quitting) {
          clearInterval(timer)
          resolve(true)
          return
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!quitting && code && ['EBUSY', 'EPERM', 'EACCES'].includes(code) && retries++ < 8) return
        console.error('[desktop] cannot confirm version switch', error)
      }
      clearInterval(timer)
      resolve(false)
      if (!quitting) app.quit()
    }, 250)
    timer.unref()
  })
}

async function bootstrap(): Promise<void> {
  if (process.platform === 'darwin') app.dock?.setIcon(desktopIconPath())
  const updateHealthMarker = portableUpdateHealthMarker(process.argv, app.getPath('userData'))
  if (await handleInterruptedPortableUpdate(updateHealthMarker, portableTrial)) return
  const publication = portableTrial && waitForPublication(portableTrial)
  launchDirectory = await ensureLaunchRoot(app.getPath('userData'))
  await configurePangeaProduct()
  process.env.PANGEA_DESKTOP_PROVENANCE = JSON.stringify(desktopRuntimeIdentity(app.getAppPath(), app.getVersion()))
  registerUpdateHandlers()
  nativeTheme.themeSource = harnessThemePreference()
  createWindow()
  const writeUpdateHealth = createPortableHealthReporter(updateHealthMarker, app.getVersion())
  const reportUpdateHealth = (): void => {
    void writeUpdateHealth().catch((error) => {
      console.warn('[portable-updater] failed to report product readiness', error)
    })
  }
  runtime = new HarnessRuntime({
    dshEntryPath: dshEntryPath(),
    nodeExecutablePath: bundledNodePath(),
    nodeEntryPath: harnessNodeEntryPath(),
    dshPatchPath: desktopResourcePath('dsh-desktop.patch.yml'),
    dshHome: join(app.getPath('userData'), 'harness'),
    logPath: join(app.getPath('logs'), 'harness.log'),
    launchProcess: (executablePath, args, options) =>
      process.platform === 'darwin'
        ? launchDisclaimedUtilityProcess(utilityProcess, args, options, {
            disclaim: !developmentBuild
          })
        : spawn(executablePath, args, {
            ...options,
            // The shell environment is cached across Harness restarts.
            // Never let an old trial's gate reach an unrelated process.
            env: {
              ...options.env,
              PANGEA_TRIAL_TRANSACTION: portableTrial?.transactionPath,
              PANGEA_TRIAL_ID: portableTrial?.id,
              PANGEA_TRIAL_CANDIDATE: portableTrial?.candidateId,
              PANGEA_TRIAL_VERSION: portableTrial?.version,
              PANGEA_TRIAL_GENERATION: portableTrial?.generation.toString(),
              PANGEA_TRIAL_MANIFEST: portableTrial?.manifestSha256
            }
          }),
    onChanged: (snapshot) => {
      if (snapshot.phase === 'ready' && snapshot.url) {
        void openHarness(snapshot.url).catch(showUnexpectedError)
      } else if (snapshot.phase === 'failed') {
        void showRuntimeFailure(snapshot)
      }
    }
  })
  registerHarnessHandlers(reportUpdateHealth)
  mobileBridge = new LanMobileBridge({
    harnessUrl: () => runtime.snapshot().url,
    locale: harnessLocale,
    brandLogoPaths: {
      light: dshBrandLogoPath('light'),
      dark: dshBrandLogoPath('dark')
    },
    appIconPath: desktopIconPath(),
    cloudflaredCacheDir: join(app.getPath('userData'), 'bin'),
    port: configuredMobilePort(process.env.PANGEA_MOBILE_PORT, developmentBuild ? 43128 : 43127),
    onReconnectRequested: () => {
      void showMobilePairing().catch(showUnexpectedError)
    }
  })
  if (!startInSafeMode && !portableTrial) void mobileBridge.start().catch(showUnexpectedError)
  ipcMain.handle('directory-picker:open', async (event, options?: unknown) => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame
    ) {
      throw new Error('Directory picker requests are only allowed from the main Harness window')
    }

    if (portableTrial) throw new Error('请等待升级完成再选择目录。')
    const purpose = options && typeof options === 'object' && 'purpose' in options
      ? (options as { purpose?: unknown }).purpose
      : undefined
    if (purpose === 'precision') {
      const owner = mainWindow
      const { response: permission } = await dialog.showMessageBox(owner, {
        type: 'info', title: 'OpenCode 精准学习', message: '允许 OpenCode 阅读选定工程与完整 Topo？',
        detail: '模型为 ' + (process.env.PANGEA_PRECISION_MODEL || '本机 OpenCode 默认模型') +
          '。学习时不脱敏，所选模型可读取各类文件和原始拓扑，可能包含账号、密码和 IP。请确认模型获准处理这些资料。提交到团队前再检查，运行原脚本会另行确认。',
        buttons: ['取消', '选择已获授权的工程'], defaultId: 0, cancelId: 0, noLink: true
      })
      if (permission !== 1) return null
      return selectPrecisionInputs(join(app.getPath('userData'), 'knowledge'), async (title, file, defaultPath) => {
        const result = await dialog.showOpenDialog(owner, {
          title, defaultPath, properties: [file ? 'openFile' : 'openDirectory']
        })
        return result.canceled ? undefined : result.filePaths[0]
      }, async project => {
        const { response } = await dialog.showMessageBox(owner, {
          type: 'warning', title: '未选择原脚本对照文件',
          message: '是否在当前电脑上运行原脚本进行离线对照？',
          detail: project + '\n\n自动对照会生成样本，并用 Python 子进程运行所选工程的用例，替换识别出的发送函数。其他初始化和文件操作仍可运行。子进程没有系统级沙箱，仅在无设备访问权限的隔离环境中运行已审查的可信工程。',
          buttons: ['只生成阅读稿', '运行可信工程并对照', '取消'], defaultId: 0, cancelId: 2, noLink: true
        })
        return response === 2 ? null : response === 1
      })
    }
    const coveragePicker = purpose === 'coverage'
    const dtsFilePicker = purpose === 'dts-file'
    const repositoryPicker = purpose === 'repository'
    const filePicker = coveragePicker || dtsFilePicker
    const result = await dialog.showOpenDialog(mainWindow, {
      title: harnessLocale() === 'zh'
        ? coveragePicker ? '选择覆盖率文件' : dtsFilePicker ? '选择 DTS 离线文件' : repositoryPicker ? '选择源码仓库目录' : '选择工作区目录'
        : coveragePicker ? 'Select Coverage File' : dtsFilePicker ? 'Select Offline DTS File' : repositoryPicker ? 'Select Source Repository' : 'Select Workspace Directory',
      properties: filePicker ? ['openFile'] : ['openDirectory'],
      ...(coveragePicker
        ? { filters: [{ name: 'Coverage', extensions: ['json', 'csv', 'xlsx'] }] }
        : dtsFilePicker
          ? { filters: [{ name: 'DTS Offline Files', extensions: ['xlsx', 'csv', 'json', 'md', 'txt', 'diff', 'patch'] }] }
          : {})
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  ipcMain.handle('mobile:open-pairing', () => showMobilePairing())
  ipcMain.handle('mobile:status', () => ({ connected: mobileBridge.snapshot().connected }))
  ipcMain.handle('harness:show-log', () => {
    shell.showItemInFolder(join(app.getPath('logs'), 'harness.log'))
  })
  ipcMain.removeHandler('harness:open-recovery')
  ipcMain.handle('harness:open-recovery', async (event, frontendErrorMessage?: unknown) => {
    assertTrustedMainWindowEvent(event)
    const message = typeof frontendErrorMessage === 'string' ? frontendErrorMessage : undefined
    if (message) appendRendererPluginFailureLog(message)
    const logs = [...rendererPluginFailureLogs]
    appendRendererPluginRecoveryLog(logs)
    if (failureRecoveryVisible) {
      queuePendingFrontendPluginRecovery(message)
      return { ok: true }
    }
    void showPluginRecovery({ message, logs, followRendererLogs: true })
    return { ok: true }
  })
  ipcMain.removeHandler('recovery:action')
  ipcMain.handle('recovery:action', (event, action: unknown) => {
    assertTrustedMainWindowEvent(event)
    if (typeof action === 'string' && PLUGIN_RECOVERY_ACTIONS.has(action as PluginRecoveryAction)) {
      resolvePluginRecoveryAction(action as PluginRecoveryAction)
      return { ok: true }
    }
    return { ok: false }
  })
  ipcMain.removeHandler('safe-mode:action')
  ipcMain.handle('safe-mode:action', (event, action: unknown, plugins: unknown) => {
    assertTrustedSafeModeManagerEvent(event)
    if (
      !safeModeVisible ||
      !safeModeManagerVisible ||
      (action !== 'uninstall' && action !== 'agent' && action !== 'restart' && action !== 'quit')
    ) {
      return { ok: false }
    }
    if (action === 'uninstall') {
      if (!Array.isArray(plugins) || !plugins.every((plugin) => typeof plugin === 'string')) {
        return { ok: false }
      }
      resolveSafeModeAction({ type: 'uninstall', plugins })
    } else {
      resolveSafeModeAction({ type: action })
    }
    return { ok: true }
  })
  ipcMain.removeHandler('safe-mode:status')
  ipcMain.handle('safe-mode:status', (event) => {
    assertTrustedMainWindowEvent(event)
    return { active: safeModeVisible, locale: harnessLocale() }
  })
  ipcMain.removeHandler('safe-mode:manage')
  ipcMain.handle('safe-mode:manage', (event) => {
    assertTrustedMainWindowEvent(event)
    if (!safeModeVisible) return { ok: false }
    void showSafeModeManager().catch(showUnexpectedError)
    return { ok: true }
  })
  ipcMain.removeHandler('safe-mode:exit')
  ipcMain.handle('safe-mode:exit', (event) => {
    assertTrustedMainWindowEvent(event)
    if (!safeModeVisible) return { ok: false }
    resolveSafeModeAction({ type: 'agent' })
    void launchHarness().then(() => mobileBridge.start()).catch(showUnexpectedError)
    return { ok: true }
  })
  ipcMain.removeHandler('harness:reset-plugins')
  ipcMain.handle('harness:reset-plugins', async (event, pluginName?: unknown) => {
    assertTrustedMainWindowEvent(event)
    if (pluginName !== undefined && typeof pluginName !== 'string') {
      throw new Error('The failing plugin name must be a string.')
    }
    const dshHome = join(app.getPath('userData'), 'harness')
    if (portableTrial) throw new Error('升级试启期间不能重置插件。')
    await resetPluginProfile(dshHome, pluginName)
    await launchHarness()
    return { ok: runtime.snapshot().phase === 'ready' }
  })
  if (!portableTrial) installMenu()
  if (startInSafeMode) {
    void showSafeMode().catch(showUnexpectedError)
  } else {
    await launchHarness()
  }
  if (publication) {
    if (!await publication || quitting) return
    portableTrial = undefined
    await retireBundledCodeSkill(launchDirectory)
    const data = join(launchDirectory, 'pangea-data')
    try {
      await adoptOrRefreshInitializedWorkspace(data, await hasMeaningfulPangeaData(data), app.getVersion())
    } catch (error) {
      runtime.note(`[desktop] workspace marker refresh postponed: ${String(error)}`)
    }
    mainWindow?.setEnabled(true)
    installMenu()
    void mobileBridge.start().catch(showUnexpectedError)
  }
  if (!developmentBuild) {
    startUpdateManager({
      prepareToInstall: async (force = false) => {
        const release = await acquirePortableUpdateAdmission(runtime.snapshot().url, force)
        try {
          if (await mobileBridge.hasRunningSessions()) {
            throw Object.assign(new Error('当前仍有分析会话运行，可强制停止并升级。'), { code: 'PANGEA_UPDATE_BUSY' })
          }
          return release
        } catch (error) {
          await release()
          throw error
        }
      }
    })
  }
}

if (isDaemonLaunch(process.env, process.platform)) {
  // launchd started this bundle from a LaunchAgent instead of the user
  // opening the app. Requesting the single instance lock here would reach
  // the running app's second-instance handler, which raises and focuses
  // its window as though the user had asked for it, so leave first.
  app.exit(0)
} else {
  configureAppIdentity()
  configureApplicationLocale()
  const allowed = allowPortableLaunch()
  const singleInstance = allowed && app.requestSingleInstanceLock()
  if (!singleInstance) {
    if (allowed && portableTrial) console.error('[desktop] candidate failed: 未取得工作台单实例锁。')
    app.quit()
  } else {
    app.on('second-instance', (_event, argv) => {
      if (portableTrial || !isUserInitiatedInstance(argv)) return
      if (shouldStartInSafeMode(argv)) {
        void showSafeMode().catch(showUnexpectedError)
        return
      }
      const snapshot = runtime?.snapshot()
      if (snapshot?.phase === 'ready' && snapshot.url) {
        void openHarness(snapshot.url, 'user').catch(showUnexpectedError)
      }
    })
    app.whenReady().then(bootstrap).catch((error: unknown) => {
      if (portableTrial) console.error('[desktop] candidate failed', error)
      else showUnexpectedError(error)
      app.quit()
    })
    app.on('activate', () => {
      if (safeModeVisible && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show()
        mainWindow.focus()
        return
      }
      const snapshot = runtime?.snapshot()
      if (snapshot?.phase === 'ready' && snapshot.url) {
        void openHarness(snapshot.url, 'user').catch(showUnexpectedError)
      } else if (snapshot?.phase === 'idle') {
        void launchHarness().catch(showUnexpectedError)
      }
    })
    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit()
    })
    app.on('before-quit', (event) => {
      if (quitting || !runtime) return
      event.preventDefault()
      quitting = true
      stopUpdateManager()
      void Promise.all([runtime.stop(), mobileBridge?.stop()]).finally(() => app.quit())
    })
  }
}
