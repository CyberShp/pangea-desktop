import { createUpdateReleaseView } from './update-release-view'
import { contextBridge, ipcRenderer } from 'electron'
import type { UpdateInstallResult, UpdateStatus } from '../shared/contracts'
import {
  isUpdateDismissed,
  shouldShowUpdate,
  updateHeadline,
  type UpdateLocale
} from './update-view'
import { isPluginLoadError } from './plugin-error-view'
import { findBootFailureText } from './boot-failure'
import { mountWindowsTheme } from './windows-titlebar'
import { createDesktopBridge } from './desktop-bridge'

import { installHistoryNavigationGuard } from './history-navigation'

installHistoryNavigationGuard(window)

const ROOT_ID = 'dsh-desktop-update-root'
const MOBILE_BUTTON_ID = 'dsh-desktop-mobile-button'
const SAFE_MODE_BANNER_ID = 'dsh-desktop-safe-mode-banner'
const locale: UpdateLocale = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'

let host: HTMLDivElement | undefined
let content: HTMLDivElement | undefined
const releaseView = createUpdateReleaseView({
  claim: version => ipcRenderer.invoke('updates:claim-notice', version),
  download: () => ipcRenderer.invoke('updates:download')
})

let currentStatus: UpdateStatus | undefined
let dismissedVersion: string | null = null
let dismissedTransientPhase: UpdateStatus['phase'] | null = null
let installing = false
let receivedStatusEvent = false
let phoneConnected = false
let mobileStatusTimer: number | undefined
let bootFailureTriggered = false
let bootFailureTimer: number | undefined
const pendingBootFailureMessages: string[] = []

const BOOT_FAILURE_SETTLE_MS = 400

function currentBootFailureText(): string | undefined {
  // Harness removes this root once the application starts. Scoping the check
  // to it prevents a quoted error in a conversation from being mistaken for a
  // startup failure by the document-wide mutation observer.
  return findBootFailureText(document)
}

function addBootFailureMessage(message: string | undefined): void {
  const normalized = message?.trim()
  if (!normalized || pendingBootFailureMessages.includes(normalized)) return
  pendingBootFailureMessages.push(normalized)
}

function queueBootFailure(message?: string): void {
  if (bootFailureTriggered) return

  addBootFailureMessage(message)
  addBootFailureMessage(currentBootFailureText())
  if (pendingBootFailureMessages.length === 0) return

  if (bootFailureTimer !== undefined) window.clearTimeout(bootFailureTimer)
  bootFailureTimer = window.setTimeout(() => {
    bootFailureTimer = undefined
    if (bootFailureTriggered) return

    // The web boot page renders the plugin name and detailed loader error after
    // window.error/unhandledrejection fires. Read it one last time before leaving
    // the page so recovery receives the richest available diagnostic evidence.
    addBootFailureMessage(currentBootFailureText())
    const errorText = pendingBootFailureMessages.join('\n')
    if (!errorText) return

    bootFailureTriggered = true
    void ipcRenderer.invoke('harness:open-recovery', errorText)
  }, BOOT_FAILURE_SETTLE_MS)
}

function checkBootFailureInDom(): void {
  const errorText = currentBootFailureText()
  if (!errorText) return
  queueBootFailure(errorText)
}

const domObserver = new MutationObserver(() => {
  mountMobileButton()
  checkBootFailureInDom()
})

contextBridge.exposeInMainWorld('dshDesktopDirectoryPicker', {
  precision: () => ipcRenderer.invoke('directory-picker:open', { purpose: 'precision' }),
  pick: (options?: { purpose?: 'workspace' | 'repository' | 'coverage' }): Promise<string | null> =>
    ipcRenderer.invoke('directory-picker:open', options)
})

function mountMobileButton(): void {
  let style = document.getElementById(`${MOBILE_BUTTON_ID}-style`)
  if (!style) {
    style = document.createElement('style')
    style.id = `${MOBILE_BUTTON_ID}-style`
    style.textContent = mobileButtonStyles
    document.head.appendChild(style)
  }
  const settingsArea = document.querySelector<HTMLElement>('[data-dsh-sidebar-settings]')
  if (!settingsArea) return
  let button = document.getElementById(MOBILE_BUTTON_ID) as HTMLButtonElement | null
  if (!button) {
    button = document.createElement('button')
    button.id = MOBILE_BUTTON_ID
    button.type = 'button'
    button.innerHTML = `${phoneIcon}<span aria-hidden="true"></span>`
    button.addEventListener('click', () => {
      void ipcRenderer.invoke('mobile:open-pairing').catch((error: unknown) => {
        console.error('[mobile] unable to open pairing window', error)
      })
    })
  }
  if (button.parentElement !== settingsArea) settingsArea.appendChild(button)
  renderMobileButton()
}

