import { ZipArchive } from 'archiver'
import unzipper from 'unzipper'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensurePangeaWorkspace } from '../src/main/pangea-product'
import { ensureLaunchRoot } from '../src/main/state/launch-root'
import { createPortableHealthReporter } from '../src/main/update/portable-update-health'

const mocks = vi.hoisted(() => ({ currentVersion: '3.0.30', openFile: vi.fn(), fetch: vi.fn(), getPath: vi.fn(), prepare: vi.fn(), launch: vi.fn(), quit: vi.fn(), admission: vi.fn(), messages: [] as any[] }))
vi.mock('electron', () => ({
  app: { getVersion: () => mocks.currentVersion, getPath: mocks.getPath, isPackaged: true, quit: mocks.quit },
  BrowserWindow: { getFocusedWindow: () => undefined, fromWebContents: () => ({}), getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (_: string, status: unknown) => mocks.messages.push(status) } }] },
  dialog: { showOpenDialog: mocks.openFile }, ipcMain: { handle: vi.fn() }, net: { fetch: mocks.fetch }
}))
vi.mock('../src/main/update/update-network', async importOriginal => ({ ...(await importOriginal<any>()), createUpdateTransport: async () => ({ fetch: mocks.fetch, close: async () => {} }) }))
vi.mock('../src/main/update/update-capability', () => ({ canImportPortableUpdate: () => true }))
vi.mock('../src/main/update/prepare-portable-helper', () => ({ preparePortableHelper: mocks.prepare }))
vi.mock('../src/main/update/launch-portable-helper', () => ({ launchPortableHelper: mocks.launch }))

