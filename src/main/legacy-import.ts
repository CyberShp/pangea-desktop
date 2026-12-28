import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'

type Json = Record<string, unknown>
const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const fold = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
const within = (base: string, file: string) => {
  const rel = relative(fold(base), fold(file))
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
const taskIndex = join('dsh-pangea-companion', 'tasks-v1.json')
const dataTarget = join('work', 'pangea-data')
const destinations = { data: dataTarget, local: 'local-skills', skills: join('dsh', 'skills'), tasks: join('dsh', taskIndex) }
type Target = keyof typeof destinations
const stageName = '.pangea-legacy-import-v1'

export interface LegacyImportPreview {
  source: string
  layout: string
  repositories: number
  tasks: number
  reports: number
  skills: number
  settings: number
  paused: number
  alreadyImported: boolean
  roaming?: string
  revision: string
}

async function stat(file: string) {
  try {
    const s = await fs.lstat(file, { bigint: true })
    if (!s.isFile() && !s.isDirectory()) throw new Error('导入路径不能是链接或特殊文件，请选择实际目录：' + file)
    return s
  } catch (error) { if (!missing(error)) throw error }
}

// Check parent junctions as well as the leaf, including when the leaf doesn't exist yet.
async function checked(file: string, directory = true) {
  let parent = file
  const leaf = await stat(file)
  if (leaf && leaf.isDirectory() !== directory) throw new Error('旧数据路径类型不正确：' + file)
  while (!await stat(parent)) {
    if (dirname(parent) === parent) throw new Error('无法读取数据目录：' + file)
    parent = dirname(parent)
  }
  if (fold(await fs.realpath(parent)) !== fold(parent)) throw new Error('路径经过链接，请选择实际位置：' + file)
  return !!leaf
}
async function children(root: string) {
  return await checked(root) ? (await fs.readdir(root)).sort() : []
}
async function json(file: string) {
  if (!await checked(file, false)) return
  const value: unknown = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  if (!object(value)) throw new Error('数据文件格式错误：' + file)
  return value
}
async function save(file: string, value: unknown) {
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}

async function identify(source: string, home: string, roaming?: string) {
  if (!isAbsolute(source) || !isAbsolute(home)) throw new Error('请选择旧工作数据的绝对路径')
  const root = resolve(source)
  if (!await checked(root) || !await checked(home)) throw new Error('找不到旧数据或当前工作目录')
  const candidates = [join(root, 'instances', 'workbench', 'work'), join(root, 'work'),
    join(root, 'launch-root'), join(root, 'win-unpacked', 'launch-root')]
  if (['work', 'launch-root'].includes(basename(root).toLowerCase())) candidates.push(root)
  const found = []
  for (const workspace of candidates) {
    if (await checked(join(workspace, 'pangea-data'))) found.push(workspace)
  }
  if (!found.length && basename(root).toLowerCase() === 'pangea-data' &&
    ['work', 'launch-root'].includes(basename(dirname(root)).toLowerCase())) found.push(dirname(root))
  if (found.length !== 1) throw new Error(found.length ? '存在多个旧工作区，请选择具体工作区' : '未找到可识别的 PANGEA 工作区，请选择旧安装目录或工作数据目录')
  const workspace = found[0]!
  const data = join(workspace, 'pangea-data')
  const instance = dirname(workspace)
  if (within(instance, home) || within(home, instance)) throw new Error('旧工作区与当前实例不能相同或互相包含')
  const portable = basename(workspace).toLowerCase() === 'launch-root'
  const layout = portable ? '3.0.41 便携版' : basename(dirname(dirname(instance))).toLowerCase() === 'pangea-v16'
    ? '3.0.42 工作台' : '5.x 工作台'
  const profiles = portable ? [join(instance, 'profile', 'harness'), join(instance, 'data', 'profile', 'harness'),
    ...(basename(instance).toLowerCase() === 'win-unpacked' ? [join(dirname(instance), 'data', 'profile', 'harness')] : []),
    join(instance, 'harness'), join(instance, 'dsh')] : [join(instance, 'dsh')]
  let sharedProfile = false
  let dsh = profiles[0]!
  for (const path of profiles) {
    if (await checked(join(path, taskIndex), false) || await checked(join(path, 'skills'))) { dsh = path; break }
  }
  if (portable && !await checked(dsh) && roaming && isAbsolute(roaming)) {
    dsh = join(roaming, 'pangea-desktop', 'harness')
    sharedProfile = true
  }
  if (within(dsh, home) || within(home, dsh)) throw new Error('旧任务目录与当前实例重叠')
  return { workspace, data, layout, dsh, sharedProfile, local: join(instance, 'local-skills') }
}

type Roots = Awaited<ReturnType<typeof identify>>
type Mapping = Map<string, string>
const active = (value: unknown) => typeof value === 'string' && ['running', 'queued', 'starting', 'stopping', 'launching'].includes(value)
const interrupted = '从旧工作区导入，原执行归属尚未确认。请核对任务和模型后再手动继续。'
function detach(task: Json) {
  const paused = active(task.status) || active(task.execution_status)
  if (paused) Object.assign(task, { status: 'failed', execution_status: 'interrupted', launch_error_code: 'LEGACY_IMPORT_INTERRUPTED',
    launch_error: interrupted, terminal_error: interrupted })
  const attempts: unknown[] = Array.isArray(task.attempts) ? task.attempts : []
  for (const row of [task, ...attempts.filter(object)]) {
    for (const key of ['job_id', 'job_started_at', 'runtime_instance_id', 'owner_session_id', 'agent_session_id', 'process_id',
      'host_process_id', 'stop_operation', 'stop_requested_at', 'active_conversation_id', 'conversations']) delete row[key]
    if (active(row.execution_status)) Object.assign(row, { execution_status: 'interrupted', terminal_error: interrupted })
  }
  return paused
}

// Persisted paths may be Windows paths even when the backup is inspected on another platform.
function mapped(path: string, aliases: Mapping) {
  for (const [old, current] of aliases) {
    const windows = /^[A-Za-z]:[\\/]/.test(old)
    const rel = windows ? win32.relative(old, path) : relative(old, path)
    if (!(windows ? win32.isAbsolute(path) : isAbsolute(path)) || /^(?:\.\.(?:[\\/]|$)|[\\/]|[A-Za-z]:)/.test(rel)) continue
    return join(current, ...rel.split(/[\\/]/))
  }
}
function rebase(record: Json, aliases: Mapping) {
  return JSON.parse(JSON.stringify(record, (key, value) => {
    if (/^(?:password|passwd|credentials?|auth|authorization|(?:access_|refresh_)?token|api_?key|private_?key|secret|command|executable|env)$/i.test(key)) return
    return typeof value === 'string' && /(?:^|_)(?:workspace|root|path|dir|directory)$/.test(key)
      ? mapped(value, aliases) ?? value : value
  })) as Json
}
async function readTasks(roots: Roots, home: string, runs: Set<string>, aliases: Mapping) {
  const index = await json(join(roots.dsh, taskIndex))
  const tasks: Record<string, Json> = Object.create(null)
  let paused = 0
  if (!index) return { tasks, paused }
  if (index.version !== 1 || !object(index.tasks)) throw new Error('旧任务索引格式不正确，请先检查原数据')
  for (const [id, row] of Object.entries(index.tasks)) {
    if (!object(row) || row.task_id !== id) throw new Error('旧任务标识与索引不一致')
    const { workspace, data_root: data, run_id: run } = row
    if (typeof workspace !== 'string') continue
    const direct = fold(resolve(workspace)) === fold(roots.workspace) && (!data || typeof data === 'string' && fold(resolve(data)) === fold(roots.data))
    // A global 3.x profile can contain several unrelated installations. For a
    // moved private profile require both the original layout and the durable Run ID.
    if (!direct) {
      if (roots.sharedProfile || typeof run !== 'string' || !runs.has(run) ||
        win32.basename(workspace).toLowerCase() !== basename(roots.workspace).toLowerCase() ||
        typeof data !== 'string' || win32.relative(win32.join(workspace, 'pangea-data'), data)) continue
      aliases.set(workspace, join(home, 'work'))
    }
    if (detach(row)) paused++
    tasks[id] = rebase({ ...row, workspace: join(home, 'work'), data_root: join(home, dataTarget) }, aliases)
  }
  return { tasks, paused }
}

const remote = (url: string) => /^(?:https?:\/\/[^/@\s]+\/|ssh:\/\/(?:[\w.-]+@)?[^/@\s]+\/|(?:[\w.-]+@)?[\w.-]+:(?!:|\/\/))[^?#\s\\]+$/i.test(url)
async function settings(roots: Roots, aliases: Mapping) {
  const result: Record<string, Json> = Object.create(null)
  const config = join(roots.data, '.pangea')
  const folder = join(config, 'repository-settings')
  for (const name of [...(await children(folder)).filter(n => n.endsWith('.json')).map(n => join('repository-settings', n)), 'verify-settings.json']) {
    const input = await json(join(config, name))
    if (!input) continue
    const next: Json = {}
    for (const key of ['personal_branch', 'sync_branch', 'remote', 'remote_branch', 'base_ref', 'official_git_branch']) {
      if (typeof input[key] === 'string') next[key] = input[key]
    }
    if (typeof input.auto_sync === 'boolean') next.auto_sync = input.auto_sync
    for (const key of ['pipeline_url', 'official_git_url']) {
      const url = input[key]
      if (typeof url === 'string' && remote(url) && (key !== 'pipeline_url' || /^https?:\/\//.test(url))) next[key] = url
    }
    for (const key of ['git_path', 'knowledge_pack_dir', 'official_knowledge_pack_dir']) {
      if (typeof input[key] === 'string') next[key] = mapped(input[key], aliases)
    }
    // An unavailable external checkout must not redirect publication to the analysis clone.
    if (input.git_path && !next.git_path) {
      for (const key of ['personal_branch', 'remote', 'remote_branch', 'base_ref']) delete next[key]
    }
    if (Object.values(next).some(v => v !== undefined)) result[name] = next
  }
  return result
}

async function directories(folder: string) {
  const result = []
  for (const name of await children(folder)) {
    if (!name.startsWith('.pangea-import-') && (await stat(join(folder, name)))?.isDirectory()) result.push(name)
  }
  return result
}
async function skillNames(folder: string, single = false) {
  const list = []
  for (const name of await children(folder)) {
    if (single ? name.endsWith('.md') && (await stat(join(folder, name)))?.isFile()
      : (await stat(join(folder, name)))?.isDirectory() && await checked(join(folder, name, 'SKILL.md'), false)) list.push(name)
  }
  return list
}
const conflict = (path: string) => new Error('当前工作区已有数据，未覆盖。请使用空工作区：' + path)
async function empty(folder: string, remove = false) {
  const entry = await stat(folder)
  if (!entry) return
  if (!entry.isDirectory()) throw conflict(folder)
  for (const name of await fs.readdir(folder)) await empty(join(folder, name), remove)
  if (remove) await fs.rmdir(folder)
}
async function vacant(home: string, key: Target, remove = false) {
  const target = join(home, destinations[key])
  await checked(dirname(target))
  if (key !== 'tasks') return empty(target, remove)
  if (!await stat(target)) return
  const value = await json(target).catch(() => undefined)
  if (value?.version !== 1 || Object.keys(value).length !== 2 || !object(value.tasks) || Object.keys(value.tasks).length) throw conflict(target)
  if (remove) {
    const backup = join(home, stageName, 'empty-index.json')
    if (await stat(backup)) throw conflict(backup)
    await fs.rename(target, backup)
  }
}

async function identity(file: string) {
  const info = await stat(file)
  return info && String(info.dev) + '-' + String(info.ino)
}

async function plan(source: string, home: string, roaming?: string) {
  const roots = await identify(source, home, roaming)
  const stage = join(home, stageName)
  await checked(stage)
  const origin = digest([fold(roots.data), await identity(roots.data)])
  const receipt = await json(join(stage, 'completed.json'))
  const pending = await json(join(stage, 'prepared.json'))
  const started = await json(join(stage, 'started.json'))
  if (started ? started.origin !== origin || started.directory !== await identity(stage) : await stat(stage)) throw conflict(stage)
  const aliases: Mapping = new Map([[roots.workspace, join(home, 'work')]])
  const repoIds = await directories(join(roots.data, 'repositories'))
  const runs = new Set(await directories(join(roots.data, 'runs')))
  const history = await readTasks(roots, home, runs, aliases)
  const configs = await settings(roots, aliases)
  const project = await skillNames(join(roots.data, 'skills'))
  const local = await skillNames(roots.local)
  const skills = roots.sharedProfile ? [] : await skillNames(join(roots.dsh, 'skills'), true)
  let reports = 0
  for (const id of runs) {
    for (const file of ['report.md', 'report.html', '正式输出/完整分析报告.md', 'report-complete.json']) {
      if (await checked(join(roots.data, 'runs', id, file), false)) { reports++; break }
    }
  }
  const targets: Target[] = ['data']
  if (local.length) targets.push('local')
  if (skills.length) targets.push('skills')
  if (Object.keys(history.tasks).length) targets.push('tasks')
  if (!pending && !receipt) {
    for (const key of Object.keys(destinations) as Target[]) await vacant(home, key)
  }
  const preview: LegacyImportPreview = {
    source: resolve(source), layout: roots.layout, roaming,
    repositories: repoIds.length, tasks: Object.keys(history.tasks).length, paused: history.paused, reports,
    skills: project.length + local.length + skills.length, settings: Object.keys(configs).length,
    alreadyImported: !!receipt, revision: digest([origin, home, roots.dsh, repoIds, [...runs], reports, history, configs, project, local, skills])
  }
  return { preview, roots, stage, started, pending, origin, targets, aliases, history, configs, project, local, skills }
}
type Plan = Awaited<ReturnType<typeof plan>>

export async function previewLegacyImport(source: string, home: string, roaming?: string): Promise<LegacyImportPreview> {
  return (await plan(source, home, roaming)).preview
}

// Never install an old Git hook, filter, credential helper, include or custom transport.
// Keep normal refs and objects, plus the minimal settings for browsing and syncing.
function gitConfig(text: string) {
  const lines: Array<[string, string]> = []
  const unsafe = new Set<string>()
  let group = '', header = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      const m = /^\[(core|extensions|(?:remote|branch) "[\w./+-]+")\]$/i.exec(line)
      group = m ? m[1]!.split(' ')[0]!.toLowerCase() : ''
      header = line.toLowerCase()
      if (group) lines.push([header, line])
      continue
    }
    const pair = /^([\w-]+)\s*=\s*([^\s\\;#"]+)$/.exec(line)
    // Never drop just a push URL: Git would fall back to publishing to the fetch URL.
    if (group === 'remote' && /^(?:push)?url\b/i.test(line) && (!pair || !remote(pair[2]!))) unsafe.add(header)
    if (!pair) continue
    const key = pair[1]!.toLowerCase(), value = pair[2]!
    if (group === 'core' && /^(repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase)$/.test(key) &&
        /^(true|false|[01])$/i.test(value) ||
        group === 'extensions' && key === 'objectformat' && /^sha(1|256)$/.test(value) ||
        group === 'remote' && (key === 'fetch' || (key === 'url' || key === 'pushurl') && remote(value)) ||
        group === 'branch' && (key === 'remote' || key === 'merge')) lines.push([header, '\t' + line])
  }
  return lines.filter(([section]) => !unsafe.has(section)).map(([, line]) => line).join('\n') + '\n'
}

const privateName = /^(?:\.env(?:\..*)?|\.ssh|\.git-credentials|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|ed25519|ecdsa)|(?:credentials?|secrets?|tokens?|acp-workers|acp-runtime-v1|login|auth)\.json|.*\.(?:pem|pfx|p12|key))$/i
async function copyTree(source: string, out: string, aliases: Mapping, path: string, skill = false) {
  const name = basename(source)
  if (privateName.test(name) || name.startsWith('.pangea-import-') || name === '.gateway.json') return
  if (/^\.pangea\/live-verification\/[^/]+\/(?!record\.json$)/.test(path) ||
    /^runs\/[^/]+\/(?:worker-scratch|diagnostics|.*\.lock)(?:\/|$)/.test(path)) return
  const info = await stat(source)
  if (!info) throw new Error('导入期间源文件发生变化，请重新预览')
  if (skill && (info.isFile() && !/\.(?:md|txt|csv|rst)$/i.test(name) || /^(scripts?|templates?)$/i.test(name))) return
  if (/(?:^|\/)\.git\/(?:hooks|logs|worktrees|modules|config\.worktree|objects\/info\/(?:alternates|http-alternates)|FETCH_HEAD|COMMIT_EDITMSG|.*\.lock)(?:\/|$)/i.test(path)) return
  if (info.isDirectory()) {
    await fs.mkdir(out, { recursive: true })
    for (const child of await fs.readdir(source)) await copyTree(join(source, child), join(out, child), aliases, path + '/' + child, skill)
    return
  }
  if (name === '.git') return // linked worktrees must never write back to their old checkout
  if (/(?:^|\/)\.git\/config$/i.test(path)) {
    await fs.writeFile(out, gitConfig(await fs.readFile(source, 'utf8')), { flag: 'wx' })
  } else if (/^(?:runs\/[^/]+\/(?:progress|inputs\/(?:task-contract|source-manifest))|\.pangea\/(?:skill-runs\/[^/]+\/metadata|live-verification\/[^/]+\/record))\.json$/.test(path)) {
    const record = await json(source)
    if (!record) throw new Error('历史记录已变化，请重新预览')
    const updated = rebase(record, aliases)
    if (path.endsWith('/metadata.json')) delete updated.skill_root
    if (path.endsWith('/record.json') && active(updated.status)) Object.assign(updated, { status: 'failed', error: interrupted })
    await save(out, updated)
  } else await fs.copyFile(source, out, fs.constants.COPYFILE_EXCL)
}

async function stageData(p: Plan, payload: string) {
  const data = join(payload, 'data')
  await fs.mkdir(data, { recursive: true })
  // Only user data, never the old .agents template, DSH profile, device
  // credentials, connector policies, update packages or job/lock state.
  for (const folder of ['repositories', 'runs', 'assets', 'coverage', 'inbox', 'methodologies', 'knowledge-pack',
    'official-knowledge-pack', '.pangea/skill-runs', '.pangea/case-reviews', '.pangea/live-verification',
    '.pangea/live-skill-library', '.pangea/linked-repositories']) {
    const source = join(p.roots.data, folder)
    if (await checked(source)) await copyTree(source, join(data, folder), p.aliases, folder)
  }
  for (const [key, cfg] of Object.entries(p.configs)) await save(join(data, '.pangea', key), cfg)
  for (const dir of p.project) await copyTree(join(p.roots.data, 'skills', dir), join(data, 'skills', dir), p.aliases, dir, true)
  for (const dir of p.local) await copyTree(join(p.roots.local, dir), join(payload, 'local', dir), p.aliases, dir, true)
  if (p.skills.length) await fs.mkdir(join(payload, 'skills'))
  for (const name of p.skills) await copyTree(join(p.roots.dsh, 'skills', name), join(payload, 'skills', name), p.aliases, name, true)
  if (p.targets.includes('tasks')) await save(join(payload, 'tasks'), { version: 1, tasks: p.history.tasks })
}

// The desktop holds the exclusive instance lock for the entire import. All
// payloads are staged on the destination volume before any becomes visible.
// File IDs make a rename interrupted between two targets distinguishable
// from an unrelated file subsequently created in its place.
export async function importLegacyData(preview: LegacyImportPreview, home: string) {
  const p = await plan(preview.source, home, preview.roaming)
  if (p.preview.alreadyImported) return { alreadyImported: true }
  if (p.preview.revision !== preview.revision) throw new Error('旧工作区内容已变化，请重新预览后再确认')
  const payload = join(p.stage, 'payload')
  if (!p.started) {
    const init = await fs.mkdtemp(p.stage + '-')
    try {
      await save(join(init, 'started.json'), { source: preview.source, origin: p.origin, directory: await identity(init) })
      await fs.rename(init, p.stage)
    } catch (error) {
      await fs.rm(init, { recursive: true, force: true })
      throw error
    }
  }
  let prepared = p.pending
  const intent = join(p.stage, 'prepared.json')
  if (!prepared) {
    if (await checked(payload)) await fs.rm(payload, { recursive: true })
    await stageData(p, payload)
    const ids: Json = {}
    for (const key of p.targets) ids[key] = await identity(join(payload, key))
    prepared = { revision: preview.revision, ids }
    const tmp = join(p.stage, 'prepare.tmp')
    if (await checked(tmp, false)) await fs.unlink(tmp)
    await save(tmp, prepared)
    await fs.rename(tmp, intent)
  }
  if (prepared.revision !== preview.revision || !object(prepared.ids)) throw new Error('上次导入尚未完成，请使用原数据目录重试')
  await checked(payload)
  for (const key of p.targets) {
    const src = join(payload, key), target = join(home, destinations[key])
    const id = prepared.ids[key]
    await checked(dirname(target))
    if (typeof id !== 'string') throw conflict(target)
    if (!await stat(src)) {
      if (await identity(target) !== id) throw conflict(target)
      continue
    }
    if (await identity(src) !== id) throw conflict(target)
    await vacant(home, key, true)
    await fs.mkdir(dirname(target), { recursive: true })
    await fs.rename(src, target)
  }
  await fs.rename(intent, join(p.stage, 'completed.json'))
  return { alreadyImported: false }
}