function renderMobileButton(): void {
  const button = document.getElementById(MOBILE_BUTTON_ID) as HTMLButtonElement | null
  const root = document.querySelector<HTMLElement>('[data-dsh-sidebar-root]')
  if (!button || !root) return
  const wide = root.dataset.dshSidebarWide === 'true'
  button.hidden = !wide && !phoneConnected
  button.classList.toggle('is-connected', phoneConnected)
  const label = phoneConnected
    ? locale === 'zh' ? '管理手机连接' : 'Manage phone connection'
    : locale === 'zh' ? '连接手机' : 'Connect phone'
  button.setAttribute('aria-label', label)
  button.title = label
}

async function mountSafeModeBanner(): Promise<void> {
  if (location.protocol === 'file:' || document.getElementById(SAFE_MODE_BANNER_ID)) return
  try {
    const status = (await ipcRenderer.invoke('safe-mode:status')) as {
      active?: boolean
      locale?: 'en' | 'zh'
    }
    if (status.active !== true) return
    const safeModeLocale = status.locale === 'zh' ? 'zh' : 'en'

    const host = document.createElement('div')
    host.id = SAFE_MODE_BANNER_ID
    host.style.cssText = [
      'position:fixed',
      'top:8px',
      'left:50%',
      'transform:translateX(-50%)',
      'z-index:2147483645',
      'max-width:calc(100vw - 32px)',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
    ].join(';')
    const shadow = host.attachShadow({ mode: 'closed' })
    const style = document.createElement('style')
    style.textContent = `
      .bar { display:flex; align-items:center; gap:10px; min-height:42px; padding:7px 8px 7px 14px; border:1px solid rgba(24,36,59,.12); border-radius:16px; color:#27272a; background:rgba(255,255,255,.94); box-shadow:0 5px 18px rgba(0,0,0,.12); backdrop-filter:blur(12px); white-space:nowrap; }
      .dot { width:7px; height:7px; border-radius:50%; background:#d97706; }
      .copy { display:grid; gap:1px; min-width:0; }
      .title { font-size:12px; font-weight:700; }
      .description { max-width:390px; overflow:hidden; color:#71717a; font-size:10px; font-weight:500; text-overflow:ellipsis; }
      .actions { display:flex; align-items:center; gap:4px; }
      button { min-height:27px; padding:3px 10px; border:0; border-radius:9px; color:#0067d1; background:#eaf4ff; cursor:pointer; font:inherit; font-size:11px; }
      button:hover { background:#d9ebff; }
      button:disabled { opacity:.55; cursor:default; }
      @media (prefers-color-scheme:dark) { .bar { color:#f4f4f5; background:rgba(32,32,35,.94); border-color:rgba(180,180,190,.28); } .description { color:#a5a7ad; } button { color:#e4e4e7; background:#343438; } button:hover { background:#44444a; } }
      @media (max-width:760px) { .description { display:none; } }
    `
    const bar = document.createElement('div')
    bar.className = 'bar'
    const dot = document.createElement('span')
    dot.className = 'dot'
    const copy = document.createElement('span')
    copy.className = 'copy'
    const label = document.createElement('span')
    label.className = 'title'
    label.textContent = safeModeLocale === 'zh' ? '安全模式' : 'Safe Mode'
    const description = document.createElement('span')
    description.className = 'description'
    description.textContent = safeModeLocale === 'zh'
      ? '已暂时停用所有第三方插件，可卸载有问题的插件后重启。'
      : 'All third-party plugins are temporarily disabled. Remove a problematic plugin, then restart.'
    copy.append(label, description)
    const actions = document.createElement('span')
    actions.className = 'actions'
    const manage = document.createElement('button')
    manage.type = 'button'
    manage.textContent = safeModeLocale === 'zh' ? '卸载插件' : 'Remove plugins'
    manage.setAttribute('aria-label', safeModeLocale === 'zh' ? '卸载第三方插件' : 'Remove third-party plugins')
    manage.addEventListener('click', () => {
      void ipcRenderer.invoke('safe-mode:manage')
    })
    const exit = document.createElement('button')
    exit.type = 'button'
    exit.textContent = safeModeLocale === 'zh' ? '退出安全模式' : 'Exit Safe Mode'
    exit.setAttribute('aria-label', safeModeLocale === 'zh' ? '退出安全模式并重启' : 'Exit Safe Mode and restart')
    exit.addEventListener('click', () => {
      manage.disabled = true
      exit.disabled = true
      void ipcRenderer.invoke('safe-mode:exit')
    })
    actions.append(manage, exit)
    bar.append(dot, copy, actions)
    shadow.append(style, bar)
    document.documentElement.appendChild(host)
  } catch (error) {
    console.warn('[safe-mode] unable to mount status banner', error)
  }
}