describe.each(['stable', 'test'] as const)('Desktop %s signed update pipeline', channel => {
const baseVersion = channel === 'test' ? '3.0.30-test.9.abcdef0' : '3.0.36'
const storageChannel = channel === 'test' ? 'beta' : 'stable'
let root: string
let resourcesDescriptor: PropertyDescriptor | undefined
const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch')!
let manager: typeof import('../src/main/update/update-manager')
let activeIndex: any
let intranetIndex: any
let intranetUrl: string
const intranetResponses = new Map<string, Buffer>()
const responses = new Map<string, Buffer>()
const version = channel === 'test' ? '3.0.31-test.10.abcdef0' : '3.0.37'
const name = `pangea-desktop-${version}-windows-x64-portable.zip`
const prefix = 'fixture:'

beforeAll(async () => {
  mocks.currentVersion = baseVersion
  // Canonicalize only the OS temp parent; package symlinks must still be rejected.
  root = await mkdtemp(join(await realpath(tmpdir()), 'online-integration-'))
  const app = join(root, 'app')
  const resources = join(app, 'resources')
  await mkdir(join(resources, 'update'), { recursive: true })
  await mkdir(join(root, 'dist'))
  const key = generateKeyPairSync('ed25519')
  const publicKey = key.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  await writeFile(join(root, 'private.pem'), key.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  await writeFile(join(app, 'PANGEA Desktop.exe'), 'fixture executable; not launched on Linux')
  await writeFile(join(resources, 'pangea-manifest.json'), JSON.stringify({ product: { version }, components: { agent: { commit: 'a'.repeat(40) } } }))
  await writeFile(join(resources, 'update', 'pangea-update.json'), JSON.stringify({ schema_version: 1, enabled: true, public_key_file: 'pangea-update-public-key.pem' }))
  await writeFile(join(resources, 'update', 'pangea-update-public-key.pem'), publicKey)
  // Real signed helper from the repository; staging must extract the signed copy.
  await writeFile(join(resources, 'update', 'apply-portable-update.ps1'), await readFile(resolve('build/apply-portable-update.ps1')))
  await writeFile(join(resources, 'update', 'pangea-launcher.exe'), 'fixture launcher')
  const runtime = join(resources, 'pangea-runtime')
  for (const dir of ['.agents/pangea', 'docs', '.opencode/plugins', '.opencode/agents', '.opencode/skills', '.opencode/commands']) {
    await mkdir(join(runtime, dir), { recursive: true })
  }
  await writeFile(join(runtime, '.agents/pangea/dsh.md'), 'shared')
  await writeFile(join(runtime, 'docs/source-first-cli-worker.md'), 'worker')
  await writeFile(join(runtime, '.opencode/plugins/pangea.ts'), 'new plugin')
  await writeFile(join(runtime, '.opencode/package.json'), '{"dependencies":{}}\r\n')
  await writeFile(join(runtime, '.opencode/package-lock.json'), '{"lockfileVersion":3}\r\n')
  execFileSync(process.execPath, ['scripts/create-signed-portable-package.mjs', '--app-dir', app,
    '--private-key', join(root, 'private.pem'), '--output', join(root, 'dist', name), '--version', version, '--channel', channel], { cwd: resolve('.') })
  for (const file of [name, 'pangea-desktop-update.json', 'pangea-desktop-update.json.sig']) {
    responses.set(prefix + file, await readFile(join(root, 'dist', file)))
  }
  // Generate a real signed baseline/patch, then exercise the upload-index CLI.
  const base = join(root, 'base')
  await cp(app, base, { recursive: true })
  await writeFile(join(base, 'PANGEA Desktop.exe'), 'baseline executable')
  await writeFile(join(base, 'resources/pangea-runtime/.opencode/plugins/pangea.ts'), 'old plugin')
  await writeFile(join(base, 'resources', 'pangea-manifest.json'), JSON.stringify({ product: { version: baseVersion }, components: { agent: { commit: 'a'.repeat(40) } } }))
  await mkdir(join(root, 'base-dist'))
  execFileSync(process.execPath, ['scripts/create-signed-portable-package.mjs', '--app-dir', base,
    '--private-key', join(root, 'private.pem'), '--output', join(root, 'base-dist', `pangea-desktop-${baseVersion}-windows-x64-portable.zip`), '--version', baseVersion, '--channel', channel])
  execFileSync(process.execPath, ['scripts/create-signed-portable-patch.mjs', '--base-dir', base, '--target-dir', app,
    '--private-key', join(root, 'private.pem'), '--output', join(root, 'dist', 'patch.zip'), '--from-version', baseVersion, '--to-version', version, '--channel', channel])
  await writeFile(join(root, 'notes.json'), JSON.stringify({ [version]: { features: ['更方便地查看更新说明'], fixes: [], notices: [] } }))
  execFileSync(process.execPath, ['scripts/create-intranet-update-index.mjs', '--directory', join(root, 'dist'),
    '--public-key', join(resources, 'update', 'pangea-update-public-key.pem'), '--full-remote-name', 'pangea-desktop.zip', '--release-notes', join(root, 'notes.json')])
  intranetIndex = JSON.parse(await readFile(join(root, 'dist', 'latest.json'), 'utf8'))
  const uploadList = JSON.parse(await readFile(join(root, 'dist', 'intranet-upload-list.json'), 'utf8'))
  expect(new URL(intranetIndex.full_url, 'https://pangea.rnd.huawei.com/api/tools/27/files/download').searchParams.get('path')).toBe(`${storageChannel}/${version}/pangea-desktop.zip`)
  expect(uploadList.upload_first.find((file: any) => file.local === name).path).toBe(`${storageChannel}/${version}/pangea-desktop.zip`)
  intranetUrl = new URL(uploadList.publish_last.url, 'https://pangea.rnd.huawei.com/api/tools/27/files/download').href
  expect(intranetIndex.full_url.startsWith('?path=')).toBe(true)
  expect(JSON.stringify(intranetIndex)).not.toContain('https://')
  for (const file of uploadList.upload_first) intranetResponses.set(new URL(file.verify_download, intranetUrl).href, await readFile(join(root, 'dist', file.local)))
  resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })
})
beforeEach(async () => {
  // This suite simulates the supported Windows x64 product, including on ARM hosts.
  Object.defineProperty(process, 'arch', { ...archDescriptor, value: 'x64' })
  vi.resetModules(); vi.clearAllMocks(); mocks.messages.length = 0
  mocks.prepare.mockReset().mockResolvedValue(undefined)
  mocks.launch.mockReset()
  mocks.getPath.mockReturnValue(join(root, 'profile'))
  // Do not let a persisted candidate from a different test mask a download.
  await rm(join(root, 'profile'), { recursive: true, force: true })
  await enableIntranet({ ...intranetIndex, patches: [] })
  manager = await import('../src/main/update/update-manager')
  mocks.admission.mockResolvedValue(undefined)
  manager.startUpdateManager({ prepareToInstall: mocks.admission })
})
afterEach(() => {
  manager?.stopUpdateManager()
  vi.useRealTimers()
  Object.defineProperty(process, 'arch', archDescriptor)
})
afterAll(async () => {
  if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor)
  else Reflect.deleteProperty(process, 'resourcesPath')
  await rm(root, { recursive: true, force: true })
})

