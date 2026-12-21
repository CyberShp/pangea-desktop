import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getPath: vi.fn(),
  showOpenDialog: vi.fn(),
  stagePortablePackage: vi.fn(),
  stageUpdateHelper: vi.fn(),
  preparePortableHelper: vi.fn(),
  launchPortableHelper: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: mocks.getPath, getVersion: () => '1.0.4', isPackaged: true, quit: vi.fn() },
  BrowserWindow: { getFocusedWindow: () => undefined, getAllWindows: () => [] },
  dialog: { showOpenDialog: mocks.showOpenDialog, showMessageBox: vi.fn() },
  ipcMain: { handle: vi.fn() },
  shell: { openPath: vi.fn(async () => '') }
}))
vi.mock('../src/main/update/update-capability', () => ({ canImportPortableUpdate: () => true }))
vi.mock('../src/main/update/portable-package-validator', () => ({ stagePortablePackage: mocks.stagePortablePackage }))
vi.mock('../src/main/update/portable-patch-validator', () => ({
  isPortablePatchArchive: async () => false,
  stagePortablePatch: vi.fn(),
  PortablePatchBaseVersionMismatch: class extends Error {}
}))
vi.mock('../src/main/update/stage-update-helper', () => ({ stageUpdateHelper: mocks.stageUpdateHelper }))
vi.mock('../src/main/update/prepare-portable-helper', () => ({ preparePortableHelper: mocks.preparePortableHelper }))
vi.mock('../src/main/update/launch-portable-helper', () => ({ launchPortableHelper: mocks.launchPortableHelper }))

let root: string
let originalResourcesPath: PropertyDescriptor | undefined

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  root = await mkdtemp(join(tmpdir(), 'pangea-update-workspace-'))
  const resourcesPath = join(root, 'resources')
  const updateResources = join(resourcesPath, 'update')
  await mkdir(updateResources, { recursive: true })
  await writeFile(join(updateResources, 'pangea-update.json'), JSON.stringify({
    schema_version: 1, enabled: true, public_key_file: 'test-key.pem'
  }))
  await writeFile(join(updateResources, 'test-key.pem'), 'fixture public key')
  originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true })
  mocks.getPath.mockReturnValue(join(root, 'profile'))
  mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [join(root, 'selected.zip')] })
  mocks.stagePortablePackage.mockImplementation(async ({ destinationPath }) => {
    await writeFile(destinationPath, 'verified fixture package', { flag: 'wx' })
    return {
      kind: 'full', manifest: { version: '1.0.5', channel: 'stable', files: [{ path: 'resources/update/pangea-launcher.exe', size: 25 }] },
      packagePath: destinationPath, packageSize: 24, packageSha256: 'a'.repeat(64)
    }
  })
  mocks.preparePortableHelper.mockReset().mockResolvedValue(undefined)
  mocks.stageUpdateHelper.mockImplementation(async (_staged, _installed, destination) => {
    await writeFile(destination, '# PANGEA_SIDE_BY_SIDE=1\r\n# verified fixture helper', { flag: 'wx' })
  })
})

afterEach(async () => {
  if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
  else Reflect.deleteProperty(process, 'resourcesPath')
  await rm(root, { recursive: true, force: true })
})

describe('portable update workspaces', () => {
  it('uses short names while isolating retry handshakes, health markers and logs', async () => {
    const manager = await import('../src/main/update/update-manager')
    manager.startUpdateManager({ prepareToInstall: async () => {} })
    expect((await manager.importPortableUpdatePackage()).phase).toBe('downloaded')
    const imported = mocks.stagePortablePackage.mock.calls[0]![0].destinationPath as string
    expect(basename(dirname(imported))).toMatch(/^import-[A-Za-z0-9]{6}$/)
    const attempts: { helper: string; plan: string; health: string; log: string }[] = []
    mocks.launchPortableHelper.mockImplementation(async (helper, plan) => {
      const saved = JSON.parse(await readFile(plan, 'utf8'))
      expect(saved.package_path).toBe(imported)
      expect(saved.expected_sha256).toBe('a'.repeat(64))
      expect(existsSync(`${plan}.ready`)).toBe(false)
      expect(existsSync(`${plan}.continue`)).toBe(false)
      expect(existsSync(saved.health_marker)).toBe(false)
      expect(existsSync(saved.log_path)).toBe(false)
      await writeFile(`${plan}.ready`, 'stale readiness marker')
      await writeFile(`${plan}.continue`, 'stale handoff marker')
      await writeFile(saved.health_marker, 'stale healthy marker')
      await writeFile(saved.log_path, 'previous attempt diagnostics')
      attempts.push({ helper, plan, health: saved.health_marker, log: saved.log_path })
      throw new Error('fixture startup failure')
    })
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    expect(attempts).toHaveLength(2)
    expect(dirname(attempts[0]!.plan)).not.toBe(dirname(attempts[1]!.plan))
    for (const attempt of attempts) {
      expect(basename(dirname(attempt.plan))).toMatch(/^run-[A-Za-z0-9]{6}$/)
      // The recovery script scans one directory below updates, including old imports.
      expect(dirname(dirname(attempt.plan))).toBe(dirname(dirname(imported)))
      expect(basename(attempt.helper)).toBe('apply-update.ps1')
      expect(basename(attempt.plan)).toBe('update-plan.json')
      expect(basename(attempt.health)).toBe('healthy.json')
      expect(basename(attempt.log)).toBe('apply-update.log')
      expect(await readFile(attempt.log, 'utf8')).toBe('previous attempt diagnostics')
    }
    expect(await readFile(imported, 'utf8')).toBe('verified fixture package')
  })

  it('reports a staging directory failure and permits importing again', async () => {
    const manager = await import('../src/main/update/update-manager')
    manager.startUpdateManager({ prepareToInstall: async () => {} })
    const profile = join(root, 'profile')
    await mkdir(profile)
    await writeFile(join(profile, 'updates'), 'blocks directory creation')
    expect((await manager.importPortableUpdatePackage()).phase).toBe('error')
    await rm(join(profile, 'updates'))
    expect((await manager.importPortableUpdatePackage()).phase).toBe('downloaded')
    expect(mocks.stagePortablePackage).toHaveBeenCalledOnce()
  })
})


