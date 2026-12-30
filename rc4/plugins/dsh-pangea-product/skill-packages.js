import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { parse } from 'yaml'
import { directorySkills } from 'dsh-pangea-companion/skill-library'
import { fingerprint } from './analysis-extensions.js'
import { ExtensionError, maxFiles, readPackages } from './skill-import.js'

const changed = () => new ExtensionError('技能目录已更改，请刷新后重试。', 409)
const ownDir = root => join(root, '.pangea-skills')
const paused = root => join(ownDir(root), 'disabled')
const personal = () => process.env.PANGEA_LOCAL_SKILLS_ROOT
const defaultRoot = root => resolve(root, '..', '..', 'local-skills')
const registryKey = path => fingerprint(['registration', path])
const same = (a,b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const missing = error => { if (error.code !== 'ENOENT') throw error }
const stat = path => lstat(path).catch(missing)
const forget = file => unlink(file).catch(missing)

async function directory(path, create = false) {
  if (create) await mkdir(path, { mode:0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e })
  const info = await stat(path)
  if (!info) return false
  if (!info.isDirectory() || !same(await realpath(path), path)) throw changed()
  return info
}

// Hidden subdirectories are outside the product's skill-name grammar. Keep a
// transfer, a previous version and a disabled copy on the same volume.
async function subdir(root, name) {
  if (!await directory(root)) throw changed()
  await directory(ownDir(root), true)
  const path = join(ownDir(root), name)
  await directory(path, true)
  return path
}

async function move(from, to) {
  if (await stat(to)) throw changed()
  await rename(from, to)
}

async function backupPath(root, name) {
  const parent = await subdir(root, 'backups')
  return join(await mkdtemp(join(parent, Date.now() + '-')), name)
}

export function describeSkillFiles(name, raw, paths) {
  const executable = /[.](?:py|sh|bash|ps1|cmd|bat|m?js|cjs|ts|rb|pl)$/i
  const scripts = paths.filter(p => executable.test(p) || /^scripts\/[^.]+$/.test(p))
  const dependencies = paths.filter(p => /^(?:requirements[^/]*\.txt|pyproject\.toml|package\.json|Pipfile|environment\.ya?ml|go\.mod|Cargo\.toml)$/i.test(posix.basename(p)))
  const warnings = new Set()
  // Prose and examples can mention optional scripts. Only a declared
  // workflow entry point is a prerequisite for using the skill.
  const entry = name === 'coverage-query' ? 'scripts/coverage_query.py' : undefined
  const links = entry ? [entry] : []
  for (const match of raw.matchAll(/\]\(<?([^#)\n>]{1,1024})(?:>?(?:#[^)\n]{0,512})?)\)/g)) links.push(match[1].trim())
  for (const match of raw.matchAll(/(?:^|[\s'"`=(])(?:\.\/)?((?:scripts|references|assets)\/[\p{L}\p{N}._/-]+\.[A-Za-z0-9]+)/gu)) links.push(match[1])
  const names = new Set(paths)
  let missingScript = false
  for (const link of new Set(links)) {
    if (/^(?:[a-z]+:|\/|#)/i.test(link)) continue
    let path
    try { path = posix.normalize(decodeURIComponent(link)) } catch { continue }
    if (names.has(path) || path.endsWith('/') || !posix.extname(path)) continue
    const required = path === entry
    if (warnings.size < 12 || required && !missingScript) {
      warnings.add((required ? '缺少脚本 ' : '缺少引用文件 ') + path.slice(0, 200))
    }
    if (required) missingScript = true
  }
  return { scripts, dependencies, fileCount: paths.length, warnings:[...warnings], missingScript }
}

async function inspect(folder, signal) {
  const info = await directory(folder)
  if (!info) throw changed()
  const versions = []
  let count = 0
  async function walk(sub) {
    for (const entry of await readdir(join(folder, sub), { withFileTypes:true })) {
      signal?.throwIfAborted()
      const path = sub + entry.name
      if (++count > maxFiles * 2 || path.length > 1024) throw changed()
      if (entry.isDirectory()) await walk(path + '/')
      else if (entry.isFile()) {
        const data = await lstat(join(folder, path), { bigint:true })
        if (!data.isFile() || path === 'SKILL.md' && data.size > 1024 * 1024) throw changed()
        versions.push([path, data.size.toString(), data.mtimeNs.toString(), data.ctimeNs.toString()])
      } else throw changed()
    }
  }
  await walk('')
  if (!versions.some(([path]) => path === 'SKILL.md')) throw changed()
  const raw = (await readFile(join(folder, 'SKILL.md'), 'utf8')).replace(/^\uFEFF/, '')
  const header = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1]
  let description
  try { description = header && parse(header,{maxAliasCount:0})?.description } catch { /* legacy body */ }
  versions.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
  const paths = versions.map(([path]) => path)
  return {
    ...describeSkillFiles(basename(folder), raw, paths),
    description:typeof description === 'string' ? description : '',
    version:fingerprint([folder, raw, versions]),
    sourceFiles:paths,
    ownership:fingerprint([info.dev, info.ino, info.birthtimeMs]),
  }
}

// Project packages and pre-existing external mounts are registrations. Only
// this profile's own copies can be moved, even when the source is writable.
export async function packageRows(entries, root, dataRoot, signal, acceptFile) {
  const controls = join(ownDir(root), 'registrations')
  const flags = new Set(await directory(controls) ? await readdir(controls) : [])
  const rows = await directorySkills(dataRoot, acceptFile)
  const local = personal() && isAbsolute(personal()) && resolve(personal())
  for (const source of acceptFile ? [] : [local, root].filter(Boolean)) {
    const disabled = paused(source)
    if (!await directory(disabled).catch(() => false)) continue
    for (const item of await readdir(disabled, {withFileTypes:true})) {
      if (!item.isDirectory() || !/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(item.name)) continue
      rows.push({ name:item.name, file:join(disabled,item.name,'SKILL.md'), disabled:true,
        native:source === root, prefix:source === root ? '工作台' : '本地' })
    }
  }
  for (const row of entries.filter(row => row.native)) {
    rows.push({ name:row.name, file:row.path, description:row.description, native:true, prefix:'工作台', row })
  }
  for (const {name, file, description, prefix, warning, key, disabled, native, row, coverageOnly} of rows) {
    signal?.throwIfAborted()
    const folder = dirname(file)
    const base = native ? root : local
    const code = registryKey(file)
    if (flags.has(code + '.removed')) { entries.canRestorePackages = true; continue }
    let details
    try { details = await inspect(folder, signal) }
    catch {
      signal?.throwIfAborted()
      if (native) continue
      details = { warnings:['技能目录含链接、过大或暂时不可读，无法核对配套文件。'] }
    }
    // Legacy folders with non-standard names are external registrations.
    // Never move one into the managed backup or disabled directories.
    const owned = !!(!coverageOnly && base && details.version && folder === join(disabled ? paused(base) : base, name) &&
      (native || same(base, defaultRoot(root)) || flags.has(details.ownership + '.owned')))
    const inactive = disabled || flags.has(code + '.disabled')
    const enabled = !inactive && !warning
    const item = row || {kind:'skill', name}
    if (!row) entries.push(item)
    Object.assign(item, details, {
      description:warning || details.description || description || '', path:file, source:prefix + '目录包',
      bindingPath:disabled ? join(base, name, 'SKILL.md') : file,
      package:true, native, managed:!!(inactive || !warning), removable:true, updatable:owned && !native,
      unregisterOnly:!owned, enabled, eligible:enabled && !native && !coverageOnly && !details.missingScript,
      liveKey:enabled && !coverageOnly && !details.missingScript ? key : undefined,
      id:fingerprint(['package', file, key, details.version, !!inactive])
    })
  }
}

async function assertCurrent(item, signal) {
  const folder = dirname(item.path)
  if ((await inspect(folder, signal)).version !== item.version) throw changed()
  return folder
}

export async function changePackage(root, item, action) {
  if (action === 'restore-packages') {
    const controls = await subdir(root, 'registrations')
    for (const marker of await readdir(controls)) {
      if (/^[a-f0-9]{64}\.removed$/.test(marker)) await forget(join(controls, marker))
    }
    return
  }
  if (!item?.package || !item.removable || !['enable','disable','delete'].includes(action)) throw changed()
  if (action !== 'delete' && (!item.managed || item.enabled === (action === 'enable'))) throw changed()
  if (item.unregisterOnly) {
    const file = join(await subdir(root, 'registrations'), registryKey(item.path))
    if (action === 'enable') await forget(file + '.disabled')
    else await writeFile(file + (action === 'delete' ? '.removed' : '.disabled'), '', {flag:'wx'})
    return
  }
  const folder = await assertCurrent(item)
  const base = item.native ? root : resolve(personal())
  const target = action === 'delete' ? await backupPath(base, item.name)
    : join(action === 'disable' ? await subdir(base, 'disabled') : base, item.name)
  await move(folder, target)
}

function planPackages(entries, packages, { id, replacements }) {
  const existing = entries.filter(row => row.kind === 'skill')
  const conflicts = []
  for (const pkg of packages) {
    const rows = existing.filter(row => row.name.toLowerCase() === pkg.name.toLowerCase())
    if (!rows.length) continue
    const row = rows[0]
    if (rows.length !== 1 || row.name !== pkg.name || !(row.package ? row.updatable : row.managed)) {
      throw new ExtensionError(pkg.name + ' 已由其他来源管理，请先检查或移除同名注册。', 409)
    }
    pkg.previous = row
    conflicts.push({name:row.name, id:row.id})
  }
  const allowed = id ? [id] : replacements || []
  if (!Array.isArray(allowed) || allowed.length && (id && packages.length !== 1 ||
      allowed.length !== conflicts.length || !conflicts.every(c => allowed.includes(c.id)))) throw changed()
  if (conflicts.length && !allowed.length) {
    throw Object.assign(new ExtensionError('已存在同名技能，确认后会备份并替换。',409), {conflicts})
  }
}

export async function installPackages(root, entries, input, backupSingle, build) {
  const packages = await readPackages(input, { build:!!build })
  if (build) {
    if (packages.length !== 1 || input.id || input.replacements) throw new ExtensionError('请单独选择一个完整的构建或取包技能目录或 ZIP。')
    const [pkg] = packages
    build.validate(pkg)
    if (entries.some(item => item.kind === 'skill' && item.name.toLowerCase() === pkg.name.toLowerCase()) ||
        await stat(join(paused(root), pkg.name))) {
      throw new ExtensionError('已存在同名技能。请先解除绑定并移除旧版本。',409)
    }
  } else {
    planPackages(entries, packages, input)
    if (!personal() || !isAbsolute(personal())) throw new ExtensionError('个人技能目录不可用，请检查 Skills 页面显示的位置。')
  }
  const base = build ? root : resolve(personal())
  const external = !build && !same(base, defaultRoot(root))
  if (!await directory(base, !external)) throw new ExtensionError('个人技能目录不存在，请检查挂载位置。')
  const stage = await mkdtemp(join(await subdir(base, 'staging'), 'import-'))
  const undo = []
  try {
    for (const pkg of packages) {
      pkg.stage = join(stage, pkg.name)
      const target = pkg.previous?.enabled === false ? await subdir(base, 'disabled') : base
      pkg.dest = join(target, pkg.name)
      if (!pkg.previous?.package && await stat(pkg.dest)) throw changed()
      for (const [path, bytes] of pkg.files) {
        const file = join(pkg.stage, path)
        await mkdir(dirname(file), {recursive:true, mode:0o700})
        await writeFile(file, bytes, { flag:'wx', mode:/\.(?:sh|bash|py)$/.test(path) ? 0o700 : 0o600 })
      }
    }
    // Stage the entire batch first. A failure publishing any entry puts all
    // previous copies back and leaves unrelated packages untouched.
    for (const {name, previous, stage:src, dest} of packages) {
      if (previous?.package) {
        const folder = await assertCurrent(previous)
        if (folder !== dest) throw changed()
        const backup = await backupPath(base, name)
        await move(folder, backup)
        undo.push(() => move(backup, folder))
      } else if (previous) undo.push(await backupSingle(previous))
      await move(src, dest)
      undo.push(() => move(dest, src))
      if (build) await build.confirm(name, dest)
      if (external) {
        const {ownership} = await inspect(dest)
        const marker = join(await subdir(root, 'registrations'), ownership + '.owned')
        await writeFile(marker, '', {flag:'wx'})
        undo.push(() => forget(marker))
      }
    }
  } catch (error) {
    let restored = true
    for (const rollback of undo.reverse()) await rollback().catch(() => { restored = false })
    if (!restored) throw new ExtensionError('部分技能还原失败，原版本已保留在技能目录的备份中，请刷新核对。', 409)
    if (error instanceof ExtensionError) throw error
    throw new ExtensionError('无法导入技能包，请检查文件路径、目录权限和文件占用。')
  } finally { await rm(stage, {recursive:true, force:true, maxRetries:3}).catch(() => {}) }
}