describe('online update production pipeline with simulated intranet and Windows launcher', () => {
  it('rejects unsupported architecture before any download or installation', async () => {
    Object.defineProperty(process, 'arch', { ...archDescriptor, value: 'arm64' })
    expect(await manager.checkForOnlineUpdate()).toMatchObject({ phase: 'unsupported' })
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.launch).not.toHaveBeenCalled()
  })
  it.each([false, true])('checks metadata without downloading or installing (manual=%s)', async manual => {
    expect(await manager.checkForOnlineUpdate(manual)).toMatchObject({ phase: 'available', availableVersion: version, manual })
    expect(mocks.fetch.mock.calls.map(([url]) => url)).not.toContain(new URL(intranetIndex.full_url, intranetUrl).href)
    expect(mocks.admission).not.toHaveBeenCalled()
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    await manager.downloadOnlineUpdate()
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toContain(new URL(intranetIndex.full_url, intranetUrl).href)
    expect(manager.getUpdateStatus().phase).toBe('downloaded')
    expect(mocks.prepare).toHaveBeenCalledOnce()
    expect(mocks.admission).not.toHaveBeenCalled()
    expect(mocks.launch).not.toHaveBeenCalled()
  })
  it('revalidates a changed release before an explicit download', async () => {
    await manager.checkForOnlineUpdate(false)
    mocks.fetch.mockRejectedValueOnce(new Error('index changed'))
    expect((await manager.downloadOnlineUpdate()).phase).toBe('error')
    expect(mocks.fetch.mock.calls.map(([url]) => url)).not.toContain(new URL(intranetIndex.full_url, intranetUrl).href)
  })

  it('signs release metadata, downloads, verifies real ZIP, stages signed helper and hands off health plan', async () => {
    mocks.prepare.mockImplementationOnce(async (_helper: string, _plan: string, signal: AbortSignal) => {
      expect(signal.aborted).toBe(false)
      expect(manager.getUpdateStatus()).toMatchObject({ phase: 'downloading', activity: 'prepare' })
      expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    })
    expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'downloaded', availableVersion: version, source: 'intranet', packageType: 'full' })
    expect(mocks.messages.some(s => s.activity === 'download')).toBe(true)
    expect(mocks.messages.some(s => s.activity === 'verify')).toBe(true)
    expect(mocks.prepare).toHaveBeenCalledOnce()
    expect(mocks.admission).not.toHaveBeenCalled()
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(mocks.quit).not.toHaveBeenCalled()
    const [prepareHelper, preparePlan] = mocks.prepare.mock.calls[0]!
    expect(await readFile(prepareHelper)).toEqual(await readFile(resolve('build/apply-portable-update.ps1')))
    const prepared = JSON.parse(await readFile(preparePlan, 'utf8'))
    expect(prepared).toMatchObject({
      schema_version: 2, operation: 'prepare', handoff_required: false,
      install_root: dirname(process.execPath), active_root: dirname(process.execPath), expected_generation: 0,
      candidate_id: expect.stringMatching(/^v[0-9a-f]{12}$/),
      expected_version: version, package_type: 'full', package_channel: channel
    })
    mocks.launch.mockImplementation(async (helper: string, planPath: string) => {
      expect(await readFile(helper)).toEqual(await readFile(resolve('build/apply-portable-update.ps1')))
      expect(dirname(planPath)).not.toBe(dirname(preparePlan))
      const plan = JSON.parse(await readFile(planPath, 'utf8'))
      expect(plan).toMatchObject({
        schema_version: 2, operation: 'activate', handoff_required: true,
        install_root: prepared.install_root, active_root: prepared.active_root, expected_generation: prepared.expected_generation,
        candidate_id: prepared.candidate_id, package_path: prepared.package_path,
        expected_version: version, package_type: 'full', package_channel: channel, startup_health_timeout_seconds: 300
      })
      expect(plan.health_marker).toMatch(/healthy.json$/)
      expect(plan.result_path).toMatch(/last-update-result.json$/)
      expect(await readFile(plan.package_path)).toEqual(responses.get(prefix + name))
    })
    vi.useFakeTimers()
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: true })
    expect(mocks.admission).toHaveBeenCalledOnce()
    expect(mocks.launch).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.quit).toHaveBeenCalledOnce()
  })
  it('does not launch or quit when forced task stop cannot be confirmed', async () => {
    await manager.downloadOnlineUpdate()
    mocks.admission.mockRejectedValueOnce(Object.assign(new Error('任务仍在运行'), { code: 'PANGEA_UPDATE_BUSY' }))
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    expect(manager.getUpdateStatus().canForceStop).toBe(true)
    mocks.admission.mockRejectedValueOnce(new Error('ACP Job 身份不匹配，旧执行停止尚未确认'))
    expect(await manager.installImportedUpdate(true)).toEqual({ helperLaunched: false })
    expect(mocks.admission).toHaveBeenLastCalledWith(true)
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(mocks.quit).not.toHaveBeenCalled()
    expect(manager.getUpdateStatus()).toMatchObject({ phase: 'downloaded', canForceStop: false })
    const log = await readFile(join(root, 'profile', 'online-update.log'), 'utf8')
    expect(log).toContain('install-requested')
    expect(log).toContain('"force":true')
  })
  it('retains verified package when active task admission denies install, then retries', async () => {
    await manager.downloadOnlineUpdate()
    mocks.admission.mockRejectedValueOnce(new Error('存在正在运行的分析任务'))
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    expect(manager.getUpdateStatus()).toMatchObject({ phase: 'downloaded', message: '存在正在运行的分析任务' })
    expect(mocks.launch).not.toHaveBeenCalled()
    mocks.launch.mockRejectedValueOnce(new Error('helper handoff failed'))
    const releaseAdmission = vi.fn()
    mocks.admission.mockResolvedValueOnce(releaseAdmission)
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    expect(releaseAdmission).toHaveBeenCalledOnce()
    expect(mocks.quit).not.toHaveBeenCalled()
  })
  it('excludes overlapping checks and imports and reopens ready result without downloading again', async () => {
    let resolveCheck!: () => void
    const wait = new Promise<void>(r => { resolveCheck = r })
    mocks.fetch.mockImplementationOnce(async () => { await wait; return Response.json(activeIndex) })
    const first = manager.downloadOnlineUpdate()
    expect((await manager.downloadOnlineUpdate()).phase).toBe('checking')
    expect((await manager.importPortableUpdatePackage()).phase).toBe('checking')
    resolveCheck()
    await first
    const count = mocks.fetch.mock.calls.length
    expect((await manager.downloadOnlineUpdate()).phase).toBe('downloaded')
    expect(mocks.fetch).toHaveBeenCalledTimes(count)
  })
  it('reports index and network failures without invoking installation', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('index changed'))
    expect((await manager.downloadOnlineUpdate()).phase).toBe('error')
    mocks.fetch.mockResolvedValueOnce(new Response('', { status: 403 }))
    expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'error', source: 'intranet', manual: true })
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    expect(mocks.launch).not.toHaveBeenCalled()
  })
})

