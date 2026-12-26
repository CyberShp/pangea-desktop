import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { portableInstallRoot, type PortableTrial } from './state/portable-layout'
import { retireBundledCodeSkill } from './state/retired-skill'

const execFileAsync = promisify(execFile)
const DATA_DIRECTORIES = ['repositories', 'inbox', 'coverage', 'assets', 'runs', '.pangea'] as const
const MEANINGFUL_DATA_DIRECTORIES = ['repositories', 'inbox', 'coverage', 'assets', 'runs', 'methodologies', '.pangea'] as const
const OPENCODE_RUNTIME_DIRECTORIES = ['agents', 'commands', 'plugins', 'skills'] as const
const OPENCODE_DEPENDENCY_SEEDS = ['package.json', 'package-lock.json'] as const
export const PANGEA_DESKTOP_MARKER = 'desktop-initialized.json'

export interface PangeaWorkspaceOptions {
  trial?: PortableTrial
  pythonExecutable?: string
  desktopVersion?: string
  runInitData?: (input: {
    pythonExecutable: string
    launchRoot: string
    runtimeRoot: string
  }) => Promise<void>
}

export interface PangeaProductPaths {
  runtimeRoot: string
  pythonExecutable: string
  manifestPath: string
}
export function pangeaProductPaths(resourcesPath: string): PangeaProductPaths {
  return {
    runtimeRoot: join(resourcesPath, 'pangea-runtime'),
    pythonExecutable: join(resourcesPath, 'pangea-python', 'python.exe'),
    manifestPath: join(resourcesPath, 'pangea-manifest.json')
  }
}

// Match the companion's tasks-v1 reader. An absent index is normal on a new
// workspace. Invalid data must prevent trial confirmation without any writes.
export async function assertPortableTaskIndex(dshHome: string): Promise<void> {
  const path = join(dshHome, 'dsh-pangea-companion', 'tasks-v1.json')
  try {
    const index = JSON.parse(await readFile(path, 'utf8'))
    if (index?.version !== 1 || !index.tasks || typeof index.tasks !== 'object' || Array.isArray(index.tasks)) {
      throw new Error('任务索引格式错误。')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`无法读取原任务索引：${path}`, { cause: error })
  }
}

async function hasRegularFile(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`工作区文件类型不匹配：${path}`)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function existingFile(path: string): Promise<Buffer | undefined> {
  return await hasRegularFile(path) ? readFile(path) : undefined
}

/** Synchronize only packaged paths. Never walk or remove unlisted user files.
 * On trial, only the previous runtime's exact bytes can be replaced. */
