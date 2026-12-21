import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getPath: vi.fn(),
  quit: vi.fn(),
  showMessageBox: vi.fn(),
  openPath: vi.fn(),
  launchPortableHelper: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: mocks.getPath, getVersion: () => '3.0.30', isPackaged: true, quit: mocks.quit },
  BrowserWindow: { getFocusedWindow: () => undefined, getAllWindows: () => [] },
  dialog: { showOpenDialog: vi.fn(), showMessageBox: mocks.showMessageBox },
  ipcMain: { handle: vi.fn() },
  shell: { openPath: mocks.openPath }
}))
vi.mock('../src/main/update/launch-portable-helper', () => ({ launchPortableHelper: mocks.launchPortableHelper }))

let root: string
let originalPlatform: PropertyDescriptor | undefined
let originalExecPath: PropertyDescriptor | undefined
let originalResourcesPath: PropertyDescriptor | undefined

async function createTransaction(state: string, opts?: { removeUpdates?: boolean; corruptJournal?: boolean }) {
  const installDir = join(root, 'app')
  const userData = join(root, 'profile')
  const resources = join(installDir, 'resources')
  await mkdir(join(resources, 'update'), { recursive: true })
  await writeFile(join(resources, 'update', 'apply-portable-update.ps1'), '# fixture helper')
  await writeFile(join(installDir, 'PANGEA Desktop.exe'), 'fixture exe')

  mocks.getPath.mockImplementation((name: string) => (name === 'userData' ? userData : join(root, name)))
  Object.defineProperty(process, 'execPath', { value: join(installDir, 'PANGEA Desktop.exe'), configurable: true })
  Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })

  const { portableTransactionLocation } = await import('../src/main/update/portable-update-recovery')
  const location = await portableTransactionLocation(installDir)
  if (opts?.corruptJournal) {
    await writeFile(location.journalPath, '{not valid json')
    return { installDir, userData, location }
  }
  const planDir = join(userData, 'updates', 'run-1')
  const planPath = join(planDir, 'update-plan.json')
  if (!opts?.removeUpdates) {
    await mkdir(planDir, { recursive: true })
    await writeFile(planPath, JSON.stringify({
      schema_version: 2,
      install_root: location.installRoot,
      expected_version: '3.0.31'
    }))
  }
  await writeFile(location.journalPath, JSON.stringify({
    schema_version: 1,
    install_root: location.installRoot,
    target_version: '3.0.31',
    state,
    plan_path: planPath,
    new_version_started: state === 'activated'
  }))
  return { installDir, userData, location }
}

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  root = await mkdtemp(join(tmpdir(), 'pangea-interrupted-gate-'))
  originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  originalExecPath = Object.getOwnPropertyDescriptor(process, 'execPath')
  originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  mocks.openPath.mockResolvedValue('')
})

afterEach(async () => {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
  if (originalExecPath) Object.defineProperty(process, 'execPath', originalExecPath)
  if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
  else Reflect.deleteProperty(process, 'resourcesPath')
  await rm(root, { recursive: true, force: true })
})

describe('handleInterruptedPortableUpdate startup gate', () => {
  it('allows bypassing a pre-switch interrupted transaction when user chooses to open current version', async () => {
    await createTransaction('candidate_ready')
    mocks.showMessageBox.mockResolvedValue({ response: 1 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { handleInterruptedPortableUpdate } = await import('../src/main/update/update-manager')

    await expect(handleInterruptedPortableUpdate()).resolves.toBe(false)
    expect(mocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      buttons: ['恢复上次升级', '直接打开当前版本', '退出'],
      cancelId: 2
    }))
    expect(mocks.quit).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('does not offer bypass in post-switch activated state and opens updates directory on response 1', async () => {
    const { userData } = await createTransaction('activated')
    mocks.showMessageBox.mockResolvedValue({ response: 1 })
    const { handleInterruptedPortableUpdate } = await import('../src/main/update/update-manager')

    await expect(handleInterruptedPortableUpdate()).resolves.toBe(true)
    expect(mocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      buttons: ['恢复上次升级', '打开升级日志目录', '退出'],
      cancelId: 2
    }))
    expect(mocks.openPath).toHaveBeenCalledWith(join(userData, 'updates'))
    expect(mocks.quit).toHaveBeenCalledOnce()
  })

  it('catches corrupted transaction errors, shows an error dialog, and quits cleanly', async () => {
    const { userData } = await createTransaction('candidate_ready', { corruptJournal: true })
    mocks.showMessageBox.mockResolvedValue({ response: 0 })
    const { handleInterruptedPortableUpdate } = await import('../src/main/update/update-manager')

    await expect(handleInterruptedPortableUpdate()).resolves.toBe(true)
    expect(mocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      title: '升级恢复遇到问题',
      buttons: ['打开升级日志目录', '退出']
    }))
    expect(mocks.openPath).toHaveBeenCalledWith(join(userData, 'updates'))
    expect(mocks.quit).toHaveBeenCalledOnce()
  })

  it('exits the trial without a blocking dialog when the version pointer changes before authorization', async () => {
    const { installDir, userData } = await createTransaction('restored')
    const control = join(installDir, '.pangea-switch')
    const candidateId = 'v123456789abc'
    const candidate = join(installDir, 'versions', candidateId)
    await mkdir(control)
    await mkdir(candidate, { recursive: true })
    await writeFile(join(control, 'current.json'), '{invalid')
    Object.defineProperty(process, 'execPath', { value: join(candidate, 'PANGEA Desktop.exe'), configurable: true })
    const { handleInterruptedPortableUpdate } = await import('../src/main/update/update-manager')
    const marker = join(userData, 'updates', 'run-1', 'healthy.json')
    await expect(handleInterruptedPortableUpdate(marker, {
      transactionPath: join(control, 'transaction.json'), id: '1'.repeat(32), candidateId,
      previousRoot: installDir, version: '3.0.30', manifestSha256: 'a'.repeat(64), generation: 1, workerPid: process.ppid
    })).resolves.toBe(true)
    expect(mocks.quit).toHaveBeenCalledOnce()
    expect(mocks.showMessageBox).not.toHaveBeenCalled()
    expect(mocks.launchPortableHelper).not.toHaveBeenCalled()
  })

  it('recreates missing updates directory when launching recovery helper after updates cleanup', async () => {
    await createTransaction('candidate_ready', { removeUpdates: true })
    mocks.showMessageBox.mockResolvedValue({ response: 0 })
    mocks.launchPortableHelper.mockResolvedValue(undefined)
    const { handleInterruptedPortableUpdate } = await import('../src/main/update/update-manager')

    await expect(handleInterruptedPortableUpdate()).resolves.toBe(true)
    expect(mocks.launchPortableHelper).toHaveBeenCalledWith(
      expect.stringContaining('apply-update.ps1'),
      expect.stringContaining('update-plan.json'),
      { requireUiReady: true, recoverOnly: true }
    )
    expect(dirname(mocks.launchPortableHelper.mock.calls[0]![1] as string)).toMatch(/run-/)
    expect(mocks.quit).toHaveBeenCalledOnce()
  })
})