async function enableIntranet(index = intranetIndex) {
  activeIndex = index
  mocks.fetch.mockImplementation(async (url: string) => url === intranetUrl || url === intranetUrl.replaceAll('%2F', '/') ? Response.json(activeIndex) : intranetResponses.has(url) ? new Response(new Uint8Array(intranetResponses.get(url)!)) : new Response('', { status: 404 }))
}

it('rejects a manually selected patch for a different baseline before preparing a candidate', async () => {
  mocks.currentVersion = version
  try {
    mocks.openFile.mockResolvedValueOnce({ canceled: false, filePaths: [join(root, 'dist', 'patch.zip')] })
    expect(await manager.importPortableUpdatePackage()).toMatchObject({
      phase: 'error', manual: true, packageType: 'patch', baseVersion, availableVersion: version,
      message: `此补丁仅适用于 ${baseVersion}，当前版本为 ${version}。`
    })
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
  } finally { mocks.currentVersion = baseVersion }
})

it('manually imports a signed patch and opens the shared workspace with OpenCode dependency edits', { timeout: 30_000 }, async () => {
  // Unlike the online fixture, this patch must bring its own updated helper.
  const install = join(root, 'offline-install')
  const generation = channel === 'stable' ? 2 : 0
  const active = generation ? join(install, 'versions', 'v123456789abc') : install
  const resources = join(active, 'resources')
  const patch = join(root, '手动导入 [patch].zip')
  await cp(join(root, 'base'), active, { recursive: true })
  await writeFile(join(resources, 'update/apply-portable-update.ps1'), '# previous helper')
  execFileSync(process.execPath, ['scripts/create-signed-portable-package.mjs', '--app-dir', active,
    '--private-key', join(root, 'private.pem'), '--output', join(root, 'offline-dist', `pangea-desktop-${baseVersion}-windows-x64-portable.zip`), '--version', baseVersion, '--channel', channel])
  execFileSync(process.execPath, ['scripts/create-signed-portable-patch.mjs', '--base-dir', active, '--target-dir', join(root, 'app'),
    '--private-key', join(root, 'private.pem'), '--output', patch, '--from-version', baseVersion, '--to-version', version, '--channel', channel])

  const workspace = join(install, 'launch-root')
  if (generation) {
    await mkdir(join(install, '.pangea-switch'))
    await writeFile(join(install, '.pangea-switch/current.json'), JSON.stringify({
      schema_version: 1, active: 'v123456789abc', previous: 'legacy', generation,
      version: baseVersion, transaction_id: 'a'.repeat(32), manifest_sha256: 'b'.repeat(64)
    }))
    await mkdir(join(workspace, 'pangea-data'), { recursive: true })
  }
  const previousRuntime = join(resources, 'pangea-runtime')
  const data = await ensurePangeaWorkspace(workspace, previousRuntime)
  const dependencies = JSON.stringify({ dependencies: { '@opencode-ai/plugin': '1.2.27' } }, null, 2)
  expect(Buffer.byteLength(dependencies)).toBe(63)
  const lock = '{"lockfileVersion":3,"packages":{"node_modules/@opencode-ai/plugin":{"version":"1.2.27"}}}'
  await writeFile(join(workspace, '.opencode/package.json'), dependencies)
  await writeFile(join(workspace, '.opencode/package-lock.json'), lock)
  const executable = process.execPath
  const originalResources = process.resourcesPath
  try {
    process.execPath = join(active, 'PANGEA Desktop.exe')
    Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })
    mocks.openFile.mockResolvedValueOnce({ canceled: false, filePaths: [patch] })
    expect(await manager.importPortableUpdatePackage()).toMatchObject({
      phase: 'downloaded', manual: true, packageType: 'patch', baseVersion, availableVersion: version
    })
    expect(mocks.launch).not.toHaveBeenCalled()
    vi.useFakeTimers()
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.quit).toHaveBeenCalledOnce()
    expect(mocks.fetch).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    process.execPath = executable
    Object.defineProperty(process, 'resourcesPath', { value: originalResources, configurable: true })
  }
  const [prepareHelper, preparePlan] = mocks.prepare.mock.calls[0]!
  const [helper, planPath] = mocks.launch.mock.calls[0]!
  const targetHelper = await readFile(resolve('build/apply-portable-update.ps1'))
  expect(await readFile(prepareHelper)).toEqual(targetHelper)
  expect(await readFile(helper)).toEqual(targetHelper)
  const prepared = JSON.parse(await readFile(preparePlan, 'utf8'))
  const plan = JSON.parse(await readFile(planPath, 'utf8'))
  expect(plan).toMatchObject({
    operation: 'activate', package_type: 'patch', expected_base_version: baseVersion, expected_version: version,
    candidate_id: prepared.candidate_id, package_path: prepared.package_path, expected_generation: generation,
    install_root: install, active_root: active
  })

  // Stand in for Windows slot creation with the staged ZIP's changed plugin and
  // baseline templates, then run the production workspace sync and marker writer.
  const zip = await unzipper.Open.file(plan.package_path)
  const plugin = '.opencode/plugins/pangea.ts'
  const replacement = zip.files.find(entry => entry.path === 'payload/resources/pangea-runtime/' + plugin)!
  const candidateResources = join(install, 'versions', plan.candidate_id, 'resources')
  const candidateRuntime = join(candidateResources, 'pangea-runtime')
  await cp(previousRuntime, candidateRuntime, { recursive: true })
  await writeFile(join(candidateRuntime, plugin), await replacement.buffer())
  const launch = await ensureLaunchRoot(plan.user_data_root, { resourcesPath: candidateResources })
  expect(launch).toBe(workspace)
  expect(await ensurePangeaWorkspace(launch, candidateRuntime, { trial: {
    id: 'b'.repeat(32), candidateId: plan.candidate_id, previousRoot: plan.active_root, generation: generation + 1,
    transactionPath: join(install, '.pangea-switch/transaction.json'), workerPid: process.pid, version, manifestSha256: 'c'.repeat(64)
  } })).toBe(data)
  expect(await readFile(join(workspace, plugin), 'utf8')).toBe('new plugin')
  expect(await readFile(join(workspace, '.opencode/package.json'), 'utf8')).toBe(dependencies)
  expect(await readFile(join(workspace, '.opencode/package-lock.json'), 'utf8')).toBe(lock)
  expect(await createPortableHealthReporter(plan.health_marker, version)()).toBe(true)
  expect(JSON.parse(await readFile(plan.health_marker, 'utf8'))).toMatchObject({ pid: process.pid, version })
})