async function syncRuntimeContracts(
  runtimeRoot: string, launchRoot: string, trial?: PortableTrial
): Promise<void> {
  const sourceFile = (path: string) => join(runtimeRoot, path)
  const targetFile = (path: string) => join(launchRoot, path)
  const ensureFolder = async (path: string) => {
    const target = targetFile(path)
    await mkdir(target, { recursive: true })
    if (!(await lstat(target)).isDirectory()) throw new Error(`工作区包含未知目录链接：${target}`)
  }
  const syncFile = async (path: string) => {
    const target = targetFile(path)
    const next = await readFile(sourceFile(path))
    const existing = await existingFile(target)
    if (existing?.equals(next)) return
    if (existing) {
      const prior = trial && await existingFile(join(trial.previousRoot, 'resources', 'pangea-runtime', path))
      if (!trial || prior?.equals(next)) {
        console.warn(`[desktop] 保留本地修改的工作区文件：${target}`)
        return
      }
      if (!prior?.equals(existing)) {
        throw new Error(`工作区文件的本地修改与新版模板冲突，已保留原文件：${target}。请将该文件移至工作区外备份后重试。`)
      }
    }
    const temporary = join(dirname(target), `.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, next, { flag: 'wx' })
      const latest = await existingFile(target)
      if (latest ? !existing?.equals(latest) : existing !== undefined) throw new Error(`工作区文件在升级期间发生变化：${target}`)
      await rename(temporary, target)
    } finally {
      await rm(temporary, { force: true })
    }
  }
  const syncDirectory = async (path: string): Promise<void> => {
    await ensureFolder(path)
    for (const entry of await readdir(sourceFile(path), { withFileTypes: true })) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) await syncDirectory(child)
      else if (entry.isFile()) await syncFile(child)
      else throw new Error(`工作区模板包含无效文件：${child}`)
    }
  }
  await ensureFolder('.agents')
  await syncDirectory(join('.agents', 'pangea'))
  await ensureFolder('docs')
  await syncFile(join('docs', 'source-first-cli-worker.md'))
  await ensureFolder('.opencode')
  for (const name of OPENCODE_RUNTIME_DIRECTORIES) await syncDirectory(join('.opencode', name))
  // OpenCode owns these files after creation. Trial snapshots omit them, so a
  // candidate must never seed or replace them, even when one is missing.
  for (const name of OPENCODE_DEPENDENCY_SEEDS) {
    const path = join('.opencode', name)
    const target = targetFile(path)
    if (await hasRegularFile(target) || trial) continue
    try {
      await copyFile(sourceFile(path), target, constants.COPYFILE_EXCL)
    } catch (error) {
      // OpenCode may have created its own copy since the existence check.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !await hasRegularFile(target)) throw error
    }
  }
}

export async function ensurePangeaWorkspace(
  launchRoot: string,
  runtimeRoot: string,
  options: PangeaWorkspaceOptions = {}
): Promise<string> {
  const agentsSource = join(runtimeRoot, '.agents')
  const openCodeSource = join(runtimeRoot, '.opencode')
  await readFile(join(agentsSource, 'pangea', 'dsh.md'), 'utf8')
  await readFile(join(openCodeSource, 'plugins', 'pangea.ts'), 'utf8')
  const dataRoot = join(launchRoot, 'pangea-data')
  const versionRoot = dirname(dirname(runtimeRoot))
  if (options.trial || portableInstallRoot(versionRoot) !== versionRoot) {
    // A candidate must open the existing workspace. Initializing a missing
    // one here would make a failed migration appear healthy.
    if (!(await lstat(dataRoot)).isDirectory()) throw new Error(`原工作区数据目录无效：${dataRoot}`)
    await readdir(dataRoot)
  }
  await syncRuntimeContracts(runtimeRoot, launchRoot, options.trial)
  if (options.trial) return dataRoot
  await retireBundledCodeSkill(launchRoot)
  const hadExistingData = await hasMeaningfulPangeaData(dataRoot)
  if (options.pythonExecutable) {
    await (options.runInitData ?? runPackagedInitData)({
      pythonExecutable: options.pythonExecutable,
      launchRoot,
      runtimeRoot
    })
  }

  await Promise.all(DATA_DIRECTORIES.map((name) => mkdir(join(dataRoot, name), { recursive: true })))
  await adoptOrRefreshInitializedWorkspace(dataRoot, hadExistingData, options.desktopVersion)
  return dataRoot
}

async function runPackagedInitData(input: {
  pythonExecutable: string
  launchRoot: string
  runtimeRoot: string
}): Promise<void> {
  await execFileAsync(
    input.pythonExecutable,
    ['-B', '-m', 'pangea_agent.cli.main', 'init-data'],
    {
      cwd: input.launchRoot,
      windowsHide: true,
      env: {
        ...process.env,
        PANGEA_RUNTIME_ROOT: input.runtimeRoot,
        PANGEA_WORKSPACE_ROOT: input.launchRoot,
        PANGEA_DATA_ROOT: join(input.launchRoot, 'pangea-data'),
        ...productEnvironmentPaths(input.runtimeRoot, process.env)
      }
    }
  )
}

async function directoryHasEntries(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length > 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function hasMeaningfulPangeaData(dataRoot: string): Promise<boolean> {
  for (const name of MEANINGFUL_DATA_DIRECTORIES) {
    if (await directoryHasEntries(join(dataRoot, name))) return true
  }
  return false
}

async function readDesktopMarker(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    return undefined
  }
}

async function writeDesktopMarker(
  dataRoot: string,
  value: Record<string, unknown>
): Promise<void> {
  const markerDirectory = join(dataRoot, '.pangea')
  await mkdir(markerDirectory, { recursive: true })
  const markerPath = join(markerDirectory, PANGEA_DESKTOP_MARKER)
  const temporaryPath = join(markerDirectory, `.${PANGEA_DESKTOP_MARKER}.${randomUUID()}.tmp`)
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    await rename(temporaryPath, markerPath)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
}

export async function adoptOrRefreshInitializedWorkspace(
  dataRoot: string,
  hadExistingData: boolean,
  desktopVersion?: string
): Promise<void> {
  const markerPath = join(dataRoot, '.pangea', PANGEA_DESKTOP_MARKER)
  const current = await readDesktopMarker(markerPath)
  if (!current && !hadExistingData) return

  const now = new Date().toISOString()
  await writeDesktopMarker(dataRoot, {
    schema_version: 1,
    ...current,
    initialized_at: typeof current?.initialized_at === 'string' ? current.initialized_at : now,
    adopted_existing_data: current ? current.adopted_existing_data === true : true,
    desktop_version: desktopVersion ?? current?.desktop_version ?? null,
    last_started_at: now
  })
}

// The updater inherits the old Desktop's environment. Strip only exact
// bundled entries for this installation, retaining external tools and paths.
function productEnvironmentPaths(runtimeRoot: string, inherited: NodeJS.ProcessEnv) {
  const install = portableInstallRoot(dirname(dirname(runtimeRoot)))
  const nodePath = 'app/node_modules/node/bin/node.exe'
  const matches = (path: string, relative: string) => {
    const full = resolve(path)
    const suffix = join('resources', relative)
    const root = suffix.split(sep).reduce(parent => dirname(parent), full)
    const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
    return key(full) === key(join(root, suffix)) &&
      key(portableInstallRoot(root)) === key(resolve(install))
  }
  const pythonPaths = (inherited.PYTHONPATH || undefined)?.split(delimiter)
    .filter(path => !path || !matches(path, join('pangea-runtime', 'src'))) ?? []
  return {
    PYTHONDONTWRITEBYTECODE: '1',
    PANGEA_LOCAL_SKILLS_ROOT: inherited.PANGEA_LOCAL_SKILLS_ROOT || join(install, 'local-skills'),
    PANGEA_NODE: inherited.PANGEA_NODE && !matches(inherited.PANGEA_NODE, nodePath)
      ? inherited.PANGEA_NODE : join(dirname(runtimeRoot), nodePath),
    PYTHONPATH: [join(runtimeRoot, 'src'), ...pythonPaths].join(delimiter)
  }
}

export function pangeaEnvironment(
  paths: PangeaProductPaths,
  launchRoot: string,
  dataRoot: string,
  inherited: NodeJS.ProcessEnv = process.env,
  desktopVersion?: string
): NodeJS.ProcessEnv {
  return {
    PANGEA_RUNTIME_ROOT: paths.runtimeRoot,
    ...productEnvironmentPaths(paths.runtimeRoot, inherited),
    PANGEA_PYTHON: paths.pythonExecutable,
    PANGEA_WORKSPACE_ROOT: launchRoot,
    PANGEA_DATA_ROOT: dataRoot,
    PANGEA_DESKTOP_VERSION: desktopVersion ?? inherited.PANGEA_DESKTOP_VERSION
  }
}
