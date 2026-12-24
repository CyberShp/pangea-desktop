import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ensurePangeaWorkspace,
  pangeaEnvironment,
  pangeaProductPaths
} from '../src/main/pangea-product'
import { retireBundledCodeSkill } from '../src/main/state/retired-skill'

const temporaryRoots: string[] = []
const legacySkill = join('.agents', 'skills', 'private-house-code')
const agentFixture = join(process.env.PANGEA_AGENT_ROOT || '.pangea-build/sources/pangea-agent', legacySkill)

async function writeRuntimeContracts(runtime: string): Promise<void> {
  await mkdir(join(runtime, 'docs'), { recursive: true })
  await writeFile(join(runtime, 'docs', 'source-first-cli-worker.md'), 'PANGEA CLI worker contract')
  await mkdir(join(runtime, '.agents', 'pangea'), { recursive: true })
  await writeFile(join(runtime, '.agents', 'pangea', 'dsh.md'), 'PANGEA worker contract')
  for (const directory of ['agents', 'commands', 'plugins', 'skills']) {
    await mkdir(join(runtime, '.opencode', directory), { recursive: true })
  }
  await writeFile(join(runtime, '.opencode', 'agents', 'pangea-agent.md'), 'PANGEA OpenCode coordinator')
  await writeFile(join(runtime, '.opencode', 'plugins', 'pangea.ts'), 'PANGEA OpenCode tools')
  await mkdir(join(runtime, '.opencode', 'skills', 'product-blackbox-test-case'))
  await writeFile(join(runtime, '.opencode', 'skills', 'product-blackbox-test-case', 'SKILL.md'), 'PANGEA test skill')
  await writeFile(join(runtime, '.opencode', 'package.json'), '{"dependencies":{}}\n')
  await writeFile(join(runtime, '.opencode', 'package-lock.json'), '{"lockfileVersion":3}\n')
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true })))
})