it('generates query URLs and uses a real signed patch through the online install handoff', async () => {
  expect(intranetIndex.patches).toHaveLength(1)
  await enableIntranet()
  expect(await manager.checkForOnlineUpdate()).toMatchObject({ phase: 'available', source: 'intranet' })
  expect(mocks.fetch).toHaveBeenCalledTimes(3)
  expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'downloaded', source: 'intranet', packageType: 'patch', baseVersion, availableVersion: version })
  expect(mocks.fetch.mock.calls.every(([url]) => url.startsWith('https://pangea.rnd.huawei.com/'))).toBe(true)
  mocks.launch.mockImplementation(async (_: string, planPath: string) => {
    expect(JSON.parse(await readFile(planPath, 'utf8'))).toMatchObject({ package_type: 'patch', expected_version: version, expected_base_version: baseVersion })
  })
  vi.useFakeTimers()
  expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: true })
  expect(mocks.launch).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1000)
})
it('uses full package when the mirror has no patch for this baseline', async () => {
  await enableIntranet({ ...intranetIndex, patches: [] })
  expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'downloaded', source: 'intranet', packageType: 'full', availableVersion: version })
})
it('prepares the signed full package for the same target when the local patch baseline is unavailable', async () => {
  await enableIntranet()
  mocks.prepare.mockRejectedValueOnce(Object.assign(new Error('Missing original file'), { code: 'PATCH_BASE_UNAVAILABLE' }))
  expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'downloaded', source: 'intranet', packageType: 'full', availableVersion: version })
  expect(mocks.prepare).toHaveBeenCalledTimes(2)
  const plans = await Promise.all(mocks.prepare.mock.calls.map(async ([, planPath]) => JSON.parse(await readFile(planPath, 'utf8'))))
  expect(plans).toMatchObject([
    { operation: 'prepare', package_type: 'patch', package_channel: channel, expected_base_version: baseVersion, expected_version: version },
    { operation: 'prepare', package_type: 'full', package_channel: channel, expected_version: version }
  ])
  expect(mocks.admission).not.toHaveBeenCalled()
  expect(mocks.launch).not.toHaveBeenCalled()
  mocks.launch.mockImplementationOnce(async (_helper: string, planPath: string) => {
    expect(JSON.parse(await readFile(planPath, 'utf8'))).toMatchObject({
      operation: 'activate', package_type: 'full', expected_version: version, candidate_id: plans[1].candidate_id, package_path: plans[1].package_path
    })
  })
  vi.useFakeTimers()
  expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: true })
  expect(mocks.launch).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1000)
})
it('uses only the full package helper if the patch needs a damaged local helper', async () => {
  await enableIntranet()
  const installed = join(root, 'app', 'resources', 'update', 'apply-portable-update.ps1')
  const original = await readFile(installed)
  try {
    await writeFile(installed, 'damaged')
    expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'downloaded', packageType: 'full' })
    expect(mocks.prepare).toHaveBeenCalledOnce()
    expect(await readFile(mocks.prepare.mock.calls[0]![0])).toEqual(original)
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(mocks.admission).not.toHaveBeenCalled()
  } finally { await writeFile(installed, original) }
})