async function refreshMobileStatus(): Promise<void> {
  try {
    const status = (await ipcRenderer.invoke('mobile:status')) as { connected?: boolean }
    phoneConnected = status.connected === true
    mountMobileButton()
  } catch (error) {
    console.warn('[mobile] unable to read connection status', error)
  }
}

function initializeUi(): void {
  if (process.platform === 'win32') {
    mountWindowsTheme({ document, ipcRenderer })
  }
  mount()
  if (currentStatus) void releaseView.update(currentStatus).catch(() => {})
  mountMobileButton()
  checkBootFailureInDom()
  domObserver.observe(document.documentElement, {
    childList: true,
    subtree: true
  })
  void refreshMobileStatus()
  void mountSafeModeBanner()
  mobileStatusTimer ??= window.setInterval(() => void refreshMobileStatus(), 1000)
}

window.addEventListener('error', (event) => {
  const err = event.error ?? event.message
  if (isPluginLoadError(err)) {
    const errorText = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err)
    queueBootFailure(errorText)
  }
})

window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason
  if (isPluginLoadError(reason)) {
    const errorText = typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : String(reason)
    queueBootFailure(errorText)
  }
})

contextBridge.exposeInMainWorld(
  'dshDesktop',
  createDesktopBridge(ipcRenderer, async () => releaseView.open(await ipcRenderer.invoke('updates:status')))
)