describe('PANGEA product runtime', () => {
  it('resolves installation-owned runtime resources', () => {
    expect(pangeaProductPaths('C:\\PANGEA\\resources')).toEqual({
      runtimeRoot: join('C:\\PANGEA\\resources', 'pangea-runtime'),
      pythonExecutable: join('C:\\PANGEA\\resources', 'pangea-python', 'python.exe'),
      manifestPath: join('C:\\PANGEA\\resources', 'pangea-manifest.json')
    })
  })

  it('materializes the managed agent rules and writable data layout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pangea-product-'))
    temporaryRoots.push(root)
    const runtime = join(root, 'runtime')
    const launch = join(root, 'launch')
    await writeRuntimeContracts(runtime)

    await mkdir(join(runtime, legacySkill), { recursive: true })
    await writeFile(join(runtime, legacySkill, 'SKILL.md'), 'development')
    const dataRoot = await ensurePangeaWorkspace(launch, runtime)
    expect(await readFile(join(launch, '.opencode/skills/product-blackbox-test-case/SKILL.md'), 'utf8')).toBe('PANGEA test skill')
    await expect(stat(join(launch, legacySkill))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(launch, 'docs', 'source-first-cli-worker.md'), 'utf8')).toBe('PANGEA CLI worker contract')
    expect(await readFile(join(launch, '.agents', 'pangea', 'dsh.md'), 'utf8')).toBe(
      'PANGEA worker contract'
    )
    expect(await readFile(join(launch, '.opencode', 'plugins', 'pangea.ts'), 'utf8')).toBe(
      'PANGEA OpenCode tools'
    )
    await expect(stat(join(launch, '.opencode', 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
    for (const directory of ['repositories', 'inbox', 'coverage', 'assets', 'runs', '.pangea']) {
      expect((await stat(join(dataRoot, directory))).isDirectory()).toBe(true)
    }
  })

  it('preserves user-authored skills and skips directory links', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pangea-user-skill-'))
    temporaryRoots.push(root)
    const linked = join(root, 'linked')
    const own = join(root, legacySkill)
    await mkdir(own, { recursive: true })
    await writeFile(join(own, 'SKILL.md'), 'local content')
    await mkdir(join(linked, '.agents'), { recursive: true })
    await symlink(join(root, '.agents', 'skills'), join(linked, '.agents', 'skills'), 'junction')
    await retireBundledCodeSkill(root)
    await retireBundledCodeSkill(linked)
    expect(await readFile(join(own, 'SKILL.md'), 'utf8')).toBe('local content')
  })

  // The Windows build checks out the locked Agent source before running this suite.
  // Do not vendor a second copy of the retired skill in Desktop's test fixtures.
  it.runIf(existsSync(agentFixture))('retires only the unmodified release after a successful switch or normal startup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pangea-retire-skill-'))
    temporaryRoots.push(root)
    const launch = join(root, 'launch')
    const runtime = join(root, 'runtime')
    const old = join(launch, legacySkill)
    const local = join(root, 'local-skills', 'private-house-code')
    await writeRuntimeContracts(runtime)
    await mkdir(join(launch, 'pangea-data'), { recursive: true })
    await cp(agentFixture, old, { recursive: true })
    await cp(agentFixture, local, { recursive: true })
    await ensurePangeaWorkspace(launch, runtime, { trial: {
      id: 'transaction', candidateId: 'candidate', workerPid: 1, transactionPath: 'transaction.json',
      previousRoot: root, generation: 1, version: 'next', manifestSha256: ''
    } })
    expect(existsSync(join(old, 'SKILL.md'))).toBe(true)
    await retireBundledCodeSkill(launch)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(join(local, 'SKILL.md'))).toBe(true)
    for (const ending of ['\n', '\r\n']) {
      await cp(agentFixture, old, { recursive: true })
      for (const file of await readdir(old, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue
        const target = join(file.parentPath, file.name)
        await writeFile(target, (await readFile(target, 'utf8')).replace(/\r?\n/g, ending))
      }
      await ensurePangeaWorkspace(launch, runtime)
      expect(existsSync(old)).toBe(false)
    }
    for (const name of ['custom.md', 'UPSTREAM.md', 'SKILL.md']) {
      await cp(agentFixture, old, { recursive: true })
      await writeFile(join(old, name), 'local edit')
      await ensurePangeaWorkspace(launch, runtime)
      expect(await readFile(join(old, name), 'utf8')).toBe('local edit')
      expect(existsSync(join(old, 'SKILL.md'))).toBe(true)
      await rm(old, { recursive: true })
    }
  })

  it('runs packaged initialization and leaves a fresh workspace ready for onboarding', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pangea-product-'))
    temporaryRoots.push(root)
    const runtime = join(root, 'runtime')
    const launch = join(root, 'launch')
    await writeRuntimeContracts(runtime)
    const calls: unknown[] = []

    const dataRoot = await ensurePangeaWorkspace(launch, runtime, {
      pythonExecutable: 'python.exe',
      desktopVersion: '1.2.3',
      runInitData: async (input) => {
        calls.push(input)
        await mkdir(join(launch, 'pangea-data', '.pangea'), { recursive: true })
      }
    })

    expect(calls).toEqual([{ pythonExecutable: 'python.exe', launchRoot: launch, runtimeRoot: runtime }])
    await expect(readFile(join(dataRoot, '.pangea', 'desktop-initialized.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('adopts existing user data without reopening first-use onboarding', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pangea-product-'))
    temporaryRoots.push(root)
    const runtime = join(root, 'runtime')
    const launch = join(root, 'launch')
    await writeRuntimeContracts(runtime)
    await mkdir(join(launch, 'pangea-data', 'repositories', 'existing-repo'), { recursive: true })

    const dataRoot = await ensurePangeaWorkspace(launch, runtime, {
      pythonExecutable: 'python.exe',
      desktopVersion: '2.0.0',
      runInitData: async () => undefined
    })
    const marker = JSON.parse(await readFile(join(dataRoot, '.pangea', 'desktop-initialized.json'), 'utf8'))
    expect(marker).toMatchObject({
      schema_version: 1,
      adopted_existing_data: true,
      desktop_version: '2.0.0'
    })
  })

  it('pins the embedded interpreter and source tree into the Harness environment', () => {
    const paths = pangeaProductPaths('/resources')
    const environment = pangeaEnvironment(paths, '/workspace', '/workspace/pangea-data', {
      PYTHONPATH: '/existing'
    }, '1.2.3')
    expect(environment).toMatchObject({
      PANGEA_RUNTIME_ROOT: join('/resources', 'pangea-runtime'),
      PANGEA_PYTHON: join('/resources', 'pangea-python', 'python.exe'),
      PANGEA_WORKSPACE_ROOT: '/workspace',
      PANGEA_DATA_ROOT: '/workspace/pangea-data',
      PANGEA_DESKTOP_VERSION: '1.2.3',
      PYTHONPATH: `${join('/resources', 'pangea-runtime', 'src')}${delimiter}/existing`
    })
  })
})


describe('private Skill and diagram runtime paths', () => {
  it('resolves beside installation and preserves explicit development overrides', () => {
    const paths = pangeaProductPaths('/install/resources')
    const env = pangeaEnvironment(paths, '/launch', '/data', {})
    expect(env.PANGEA_LOCAL_SKILLS_ROOT).toBe(join('/install', 'local-skills'))
    expect(env.PANGEA_ARCHIFY_ROOT).toBeUndefined()
    expect(env.PANGEA_NODE).toBe(join('/install', 'resources', 'app/node_modules/node/bin/node.exe'))
    expect(env.ARCHIFY_UPDATE_CHECK_DISABLED).toBeUndefined()
    expect(pangeaEnvironment(paths, '/launch', '/data', { PANGEA_LOCAL_SKILLS_ROOT: '/private' }).PANGEA_LOCAL_SKILLS_ROOT).toBe('/private')
  })
})