it('does not retry unrelated preparation failures with a full download or stop running work', async () => {
  await enableIntranet()
  mocks.prepare.mockRejectedValueOnce(new Error('Not enough disk space'))
  expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'error', source: 'intranet' })
  expect(mocks.prepare).toHaveBeenCalledOnce()
  expect(mocks.fetch.mock.calls.map(([url]) => url)).not.toContain(new URL(intranetIndex.full_url, intranetUrl).href)
  expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
  expect(mocks.admission).not.toHaveBeenCalled()
  expect(mocks.launch).not.toHaveBeenCalled()
  expect(mocks.quit).not.toHaveBeenCalled()
})
it('rejects modified mirrored patch bytes before installation', async () => {
  await enableIntranet()
  const patchUrl = new URL(intranetIndex.patches[0].url, intranetUrl).href
  const original = intranetResponses.get(patchUrl)!
  intranetResponses.set(patchUrl, Buffer.alloc(original.length))
  try {
    expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'error', source: 'intranet' })
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    expect(mocks.launch).not.toHaveBeenCalled()
  } finally { intranetResponses.set(patchUrl, original) }
})

it('rejects a broken internal signature even when the unsigned index hash is recomputed', async () => {
  const patchUrl = new URL(intranetIndex.patches[0].url, intranetUrl).href
  const original = intranetResponses.get(patchUrl)!
  const directory = await unzipper.Open.buffer(original)
  const archive = new ZipArchive({ zlib: { level: 9 } })
  const chunks: Buffer[] = []
  const completed = new Promise<Buffer>((resolve, reject) => {
    archive.on('data', chunk => chunks.push(Buffer.from(chunk)))
    archive.on('end', () => resolve(Buffer.concat(chunks)))
    archive.on('error', reject)
  })
  for (const entry of directory.files) archive.append(entry.path === 'pangea-patch-manifest.json.sig' ? Buffer.alloc(64).toString('base64') : await entry.buffer(), { name: entry.path })
  await archive.finalize()
  const tampered = await completed
  const index = structuredClone(intranetIndex)
  index.patches[0].size = tampered.length
  index.patches[0].sha256 = createHash('sha256').update(tampered).digest('hex')
  intranetResponses.set(patchUrl, tampered)
  try {
    await enableIntranet(index)
    expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'error', source: 'intranet', message: expect.stringMatching(/signature verification failed/) })
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(await manager.installImportedUpdate()).toEqual({ helperLaunched: false })
    expect(mocks.launch).not.toHaveBeenCalled()
  } finally { intranetResponses.set(patchUrl, original) }
})
it('ignores legacy GitHub configuration and registers no settings handlers', async () => {
  await mkdir(join(root, 'profile'), { recursive: true })
  await writeFile(join(root, 'profile', 'update-network.json'), JSON.stringify({ updateSource: 'github', proxyUrl: 'http://obsolete.invalid' }))
  expect(await manager.checkForOnlineUpdate()).toMatchObject({ phase: 'available', source: 'intranet' })
  expect(mocks.fetch.mock.calls.every(([url]) => new URL(url).origin === 'https://pangea.rnd.huawei.com')).toBe(true)
  manager.registerUpdateHandlers()
  const { ipcMain } = await import('electron')
  expect(vi.mocked(ipcMain.handle).mock.calls.map(([name]) => name)).not.toContain('updates:network-save')
})

