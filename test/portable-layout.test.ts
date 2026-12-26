import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  inspectPortableLaunch, portableTrialStatus, resolvePortableLayout, type PortableTrial
} from '../src/main/state/portable-layout'
import { ensureLaunchRoot, launchRootPath } from '../src/main/state/launch-root'
import { assertPortableTaskIndex, ensurePangeaWorkspace, pangeaEnvironment, pangeaProductPaths } from '../src/main/pangea-product'

const candidate = 'v123456789abc'
const previous = 'v987654321abc'
const version = '3.0.35'
const exe = 'PANGEA Desktop.exe'
const id = 'b'.repeat(32)
const parent = 421
let root: string
let active: string
let state: string
let marker: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pangea-测试-V-'))
  state = join(root, '.pangea-switch')
  active = join(root, 'versions', candidate)
  marker = join(root, 'profile', 'updates', 'run-1', 'healthy.json')
  await mkdir(state)
  await mkdir(active, { recursive: true })
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function publish(overrides: Record<string, unknown> = {}) {
  await writeFile(join(state, 'current.json'), JSON.stringify({
    schema_version: 1, active: candidate, previous: 'legacy', transaction_id: id,
    version, generation: 1, manifest_sha256: 'c'.repeat(64), ...overrides
  }))
}

async function prepareTrial(generation = 0): Promise<PortableTrial> {
  await writeFile(join(state, 'transaction.json'), JSON.stringify({
    schema_version: 2, id, state: 'testing', candidate_id: candidate, target_version: version,
    worker_pid: parent, health_marker: marker, snapshot_ready: true,
    source_id: generation ? previous : 'legacy', generation, manifest_sha256: 'c'.repeat(64)
  }))
  const launch = inspectPortableLaunch(resolvePortableLayout(join(active, exe)), version, marker, parent)
  if (launch.kind !== 'trial') throw new Error('trial expected')
  return launch.trial
}

