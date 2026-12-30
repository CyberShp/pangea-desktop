import { lstat, mkdir, open, readdir, realpath, link, unlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { parse } from 'yaml'
import { isSkillName } from '@deepseek-ai/dsh-skill'
import { liveSkillKey } from 'dsh-pangea-companion/skill-library'
import { fingerprint } from './analysis-extensions.js'
import { changePackage, describeSkillFiles, installPackages, packageRows } from './skill-packages.js'
import { ExtensionError } from './skill-import.js'
import { buildDeclaration } from './build-skill.js'

export { ExtensionError }

export async function rootPath() {
  // No fallback to a real user profile, and no writes through a redirected root.
  if (!process.env.DSH_HOME) throw new ExtensionError('未设置隔离 DSH_HOME。', 503)
  const home = resolve(process.env.DSH_HOME)
  if (await realpath(home) !== home) throw new ExtensionError('DSH 目录不可用。', 503)
  const root = join(home, 'skills')
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (await realpath(root) !== root) throw new ExtensionError('Skills 目录不可用。', 503)
  return root
}

const valid = name => typeof name === 'string' && name.length <= 100 && isSkillName(name)
const activePath = (root, name) => join(root, name + '.md')

function singleFileWarnings(name, text) {
  const { warnings, missingScript } = describeSkillFiles(name, text, ['SKILL.md'])
  if (missingScript) warnings.push('请选择包含脚本的文件夹或 ZIP，按同名技能更新。')
  return warnings.length ? { warnings, missingScript } : {}
}

async function readFile(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 256 * 1024) throw new ExtensionError('仅管理 256 KB 以内的单文件技能。')
    return await file.readFile('utf8')
  } finally { await file.close() }
}

export async function skillRows(ctx, skills, signal, dataRoot = process.env.PANGEA_DATA_ROOT) {
  const root = await rootPath()
  const entries = []
  for (const { name, description, path, provider, invocation } of skills) {
    signal?.throwIfAborted()
    const row = { kind: 'skill', name, description, enabled: true,
      assistant:invocation?.modelInvocable === true, provider }
    entries.push(row)
    // Never manage an arbitrary path supplied by another provider.
    if (provider !== 'pangea-native' || !valid(name)) continue
    if (path === join(root, name, 'SKILL.md')) Object.assign(row, { native:true, path })
    if (path !== activePath(root, name)) continue
    try {
      const text = await readFile(path)
      const loaded = await ctx.skills.get(name, { signal: signal ?? AbortSignal.timeout(5000) })
      if (loaded?.path !== path || !loaded.content || !text.trimEnd().endsWith(loaded.content)) continue
      const details = singleFileWarnings(name, text)
      Object.assign(row, details, { id: fingerprint(['skill', path, text]), path, managed: true, removable:true, updatable:true,
        eligible: invocation?.modelInvocable === true && !details.missingScript, liveKey: liveSkillKey(path, text) })
    } catch { /* file changed, unavailable or not a standalone file */ }
  }
  signal?.throwIfAborted()
  for (const file of await readdir(root, { withFileTypes: true })) {
    const name = file.name.replace(/\.md\.disabled$/, '')
    if (!file.isFile() || name === file.name || !valid(name)) continue
    const path = join(root, file.name)
    const text = await readFile(path).catch(() => undefined)
    if (text !== undefined) entries.push({ kind: 'skill', name, id: fingerprint(['disabled', path, text]),
      path, bindingPath:activePath(root, name), enabled: false, managed: true, removable:true, ...singleFileWarnings(name, text) })
  }
  await packageRows(entries, root, dataRoot, signal)
  return entries
}

function parseSkill(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 256 * 1024 || text.includes('\0')) throw new ExtensionError('请选择 256 KB 以内的 SKILL.md 文件。')
  const lines = text.split(/\r?\n/)
  const stop = lines.indexOf('---', 1)
  let data
  if (lines[0] === '---' && stop > 1 && lines.slice(stop + 1).join('').trim()) {
    try { data = parse(lines.slice(1, stop).join('\n'), { maxAliasCount: 0 }) } catch { /* invalid */ }
  }
  if (!valid(data?.name) || typeof data.description !== 'string' || !data.description.trim()) {
    throw new ExtensionError('请检查 SKILL.md 的 YAML 文件头。需要短横线小写名称 name、说明 description 和正文。')
  }
  return { name: data.name, description: data.description.trim(), body: lines.slice(stop + 1).join('\n').trim() }
}