it.each(['full', 'patch'])('revalidates and reuses the signed %s after restarting, then discards a damaged cache', async kind => {
  if (kind === 'patch') await enableIntranet()
  const reload = async () => {
    manager.stopUpdateManager()
    vi.resetModules()
    mocks.fetch.mockClear()
    mocks.prepare.mockClear()
    manager = await import('../src/main/update/update-manager')
    manager.startUpdateManager({ prepareToInstall: mocks.admission })
  }
  const preparePlan = async () => JSON.parse(await readFile(mocks.prepare.mock.calls[0]![1], 'utf8'))
  expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'downloaded', packageType: kind })
  const original = await preparePlan()
  await reload()
  expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'downloaded', packageType: kind })
  expect(mocks.fetch).toHaveBeenCalledTimes(3) // index, manifest and signature only
  expect(await preparePlan()).toMatchObject({ candidate_id: original.candidate_id, package_path: original.package_path })
  await reload()
  await writeFile(original.package_path, 'corrupt')
  expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'error' })
  expect(mocks.prepare).not.toHaveBeenCalled()
  expect(mocks.admission).not.toHaveBeenCalled()
  expect(await manager.downloadOnlineUpdate()).toMatchObject({ phase: 'downloaded', packageType: kind })
  expect((await preparePlan()).candidate_id).not.toBe(original.candidate_id)
})