describe('Windows portable launch selection', () => {
  it('uses flat roots before migration, the same workspace after migration, and a distinct active root', async () => {
    const legacy = resolvePortableLayout(join(root, exe))
    expect(legacy).toEqual({ installRoot: root, activeRoot: root, generation: 0, managed: false })
    expect(inspectPortableLaunch(legacy, version, undefined).kind).toBe('current')
    const first = await ensureLaunchRoot('user', { resourcesPath: join(root, 'resources') })
    await publish()
    const migrated = resolvePortableLayout(join(active, exe))
    expect(migrated).toEqual({ installRoot: root, activeRoot: active, generation: 1, managed: true })
    expect(inspectPortableLaunch(migrated, version, undefined).kind).toBe('current')
    expect(await ensureLaunchRoot('user', { resourcesPath: join(active, 'resources') })).toBe(first)
    await expect(stat(join(active, 'launch-root'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('requires both the correct updater and health marker during trial', async () => {
    const trial = await prepareTrial()
    expect(trial).toMatchObject({ id, previousRoot: root, candidateId: candidate, generation: 1 })
    const layout = resolvePortableLayout(join(active, exe))
    expect(() => inspectPortableLaunch(layout, version, marker, parent + 1)).toThrow()
    expect(() => inspectPortableLaunch(layout, version, undefined, parent)).toThrow()
    expect(() => inspectPortableLaunch(layout, '3.0.34', marker, parent)).toThrow()
    expect(() => inspectPortableLaunch(resolvePortableLayout(join(root, exe)), version, undefined)).toThrow()
    expect(portableTrialStatus(trial, () => true)).toBe('pending')
    expect(portableTrialStatus(trial, () => false)).toBe('aborted')
    await publish()
    expect(portableTrialStatus(trial, () => false)).toBe('committed')
  })

  it('does not unlock on a stale transaction, version, generation or candidate', async () => {
    await publish({ active: previous, generation: 8, transaction_id: 'a'.repeat(32), version: '3.0.34' })
    const trial = await prepareTrial(8)
    expect(trial.previousRoot).toBe(join(root, 'versions', previous))
    expect(trial.generation).toBe(9)
    for (const change of [
      { transaction_id: 'd'.repeat(32) }, { generation: 8 }, { active: previous },
      { version: '3.0.34' }, { manifest_sha256: 'b'.repeat(64) }
    ]) {
      await publish({ generation: 9, ...change })
      expect(portableTrialStatus(trial, () => false)).toBe('aborted')
    }
    await publish({ generation: 9 })
    expect(portableTrialStatus(trial, () => false)).toBe('committed')
  })

  it('blocks launches before the snapshot and refuses a journal inconsistent with the pointer', async () => {
    const trial = await prepareTrial()
    const journal = async (patch: Record<string, unknown>) => {
      const record = JSON.parse(await readFile(trial.transactionPath, 'utf8'))
      await writeFile(trial.transactionPath, JSON.stringify({ ...record, ...patch }))
    }
    const launch = () => inspectPortableLaunch(resolvePortableLayout(join(active, exe)), version, marker, parent)
    await journal({ state: 'switching' })
    expect(launch).toThrow()
    await journal({ state: 'testing', snapshot_ready: false })
    expect(launch).toThrow()
    await journal({ state: 'committed' })
    expect(launch).toThrow()
    await publish()
    expect(launch().kind).toBe('current')
    await journal({ id: 'a'.repeat(32) })
    expect(launch).toThrow()
  })

  it('routes a direct old-version launch through the stable entry', async () => {
    await publish({ active: previous })
    const layout = resolvePortableLayout(join(active, exe))
    expect(inspectPortableLaunch(layout, version, undefined)).toEqual({ kind: 'redirect', executable: join(root, exe) })
  })

  it('does not silently treat a missing, malformed or linked switch as a fresh install', async () => {
    const layout = resolvePortableLayout(join(active, exe))
    expect(() => inspectPortableLaunch(layout, version, undefined)).toThrow()
    await publish({ active: '../unexpected' })
    expect(() => resolvePortableLayout(join(active, exe))).toThrow()
    await rm(state, { recursive: true })
    await symlink(active, state, 'junction')
    expect(() => resolvePortableLayout(join(active, exe))).toThrow()
  })

  it('preserves an existing workspace junction without creating an empty replacement', async () => {
    const runtime = { resourcesPath: join(active, 'resources') }
    const workspace = launchRootPath('user', runtime)
    await expect(ensureLaunchRoot('user', runtime)).rejects.toMatchObject({ code: 'ENOENT' })
    const external = join(root, 'external')
    await mkdir(external)
    await symlink(external, workspace, 'junction')
    expect(await ensureLaunchRoot('user', runtime)).toBe(join(root, 'launch-root'))
    await writeFile(join(external, 'run'), 'original')
    expect(await readFile(join(workspace, 'run'), 'utf8')).toBe('original')
  })
})

describe('shared workspace and independent runtimes', () => {
  it('checks a missing, populated or damaged task index using the companion schema without rewriting it', async () => {
    const path = join(root, 'dsh-pangea-companion', 'tasks-v1.json')
    await mkdir(join(root, 'dsh-pangea-companion'))
    await assertPortableTaskIndex(root)
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    await writeFile(path, JSON.stringify({ version: 1, tasks: { run: {} } }))
    await assertPortableTaskIndex(root)
    for (const broken of ['{', 'null', '{"version":1,"tasks":[]}', '{"version":2,"tasks":{}}']) {
      await writeFile(path, broken)
      await expect(assertPortableTaskIndex(root)).rejects.toThrow('任务索引')
      expect(await readFile(path, 'utf8')).toBe(broken)
    }
  })

  it('drops obsolete embedded paths while retaining external Node, skills and Python paths', () => {
    const bundled = (base: string) => join(base, 'resources', 'app', 'node_modules', 'node', 'bin', 'node.exe')
    const python = (base: string) => join(base, 'resources', 'pangea-runtime', 'src')
    const env = (base: string, incoming: NodeJS.ProcessEnv) => pangeaEnvironment(
      pangeaProductPaths(join(base, 'resources')), join(root, 'launch-root'), join(root, 'data'), incoming
    )
    const prior = join(root, 'versions', previous)
    for (const base of [root, prior]) {
      const next = env(active, { PANGEA_NODE: bundled(base), PYTHONPATH: [python(base), 'outside'].join(delimiter) })
      expect(next.PYTHONDONTWRITEBYTECODE).toBe('1')
      expect(next.PANGEA_NODE).toBe(bundled(active))
      expect(next.PYTHONPATH).toBe([python(active), 'outside'].join(delimiter))
      expect(next.PANGEA_LOCAL_SKILLS_ROOT).toBe(join(root, 'local-skills'))
      expect(env(base, next).PANGEA_NODE).toBe(bundled(base))
    }
    const custom = { PANGEA_NODE: bundled(join(root, 'external')), PANGEA_LOCAL_SKILLS_ROOT: join(root, 'private') }
    expect(env(active, custom)).toMatchObject(custom)
  })

  async function prepareWorkspace() {
    const trial = await prepareTrial()
    const workspace = join(root, 'launch-root')
    const runtime = (base: string) => join(base, 'resources', 'pangea-runtime')
    for (const base of [root, active]) {
      const prefix = runtime(base)
      for (const dir of ['.agents/pangea', 'docs', '.opencode/plugins', '.opencode/agents', '.opencode/skills', '.opencode/commands']) {
        await mkdir(join(prefix, dir), { recursive: true })
      }
      await writeFile(join(prefix, '.agents/pangea/dsh.md'), 'shared')
      await writeFile(join(prefix, 'docs/source-first-cli-worker.md'), 'worker')
      await writeFile(join(prefix, '.opencode/plugins/pangea.ts'), base === root ? 'v1' : 'v2')
      await writeFile(join(prefix, '.opencode/package.json'), '{}')
      await writeFile(join(prefix, '.opencode/package-lock.json'), '{}')
    }
    await mkdir(workspace)
    await expect(ensurePangeaWorkspace(workspace, runtime(active), { trial })).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(workspace, '.opencode'))).rejects.toMatchObject({ code: 'ENOENT' })
    const data = await ensurePangeaWorkspace(workspace, runtime(root))
    const start = () => ensurePangeaWorkspace(workspace, runtime(active), {
      trial, pythonExecutable: 'python.exe', runInitData: async () => { throw new Error('unexpected init') }
    })
    return { workspace, data, start, candidateRuntime: runtime(active), previousRuntime: runtime(root) }
  }

  it('seeds only missing OpenCode dependency files outside trial and never replaces existing copies', async () => {
    const { workspace, data, start, candidateRuntime } = await prepareWorkspace()
    const pkg = join(workspace, '.opencode/package.json')
    const lock = join(workspace, '.opencode/package-lock.json')
    for (const target of [pkg, lock]) expect(await readFile(target, 'utf8')).toBe('{}')
    const dependency = JSON.stringify({ dependencies: { '@opencode-ai/plugin': '1.2.27' } }, null, 2)
    expect(Buffer.byteLength(dependency)).toBe(63)
    await writeFile(pkg, dependency)
    await writeFile(lock, 'local lock')
    await writeFile(join(candidateRuntime, '.opencode/package-lock.json'), 'new lock template')
    await expect(start()).resolves.toBe(data)
    expect(await readFile(pkg, 'utf8')).toBe(dependency)
    expect(await readFile(lock, 'utf8')).toBe('local lock')
    await rm(lock)
    await expect(start()).resolves.toBe(data)
    await expect(stat(lock)).rejects.toMatchObject({ code: 'ENOENT' })
    await ensurePangeaWorkspace(workspace, candidateRuntime)
    expect(await readFile(pkg, 'utf8')).toBe(dependency)
    expect(await readFile(lock, 'utf8')).toBe('new lock template')
  })

  it('keeps local edits when the template is unchanged and reports a conflicting new template', async () => {
    const { workspace, data, start, candidateRuntime, previousRuntime } = await prepareWorkspace()
    const path = '.agents/pangea/dsh.md'
    const local = join(workspace, path)
    await writeFile(local, 'custom rules')
    await expect(start()).resolves.toBe(data)
    expect(await readFile(local, 'utf8')).toBe('custom rules')
    await writeFile(join(candidateRuntime, path), 'updated rules')
    await expect(start()).rejects.toThrow(/本地修改.*冲突.*dsh\.md/)
    await rm(join(previousRuntime, path))
    await expect(start()).rejects.toThrow(/本地修改.*冲突.*dsh\.md/)
    expect(await readFile(local, 'utf8')).toBe('custom rules')
  })

  it('updates only changed packaged files and defers initialization until publication', async () => {
    const { workspace, data, start } = await prepareWorkspace()
    const local = join(workspace, '.opencode/skills/custom')
    await writeFile(local, 'keep')
    const unchanged = join(workspace, '.agents/pangea/dsh.md')
    const old = await stat(unchanged)
    const changed = join(workspace, '.opencode/plugins/pangea.ts')
    await writeFile(changed, 'user change')
    await expect(start()).rejects.toThrow('本地修改')
    expect(await readFile(changed, 'utf8')).toBe('user change')
    await writeFile(changed, 'v1')
    expect(await start()).toBe(data)
    expect(await readFile(changed, 'utf8')).toBe('v2')
    expect(await readFile(local, 'utf8')).toBe('keep')
    expect((await stat(unchanged)).ino).toBe(old.ino)
    await expect(stat(join(data, '.pangea/desktop-initialized.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