async function absent(path) {
  try { await lstat(path) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  throw new ExtensionError('同名文件已存在，未覆盖。', 409)
}

// link has no replacement semantics. Even a competing native edit cannot make
// an install overwrite a file. Disabled files end outside DSH’s *.md glob.
async function move(from, to) {
  try { await link(from, to) }
  catch (error) {
    if (error.code === 'EEXIST') throw new ExtensionError('同名文件已存在，未覆盖。', 409)
    throw error
  }
  await unlink(from)
}

async function waitForSkill(ctx, name, path, enabled, incoming) {
  for (let tries = 0; tries < 40; tries++) {
    const skill = await ctx.skills.get(name, { signal: AbortSignal.timeout(2000) })
    if (!enabled && skill?.path !== path) return true
    if (enabled && skill?.path === path && skill.content && (!incoming ||
      (skill.description === incoming.description && skill.content.replaceAll('\r\n', '\n') === incoming.body))) return true
    await sleep(100)
  }
  return false
}

async function backupSingle(ctx, root, { name, path, enabled, id }) {
  const expected = activePath(root, name) + (enabled ? '' : '.disabled')
  if (path !== expected || fingerprint([enabled ? 'skill' : 'disabled', path, await readFile(path)]) !== id) {
    throw new ExtensionError('文件已更改，请刷新。', 409)
  }
  const backup = join(root, name + '.' + randomUUID() + '.bak')
  await move(path, backup)
  try {
    if (enabled && !await waitForSkill(ctx, name, path, false)) throw new ExtensionError('正在刷新技能，请重试。',409)
  } catch (error) {
    await move(backup, path)
    throw error
  }
  return () => move(backup, path)
}

export async function writeSkill(ctx, entries, input) {
  const { action, id, text } = input
  const root = await rootPath()
  const existing = entries.find(s => s.kind === 'skill' && (s.managed || s.removable) && s.id && s.id === id)
  if (action === 'install-build') {
    return installPackages(root, entries, input, null, {
      validate({ name, files }) {
        const doc = parseSkill(files.get('SKILL.md').toString('utf8'))
        const scripts = new Map(files)
        // Root documentation (e.g. host-requirements.md) is installed only.
        // The process receives captured Python sources and platform.json.
        for (const path of scripts.keys()) if (/^[^/]+\.md$/i.test(path)) scripts.delete(path)
        scripts.delete('pangea.json')
        try {
          buildDeclaration(doc.name, files.get('pangea.json'), scripts)
        } catch (error) {
          if (error.code === 'INVALID_BUILD_PARAMETERS') throw new ExtensionError('请核对 pangea.json 中的 parameters 构建参数声明。')
          throw new ExtensionError('请核对技能名称、pangea.json 和 Python 脚本。独立取包技能需声明 scripts/fetch.py。可选的 platform.json 只能放在技能根目录或 scripts 目录中的一处。')
        }
        if (doc.name !== name) throw new ExtensionError('技能名称不匹配。')
      },
      async confirm(name, dest) {
        if (!await waitForSkill(ctx, name, join(dest, 'SKILL.md'), true)) {
          throw new ExtensionError('工作台未识别新技能，已撤销本次安装，请检查技能声明。',409)
        }
      },
    })
  }
  if (action === 'install-package') return installPackages(root, entries, input, item => backupSingle(ctx, root, item))
  if (existing?.package || action === 'restore-packages') {
    await changePackage(root, existing, action)
    if (existing?.native && action !== 'restore-packages' &&
        !await waitForSkill(ctx, existing.name, join(root, existing.name, 'SKILL.md'), action === 'enable')) {
      throw new ExtensionError('目录已更新，工作台技能列表尚未刷新，请重试。',409)
    }
    return
  }
  if (action === 'delete' && existing) { await backupSingle(ctx, root, existing); return }
  if (!['install','update','enable','disable','delete'].includes(action)) throw new ExtensionError('未知技能操作。')
  const add = action === 'install'
  const update = action === 'update'
  const incoming = add || update ? parseSkill(text) : null
  const name = add ? incoming.name : existing?.name
  if (update && (!existing?.enabled || incoming.name !== name)) throw new ExtensionError('更新文件必须与已启用的技能同名。', 409)
  if (!valid(name)) throw new ExtensionError('技能已更改，请先刷新。', 409)
  const enabled = add || update || action === 'enable'
  const path = activePath(root, name)
  const disabled = path + '.disabled'
  if (!update && enabled && entries.some(s => s.kind === 'skill' && s.name === name && (s.enabled || add))) {
    throw new ExtensionError('已存在同名技能。', 409)
  }
  const backup = update && join(root, name + '.' + randomUUID() + '.bak')
  if (incoming) {
    await absent(disabled)
    const stage = join(root, '.' + randomUUID() + '.tmp')
    const file = await open(stage, 'wx', 0o600)
    try {
      await file.writeFile(text)
      if (update) {
        if (fingerprint(['skill', path, await readFile(path)]) !== id) throw new ExtensionError('文件已更改，请刷新。', 409)
        await move(path, backup)
      }
      try { await move(stage, path) }
      catch (error) {
        if (backup) await move(backup, path)
        throw error
      }
    } finally {
      await file.close()
      await unlink(stage).catch(() => {})
    }
  } else {
    if (enabled === existing.enabled || existing.path !== (enabled ? disabled : path)) throw new ExtensionError('状态已更改，请刷新。', 409)
    await move(existing.path, enabled ? path : disabled)
  }
  // A definition can be cached while the watcher is settling. For a
  // replacement, require the new body and description, not only its path.
  if (await waitForSkill(ctx, name, path, enabled, incoming)) return
  if (enabled && (!incoming || await readFile(path) === text)) {
    await move(path, backup ? path + '.' + randomUUID() + '.rejected' : disabled)
    if (backup) await move(backup, path)
  }
  throw new ExtensionError(backup ? 'DSH 无法识别新文件，已保留原版本。' : 'DSH 尚未识别该技能，请检查文件头后刷新。', 409)
}