it('carries curated notes from the generated index through check and download', async () => {
  const checked = await manager.checkForOnlineUpdate()
  expect(checked.releaseNotes?.features).toEqual(['更方便地查看更新说明'])
  expect(Number.isFinite(Date.parse(checked.publishedAt!))).toBe(true)
  expect((await manager.downloadOnlineUpdate()).releaseNotes).toEqual(checked.releaseNotes)
})
it('persists one automatic reminder per version while allowing manual viewing', async () => {
  await rm(join(root, 'profile', 'update-notice.json'), { force: true })
  manager.registerUpdateHandlers()
  await manager.checkForOnlineUpdate(false)
  const { ipcMain } = await import('electron')
  const handler = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === 'updates:claim-notice')![1]
  expect(handler({} as any, 'wrong')).toBe(false)
  expect(handler({} as any, version)).toBe(true)
  expect(handler({} as any, version)).toBe(false)
  manager.stopUpdateManager()
  vi.resetModules()
  manager = await import('../src/main/update/update-manager')
  manager.startUpdateManager({ prepareToInstall: mocks.admission })
  manager.registerUpdateHandlers()
  await manager.checkForOnlineUpdate(false)
  const { ipcMain: restartedIpc } = await import('electron')
  const restarted = vi.mocked(restartedIpc.handle).mock.calls.filter(([name]) => name === 'updates:claim-notice').at(-1)![1]
  expect(restarted({} as any, version)).toBe(false)
  expect(await manager.checkForOnlineUpdate(true)).toMatchObject({ phase: 'available', manual: true, releaseNotes: { features: ['更方便地查看更新说明'] } })
})

})