it('prepares against the running version but keeps the installation root fixed', async () => {
  const originalExe = Object.getOwnPropertyDescriptor(process, 'execPath')!
  const active = 'v111111112222'
  const running = join(root, 'versions', active)
  const journal = join(root, '.pangea-switch', 'current.json')
  const current = { schema_version: 1, active, previous: 'v999999999999', manifest_sha256: 'a'.repeat(64), generation: 3, transaction_id: '2'.repeat(32), version: '1.0.4' }
  await mkdir(running, { recursive: true })
  await mkdir(dirname(journal))
  await writeFile(journal, JSON.stringify(current))
  Object.defineProperty(process, 'execPath', { ...originalExe, value: join(running, 'PANGEA Desktop.exe') })
  try {
    const manager = await import('../src/main/update/update-manager')
    const admission = vi.fn()
    manager.startUpdateManager({ prepareToInstall: admission })
    expect((await manager.importPortableUpdatePackage()).phase).toBe('downloaded')
    const plan = JSON.parse(await readFile(mocks.preparePortableHelper.mock.calls[0]![1], 'utf8'))
    expect(plan).toMatchObject({
      operation: 'prepare', active_root: running, install_root: root, expected_generation: 3,
      handoff_required: false, allow_owned_process_cleanup: false
    })
    await writeFile(journal, JSON.stringify({ ...current, generation: 4 }))
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    expect(manager.getUpdateStatus().message).toContain('当前版本已变化')
    expect(admission).not.toHaveBeenCalled()
    expect(mocks.launchPortableHelper).not.toHaveBeenCalled()
  } finally {
    Object.defineProperty(process, 'execPath', originalExe)
  }
})

it('cancels background preparation without admitting or launching activation', async () => {
  const manager = await import('../src/main/update/update-manager')
  const admission = vi.fn()
  manager.startUpdateManager({ prepareToInstall: admission })
  mocks.preparePortableHelper.mockImplementationOnce(async (_helper, _plan, signal: AbortSignal) => {
    expect(signal.aborted).toBe(false)
    manager.stopUpdateManager()
    expect(signal.aborted).toBe(true)
  })
  expect((await manager.importPortableUpdatePackage()).phase).toBe('error')
  expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
  expect(admission).not.toHaveBeenCalled()
  expect(mocks.launchPortableHelper).not.toHaveBeenCalled()
})

it('refuses legacy helpers without stopping work or requesting a handoff', async () => {
  const manager = await import('../src/main/update/update-manager')
  const admission = vi.fn()
  manager.startUpdateManager({ prepareToInstall: admission })
  mocks.stageUpdateHelper.mockImplementationOnce(async (_staged, _installed, destination) => {
    await writeFile(destination, '# PANGEA_UPDATE_MONITOR_PROTOCOL=1', { flag: 'wx' })
  })
  expect(await manager.importPortableUpdatePackage()).toMatchObject({ phase: 'error', message: expect.stringContaining('不支持多版本安装') })
  expect(mocks.preparePortableHelper).not.toHaveBeenCalled()
  expect(admission).not.toHaveBeenCalled()
  expect(mocks.launchPortableHelper).not.toHaveBeenCalled()
})

it.each(['damaged', 'cancelled'])('uses a fresh ID after a %s candidate during reimport', async reason => {
  let manager = await import('../src/main/update/update-manager')
  const admission = vi.fn()
  manager.startUpdateManager({ prepareToInstall: admission })
  expect((await manager.importPortableUpdatePackage()).phase).toBe('downloaded')
  manager.stopUpdateManager()
  vi.resetModules()
  manager = await import('../src/main/update/update-manager')
  manager.startUpdateManager({ prepareToInstall: admission })
  mocks.preparePortableHelper.mockImplementationOnce(async () => {
    if (reason === 'cancelled') manager.stopUpdateManager()
    else throw new Error('候选文件已改变')
  })
  expect(await manager.importPortableUpdatePackage()).toMatchObject({ phase: 'error', activity: 'prepare' })
  expect(await manager.importPortableUpdatePackage()).toMatchObject({ phase: 'downloaded' })
  const ids = await Promise.all(mocks.preparePortableHelper.mock.calls.map(async ([, plan]) =>
    JSON.parse(await readFile(plan, 'utf8')).candidate_id))
  expect(ids[0]).toBe(ids[1])
  expect(ids[2]).not.toBe(ids[0])
  expect(admission).not.toHaveBeenCalled()
  expect(mocks.launchPortableHelper).not.toHaveBeenCalled()
})