contextBridge.exposeInMainWorld(
  'dshRecovery',
  Object.freeze({
    action: (action: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('recovery:action', action)
  })
)

contextBridge.exposeInMainWorld(
  'dshSafeMode',
  Object.freeze({
    action: (action: string, plugins: string[]): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('safe-mode:action', action, plugins)
  })
)

function mount(): void {
  if (document.getElementById(ROOT_ID)) return

  host = document.createElement('div')
  host.id = ROOT_ID
  host.style.cssText = [
    'position:fixed',
    'right:20px',
    'bottom:20px',
    'z-index:2147483646',
    'display:none',
    'width:min(384px,calc(100vw - 40px))',
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
  ].join(';')

  const shadow = host.attachShadow({ mode: 'closed' })
  const style = document.createElement('style')
  style.textContent = styles
  content = document.createElement('div')
  shadow.append(style, content)
  document.documentElement.appendChild(host)
  render()
}

function applyStatus(status: UpdateStatus): void {
  if (status.phase === 'checking') {
    dismissedVersion = null
    dismissedTransientPhase = null
  }
  currentStatus = status
  if (document.readyState !== 'loading') void releaseView.update(status).catch(() => {})
  if (host) {
    host.dataset.updatePhase = status.phase
    host.dataset.updateManual = String(status.manual)
  }
  if (status.phase === 'error' || status.phase === 'downloaded') installing = false
  render()
}

function render(): void {
  if (!host || !content || !currentStatus) return

  if (
    currentStatus.phase === 'available' ||
    !shouldShowUpdate(currentStatus) ||
    isUpdateDismissed(currentStatus, dismissedVersion, dismissedTransientPhase)
  ) {
    host.style.display = 'none'
    content.replaceChildren()
    return
  }

  host.style.display = 'block'
  const productShell = document.body.hasAttribute('data-pangea-product-shell')
  const updateLocale: UpdateLocale = productShell ? 'zh' : locale
  host.classList.toggle('product', productShell)
  host.style.right = productShell ? '28px' : '20px'
  host.style.bottom = productShell ? '80px' : '20px'
  const status = currentStatus
  const card = element('aside', 'card')
  card.setAttribute('aria-live', 'polite')
  card.setAttribute('aria-label', updateLocale === 'zh' ? 'PANGEA Desktop 更新' : 'PANGEA Desktop update')

  const row = element('div', 'row')
  if (!productShell) {
    const badge = element('span', status.phase === 'error' ? 'badge warning' : 'badge')
    badge.setAttribute('aria-hidden', 'true')
    if (isBusy(status)) badge.appendChild(element('span', 'spinner'))
    else badge.innerHTML = updateIcon
    row.appendChild(badge)
  }

  const headline = updateHeadline(status, updateLocale)
  const body = element('div', 'body')
  if (productShell) {
    const kicker = element('p', 'kicker')
    kicker.textContent = 'PANGEA DESKTOP'
    body.appendChild(kicker)
  }
  const title = element('p', 'title')
  title.textContent = headline.title
  body.appendChild(title)

  // The failure's own words beat ours, when it has any.
  const description = element('p', 'description')
  description.textContent = installing
    ? (updateLocale === 'zh' ? '正在检查本工作台的任务并打开升级窗口，请稍候。' : 'Opening the update progress window. Desktop will exit once it is ready.')
    : status.message ?? (productShell && status.phase === 'downloaded' && status.availableVersion
    ? `${status.availableVersion} 已验证。完成当前分析后，可以重启升级。`
    : headline.description)
  if (description.textContent) body.appendChild(description)

  if (status.phase === 'downloading' && status.activity !== 'prepare') {
    const progress = element('div', 'progress')
    progress.setAttribute('role', 'progressbar')
    progress.setAttribute('aria-valuemin', '0')
    progress.setAttribute('aria-valuemax', '100')
    progress.setAttribute('aria-valuenow', String(Math.round(status.percent ?? 0)))
    const value = element('div', 'progressValue')
    value.style.width = `${status.percent ?? 0}%`
    progress.appendChild(value)
    body.appendChild(progress)
  }

  if (status.networkSummary) {
    const network = element('p', 'network')
    network.textContent = status.networkSummary
    body.appendChild(network)
  }

  if (status.phase === 'available' || (status.phase === 'error' && (status.source === 'intranet'))) {
    const action = button(status.phase === 'available'
      ? (updateLocale === 'zh' ? '下载安装包' : 'Download update')
      : (updateLocale === 'zh' ? '重试检查' : 'Retry check'), 'primary')
    action.addEventListener('click', () => {
      action.disabled = true
      void ipcRenderer.invoke(status.phase === 'available' ? 'updates:download' : 'updates:check')
        .catch(() => { action.disabled = false })
    })
    body.appendChild(action)
  }

  if (status.phase === 'downloaded') {
    const actions = element('div', 'actions')
    const install = button(
      installing
        ? updateLocale === 'zh'
          ? '正在打开升级窗口…'
          : 'Opening update window…'
        : updateLocale === 'zh'
          ? (status.canForceStop ? '停止本工作台任务并升级' : '重启并升级')
          : (status.canForceStop ? 'Stop workbench tasks and update' : 'Restart and update'),
      'primary'
    )
    if (productShell) install.insertAdjacentHTML('afterbegin', updateIcon)
    install.disabled = installing
    install.addEventListener('click', () => {
      installing = true
      render()
      void ipcRenderer.invoke('updates:install', status.canForceStop === true).then((result: UpdateInstallResult) => {
        if (!result.helperLaunched) {
          installing = false
          render()
        }
      }).catch((error: unknown) => {
        installing = false
        console.error('[updater] unable to install update', error)
        render()
      })
    })
    const later = button(updateLocale === 'zh' ? '稍后升级' : 'Later', 'secondary')
    later.disabled = installing
    later.addEventListener('click', dismissCurrent)
    actions.append(later, install)
    body.appendChild(actions)
  }

  row.appendChild(body)

  const close = button('×', 'close')
  close.setAttribute('aria-label', updateLocale === 'zh' ? '关闭' : 'Close')
  close.addEventListener('click', dismissCurrent)
  row.appendChild(close)

  card.appendChild(row)
  content.replaceChildren(card)
}

function dismissCurrent(): void {
  if (!currentStatus) return
  if (currentStatus.availableVersion) {
    dismissedVersion = currentStatus.availableVersion
  } else {
    dismissedTransientPhase = currentStatus.phase
  }
  render()
}

function isBusy(status: UpdateStatus): boolean {
  return status.phase === 'checking' || status.phase === 'downloading'
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  return node
}

function button(label: string, className: string): HTMLButtonElement {
  const node = element('button', className)
  node.type = 'button'
  node.textContent = label
  return node
}

const styles = `
  :host { color-scheme: light dark; }
  * { box-sizing: border-box; }
  .card {
    color: var(--dsw-alias-label-primary, #202124);
    background: var(--dsw-alias-bg-layer-1, rgba(255, 255, 255, 0.98));
    border: 1px solid var(--dsw-alias-border-l2, rgba(32, 33, 36, 0.14));
    border-radius: 14px;
    padding: 15px 16px;
    box-shadow: 0 14px 38px rgba(0, 0, 0, 0.18), 0 2px 8px rgba(0, 0, 0, 0.08);
    backdrop-filter: blur(18px);
  }
  .row { display: flex; align-items: flex-start; gap: 12px; }
  .body { min-width: 0; flex: 1; }
  .title { margin: 0; font-size: 14px; font-weight: 650; line-height: 20px; letter-spacing: -0.1px; }
  .description {
    margin: 3px 0 0;
    color: var(--dsw-alias-label-secondary, #666b73);
    font-size: 12.5px;
    line-height: 18px;
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 6;
    overflow-wrap: anywhere;
  }
  .network { font-size:11px; line-height:1.5; color:#73777f; overflow-wrap:anywhere; }
  .badge {
    width: 34px;
    height: 34px;
    margin-top: -1px;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 999px;
    color: #2ea043;
    background: rgba(46, 160, 67, 0.14);
  }
  .badge.warning { color: #d29922; background: rgba(210, 153, 34, 0.16); }
  .spinner {
    width: 16px;
    height: 16px;
    flex: none;
    border: 2px solid currentColor;
    border-top-color: transparent;
    border-radius: 999px;
    opacity: 0.85;
    animation: spin 0.75s linear infinite;
  }
  .progress {
    height: 5px;
    margin-top: 11px;
    overflow: hidden;
    border-radius: 999px;
    background: var(--dsw-alias-bg-layer-2, rgba(32, 33, 36, 0.1));
  }
  .progressValue {
    height: 100%;
    min-width: 2px;
    border-radius: inherit;
    background: #2ea043;
    transition: width 180ms ease;
  }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 13px; }
  button {
    appearance: none;
    border: 0;
    font: inherit;
    cursor: pointer;
  }
  button:focus-visible { outline: 2px solid #0079f8; outline-offset: 2px; }
  button:disabled { cursor: default; opacity: 0.55; }
  .primary, .secondary {
    min-height: 32px;
    padding: 6px 14px;
    border-radius: 999px;
    font-size: 12.5px;
    font-weight: 600;
  }
  .primary { color: #fff; background: #0079f8; }
  .primary:hover:not(:disabled) { background: #0067dc; }
  /* Ghosted, so the accepted action is the only filled thing on the card. */
  .secondary {
    color: var(--dsw-alias-label-secondary, #666b73);
    background: transparent;
    border: 1px solid var(--dsw-alias-border-l2, rgba(32, 33, 36, 0.16));
  }
  .secondary:hover {
    color: var(--dsw-alias-label-primary, #202124);
    background: var(--dsw-alias-interactive-bg-hover, rgba(32, 33, 36, 0.06));
  }
  .close {
    width: 24px;
    height: 24px;
    margin: -4px -6px 0 0;
    flex: none;
    color: var(--dsw-alias-label-secondary, #73777f);
    background: transparent;
    border-radius: 7px;
    font-size: 20px;
    line-height: 20px;
  }
  .close:hover { color: var(--dsw-alias-label-primary, #202124); background: rgba(127, 127, 127, 0.1); }
  :host(.product) { width:min(380px,calc(100vw - 56px))!important; font-family:"Huawei Sans","HarmonyOS Sans SC","PingFang SC","Microsoft YaHei UI",sans-serif!important; }
  :host(.product) .card { position:relative; min-height:174px; padding:21px 22px 20px; border-radius:18px; background:#fff; color:#202226; box-shadow:0 20px 44px rgba(24,28,36,.13); backdrop-filter:none; }
  :host(.product) .row { display:block; }
  :host(.product) .kicker { margin:0; color:#858b94; font-size:10px; line-height:15px; letter-spacing:1.2px; }
  :host(.product) .title { margin-top:13px; font-size:14px; line-height:20px; letter-spacing:0; }
  :host(.product) .description { margin-top:8px; color:#6f7580; font-size:12px; line-height:18px; }
  :host(.product) .actions { margin-top:18px; }
  :host(.product) .primary { min-height:36px; padding:7px 15px; border-radius:10px; background:#0079f8; font-size:12px; }
  :host(.product) .primary svg { width:14px; height:14px; margin-right:7px; vertical-align:-3px; }
  :host(.product) .primary:hover:not(:disabled) { background:#0067dc; }
  :host(.product) .close { position:absolute; top:10px; right:10px; width:30px; height:30px; margin:0; border-radius:5px; background:#f4f4f4; color:#24272b; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-color-scheme: dark) {
    .card {
      color: var(--dsw-alias-label-primary, #f3f4f6);
      background: var(--dsw-alias-bg-layer-1, rgba(31, 32, 35, 0.98));
      border-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));
      box-shadow: 0 16px 42px rgba(0, 0, 0, 0.42), 0 2px 8px rgba(0, 0, 0, 0.25);
    }
    .description { color: var(--dsw-alias-label-secondary, #a9adb5); }
    .badge { color: #3fb950; background: rgba(63, 185, 80, 0.16); }
    .badge.warning { color: #e3b341; background: rgba(227, 179, 65, 0.18); }
    .secondary {
      color: var(--dsw-alias-label-secondary, #a9adb5);
      border-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.18));
    }
    .secondary:hover { color: var(--dsw-alias-label-primary, #f3f4f6); background: rgba(255, 255, 255, 0.08); }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner { animation: none; }
    .progressValue { transition: none; }
  }
`

const updateIcon = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true"><path d="M4.6 12a7.4 7.4 0 0 1 12.6-5.2" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M19.4 12a7.4 7.4 0 0 1-12.6 5.2" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M17.6 3.5v3.4h-3.4M6.4 20.5v-3.4h3.4" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`

const phoneIcon = `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" aria-hidden="true"><rect x="7" y="2.75" width="10" height="18.5" rx="2.25" stroke="currentColor" stroke-width="1.7"/><path d="M10.2 5.5h3.6M10.5 18.35h3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`

const mobileButtonStyles = `
  [data-dsh-sidebar-settings] { position:relative; box-sizing:border-box; }
  [data-dsh-sidebar-root][data-dsh-sidebar-wide="true"] [data-dsh-sidebar-settings] { padding-right:36px; }
  #${MOBILE_BUTTON_ID} { appearance:none; position:relative; width:32px; height:32px; color:var(--dsw-alias-label-secondary,#73777f); background:transparent; border:0; border-radius:9px; display:inline-flex; align-items:center; justify-content:center; cursor:pointer; }
  [data-dsh-sidebar-root][data-dsh-sidebar-wide="true"] #${MOBILE_BUTTON_ID} { position:absolute; right:0; top:50%; transform:translateY(-50%); }
  [data-dsh-sidebar-root][data-dsh-sidebar-wide="false"] [data-dsh-sidebar-settings] { flex-direction:column; align-items:center; }
  [data-dsh-sidebar-root][data-dsh-sidebar-wide="false"] #${MOBILE_BUTTON_ID} { flex:none; margin-top:5px; }
  #${MOBILE_BUTTON_ID}:hover { color:var(--dsw-alias-label-primary,#202124); background:var(--dsw-alias-interactive-bg-hover,rgba(32,33,36,.08)); }
  #${MOBILE_BUTTON_ID}:focus-visible { outline:2px solid #0079f8; outline-offset:1px; }
  #${MOBILE_BUTTON_ID}[hidden] { display:none; }
  #${MOBILE_BUTTON_ID} > span { position:absolute; top:4px; right:4px; width:7px; height:7px; border:1.5px solid var(--dsw-specific-sidebar-fill,#fff); border-radius:50%; background:#4da66d; opacity:0; }
  #${MOBILE_BUTTON_ID}.is-connected > span { opacity:1; }
`


ipcRenderer.on('updates:status-changed', (_event, status: UpdateStatus) => {
  receivedStatusEvent = true
  applyStatus(status)
})

void ipcRenderer
  .invoke('updates:status')
  .then((status: UpdateStatus) => {
    if (!receivedStatusEvent) applyStatus(status)
  })
  .catch((error: unknown) => console.warn('[updater] unable to read update status', error))

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', initializeUi, { once: true })
} else {
  initializeUi()
}
