import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type { UpdateStatus } from '../src/shared/contracts'
import {
  isUpdateDismissed,
  shouldShowUpdate,
  updateMessage,
  updateHeadline
} from '../src/preload/update-view'

const downloading: UpdateStatus = {
  phase: 'downloading',
  currentVersion: '1.0.0',
  availableVersion: '1.1.0',
  percent: 42.2,
  manual: true
}

const downloaded: UpdateStatus = {
  phase: 'downloaded',
  currentVersion: '1.0.0',
  availableVersion: '1.1.0',
  manual: true
}

describe('desktop update card visibility', () => {
  it('shows user-initiated package verification', () => {
    expect(shouldShowUpdate(downloading)).toBe(true)
    expect(
      shouldShowUpdate({ phase: 'checking', currentVersion: '1.0.0', manual: false })
    ).toBe(false)
    expect(
      shouldShowUpdate({ phase: 'checking', currentVersion: '1.0.0', manual: true })
    ).toBe(true)
  })

  it('keeps a dismissed imported version hidden while its phase changes', () => {
    expect(isUpdateDismissed(downloading, '1.1.0')).toBe(true)
    expect(isUpdateDismissed({ ...downloading, availableVersion: '1.2.0' }, '1.1.0')).toBe(
      false
    )
  })

  it('dismisses a downloaded update when the user closes the card', () => {
    expect(isUpdateDismissed(downloaded, null)).toBe(false)
    expect(isUpdateDismissed(downloaded, '1.0.0')).toBe(false)
    expect(isUpdateDismissed(downloaded, '1.1.0')).toBe(true)
  })

  it('formats localized progress copy', () => {
    expect(updateMessage(downloading, 'zh')).toBe('正在校验升级包 42%')
    expect(updateMessage(downloading, 'en')).toBe('Verifying update package 42%')
  })

  it('explains the exact base and target for a patch', () => {
    const patch: UpdateStatus = {
      phase: 'downloaded',
      currentVersion: '1.0.0',
      availableVersion: '1.0.1',
      packageType: 'patch',
      baseVersion: '1.0.0',
      manual: true
    }
    expect(updateMessage(patch, 'zh')).toContain('1.0.0 → 1.0.1')
    expect(updateMessage(patch, 'en')).toContain('1.0.0 → 1.0.1')
  })

  it('shows a persisted install failure after the working version restarts', () => {
    const failed: UpdateStatus = {
      phase: 'install-error',
      currentVersion: '1.0.0',
      availableVersion: '1.1.0',
      message: 'restored',
      manual: true
    }
    expect(shouldShowUpdate(failed)).toBe(true)
    expect(updateMessage(failed, 'zh')).toBe('PANGEA Desktop 1.1.0 升级未完成')
  })
})

describe('secure update card wiring', () => {
  it('exposes update controls to the PANGEA settings page without enabling Node in Harness', async () => {
    const [config, main, preload, bridge] = await Promise.all([
      readFile('electron.vite.config.ts', 'utf8'),
      readFile('src/main/index.ts', 'utf8'),
      readFile('src/preload/index.ts', 'utf8'),
      readFile('src/preload/desktop-bridge.ts', 'utf8')
    ])

    expect(config).toContain('preload:')
    expect(main).toContain("preload: join(import.meta.dirname, '../preload/index.cjs')")
    expect(main).toContain('nodeIntegration: false')
    expect(preload).toContain("ipcRenderer.on('updates:status-changed'")
    expect(preload).toContain('createDesktopBridge(ipcRenderer,')
    expect(bridge).toContain("ipc.invoke('updates:import')")
    expect(bridge).toContain("ipc.invoke('updates:install')")
    expect(bridge).toContain('getUpdateStatus: (): Promise<UpdateStatus>')
    expect(bridge).toContain('importUpdatePackage: (): Promise<UpdateStatus>')
    expect(bridge).toContain('installUpdate: (): Promise<UpdateInstallResult>')
    expect(bridge).toContain('subscribeUpdateStatus: (listener: (status: UpdateStatus) => void): number')
    expect(bridge).toContain('unsubscribeUpdateStatus: (subscriptionId: number): void')
    expect(preload).not.toContain('dsh-desktop-update-button')
    expect(preload).toContain("'right:20px'")
    expect(preload).toContain("'bottom:20px'")
  })
})

describe('portable package selection', () => {
  it('announces that the selected package is being read', () => {
    const checking: UpdateStatus = {
      phase: 'checking',
      currentVersion: '0.4.3',
      manual: true
    }
    expect(updateMessage(checking, 'zh')).toBe('正在读取升级包…')
    expect(updateMessage(checking, 'en')).toBe('Reading update package…')
  })
})

describe('online update feedback', () => {
  it('shows automatic check failures and available versions without pretending they are installed', () => {
    expect(shouldShowUpdate({ phase: 'error', source: 'intranet', currentVersion: '2.1.7', manual: false })).toBe(true)
    const available: UpdateStatus = { phase: 'available', source: 'intranet', currentVersion: '2.1.7', availableVersion: '2.1.8', manual: false }
    expect(shouldShowUpdate(available)).toBe(true)
    expect(updateMessage(available, 'zh')).toContain('等待下载')
  })

  it('separates download, verification and no-update states', () => {
    expect(updateMessage({ ...downloading, source: 'intranet', activity: 'download' }, 'zh')).toBe('正在下载升级包 42%')
    expect(updateMessage({ ...downloading, source: 'intranet', activity: 'verify' }, 'zh')).toBe('正在校验升级包 42%')
    const latest: UpdateStatus = { phase: 'up-to-date', currentVersion: '2.1.7', manual: true, source: 'intranet' }
    expect(shouldShowUpdate(latest)).toBe(true)
    expect(shouldShowUpdate({ ...latest, manual: false })).toBe(false)
    expect(updateMessage(latest, 'zh')).toBe('已是最新版本')
    expect(updateMessage({ ...latest, phase: 'error' }, 'zh')).toBe('在线更新失败')
  })
})

it('explains the background phase without displaying a stale verification percentage', () => {
  const preparing: UpdateStatus = { ...downloading, activity: 'prepare' }
  expect(updateMessage(preparing, 'zh')).toContain('可继续工作')
  expect(updateHeadline(preparing, 'zh')).toMatchObject({
    title: '正在后台准备新版', description: expect.stringContaining('再选择重启')
  })
  expect(updateHeadline(preparing, 'en').description).not.toContain('%')
})

it('distinguishes preparation failure from a package verification failure', () => {
  const failed: UpdateStatus = { ...downloading, phase: 'error', activity: 'prepare' }
  expect(updateHeadline(failed, 'zh').title).toBe('新版准备失败')
  expect(updateMessage(failed, 'en')).toBe('Update preparation failed')
})
