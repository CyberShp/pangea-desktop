import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { parseDocument } from 'yaml'

const MIB = 1024 * 1024
const OFF = { analysis: false, assistant: false }
const INVALID_CONFIG = '扩展配置损坏或版本不兼容，已保留原文件。'
const INVALID_PACKAGE = 'Skill 包含链接、特殊文件或不可读取的内容。'
const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const RESERVED_PATH = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const REFERENCE = /^(Bearer )?\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}$/
const isRecord = value => Object.prototype.toString.call(value) === '[object Object]'
const onlyKeys = (value, keys) => isRecord(value) && Object.keys(value).every(key => keys.includes(key))
const isLine = value => typeof value === 'string' && value.length <= 8192 && !/[\0\r\n]/.test(value)
const isSkillName = name => typeof name === 'string' && name.length <= 64 && SKILL_NAME.test(name) && !RESERVED_PATH.test(name)
const scopesValid = item => typeof item?.analysis === 'boolean' && typeof item?.assistant === 'boolean'
const distinct = entries => new Set(entries.map(item => item.name.toLowerCase())).size === entries.length

// Keep OS paths, pasted values and YAML parser excerpts out of renderer errors.
class ExtensionError extends Error {}
function check(ok, message) {
  if (!ok) throw new ExtensionError(message)
}
function safeError(error, fallback) {
  return error instanceof ExtensionError ? error : new ExtensionError(fallback)
}

function bindings(input, headers, environment) {
  check(isRecord(input) && Object.keys(input).length <= 64, 'MCP 的环境变量或请求头格式有误。')
  const keys = new Set()
  const result = []
  for (const [key, value] of Object.entries(input)) {
    const valid = headers ? /^[A-Za-z0-9_-]{1,128}$/ : /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
    const lower = key.toLowerCase()
    check(valid.test(key) && !keys.has(lower) && !['__proto__', 'constructor', 'prototype'].includes(lower),
      'MCP 的环境变量名或请求头名称无效或重复。')
    keys.add(lower)
    const ref = typeof value === 'string' && REFERENCE.exec(value)
    check(ref, '环境变量和请求头仅支持 ${NAME} 或 Bearer ${NAME} 引用，请勿填写凭据明文。')
    if (environment === undefined) {
      result.push([key, value])
    } else {
      const variable = ref[2]
      const resolved = environment && Object.hasOwn(environment, variable) && environment[variable]
      check(typeof resolved === 'string' && resolved.trim() && !resolved.includes('\0') &&
        (!headers || !/[\r\n]/.test(resolved)), '环境变量未设置或内容无效，请检查 ' + variable + '。')
      result.push([key, (ref[1] ?? '') + resolved])
    }
  }
  return Object.fromEntries(result)
}

function serverConfig(input, defaults, environment) {
  check(isRecord(input) && typeof input.name === 'string' && SERVER_NAME.test(input.name),
    'MCP 名称须为 1–32 个英文字母、数字、下划线或短横线。')
  check(input.name.toLowerCase() !== 'liveverify', 'liveverify 是内置 SSH MCP 的保留名称，请换一个名称。')
  // OpenCode names tools <server>_<tool>. The Desktop deny rule for
  // pangea_* would hide the entire server despite successful discovery.
  check(!/^pangea(?:_|$)/i.test(input.name), 'pangea 和 pangea_ 前缀由系统保留，请换用其他名称，例如 pangea-docs。')
  const { name, transport, analysis = defaults?.analysis, assistant = defaults?.assistant } = input
  const base = { name, transport, analysis, assistant }
  check(scopesValid(base), 'MCP 启用范围无效。')
  if (transport === 'stdio') {
    const { command, args = [], env = {} } = input
    check(isLine(command) && command.trim(), '请填写可执行文件名或完整路径。')
    check(Array.isArray(args) && args.length <= 256 && [...args].every(isLine), 'MCP 参数应为单行字符串列表，最多 256 项。')
    check(![command, ...args].some(arg => /(?:^|\s)--?(?:api[-_]?key|access[-_]?token|token|password|secret|authorization)(?:=|\s|$)/i.test(arg)),
      '请通过环境变量引用传递凭据，避免在命令行中保存密钥。')
    return { ...base, command: command.trim(), args: [...args], env: bindings(env, false, environment) }
  }
  check(transport === 'streamable-http', 'MCP 仅支持 stdio 或 Streamable HTTP。')
  const { url, headers = {} } = input
  let parsed
  if (isLine(url) && /^https?:\/\//i.test(url)) {
    try { parsed = new URL(url) } catch { /* report a generic error below */ }
  }
  check(parsed?.hostname && !parsed.username && !parsed.password && !/[?#\s\\]/.test(url) &&
    !url.split('/')[2].includes('@'), '请填写 HTTP(S) 地址，不能包含用户名、密码、查询参数或片段。')
  return { ...base, url, headers: bindings(headers, true, environment) }
}

// Only call immediately before use. Never write resolved values back to disk.
export function resolveExtensionServer(server, env = process.env) {
  return serverConfig(server, OFF, env)
}

async function directory(path) {
  check((await lstat(path)).isDirectory(), INVALID_PACKAGE)
}

function absoluteRoot(root) {
  check(typeof root === 'string' && root.trim() && !root.includes('\0'), '扩展管理目录未配置。')
  return resolve(root)
}

async function readRegular(path, limit, message) {
  const info = await lstat(path)
  check(info.isFile() && info.nlink === 1, INVALID_PACKAGE)
  check(info.size <= limit, message)
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await file.stat()
    check(opened.isFile() && info.ino === opened.ino && info.dev === opened.dev && opened.nlink === 1, INVALID_PACKAGE)
    check(opened.size <= limit, message)
    const data = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset)
      check(bytesRead > 0, '读取过程中检测到文件变化，请重试。')
      offset += bytesRead
    }
    return data
  } finally {
    await file.close()
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
async function skillDocument(path) {
  const data = await readRegular(path, MIB, 'SKILL.md 不能超过 1 MiB。')
  let text
  try { text = utf8.decode(data) } catch { throw new ExtensionError('SKILL.md 需要使用 UTF-8 编码。') }
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/.exec(text)
  check(match && match[1].length <= 32768 && !text.includes('\0') && text.slice(match[0].length).trim(),
    'SKILL.md 需要以 --- 分隔的 YAML 文件头，并包含非空正文。')
  let header
  try {
    const parsed = parseDocument(match[1], { logLevel: 'silent' })
    if (!parsed.errors.length && !parsed.warnings.length) header = parsed.toJS({ maxAliasCount: 0 })
  } catch { /* discard parser errors that include source excerpts */ }
  check(isRecord(header), 'SKILL.md 的 YAML 文件头格式无效。')
  const { name, description } = header
  check(isSkillName(name), 'Skill 的 name 须为 1–64 个小写字母、数字或分隔用的短横线。')
  check(typeof description === 'string' && description.trim() && description.length <= 4096,
    'SKILL.md 的 description 不能为空，最长 4096 字符。')
  for (const key of ['user-invocable', 'disable-model-invocation']) {
    if (Object.hasOwn(header, key)) {
      check(['boolean', 'number', 'string'].includes(typeof header[key]) && /^(?:true|false|yes|no|on|off|0|1)$/i.test(header[key]),
        'Skill 调用权限须使用布尔值。')
    }
  }
  check(!['disableModelInvocation', 'userInvocable', 'modelInvocable'].some(key => Object.hasOwn(header, key)),
    'Skill 调用权限字段只支持 disable-model-invocation 和 user-invocable。')
  const manual = /^(?:true|yes|on|1)$/i.test(header['disable-model-invocation'])
  const userInvocable = !/^(?:false|no|off|0)$/i.test(header['user-invocable'])
  return { text, body: text.slice(match[0].length).trim(), name, description: description.trim(), manual, userInvocable }
}

// Keep the strict v1 extensions.json readable when rolling back to 3.0.36.
// SSH stores a reference to one saved environment, never a server descriptor.
function sshBinding(environmentId, environmentUpdatedAt) {
  check(isLine(environmentId) && isLine(environmentUpdatedAt), '请选择有效的 SSH 环境。')
  if (environmentId || environmentUpdatedAt) {
    check(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(environmentId) && Number.isFinite(Date.parse(environmentUpdatedAt)),
      'SSH 环境信息不完整，请在环境管理中保存后刷新。')
  }
  return { environmentId, environmentUpdatedAt, ...OFF }
}

async function readSsh(root) {
  try {
    await directory(root)
    const data = await readRegular(join(root, 'ssh.json'), 32768, INVALID_CONFIG)
    const ssh = JSON.parse(utf8.decode(data))
    check(onlyKeys(ssh, ['environmentId', 'environmentUpdatedAt', 'analysis', 'assistant']) && scopesValid(ssh), INVALID_CONFIG)
    sshBinding(ssh.environmentId, ssh.environmentUpdatedAt)
    check(ssh.environmentId || (!ssh.analysis && !ssh.assistant), INVALID_CONFIG)
    return ssh
  } catch (error) {
    if (error.code === 'ENOENT') return sshBinding('', '')
    throw new ExtensionError('无法读取 SSH MCP 配置，已保留原文件。')
  }
}

export async function sshEnabled(root, binding, scope) {
  const current = await readSsh(absoluteRoot(root))
  return current[scope] === true && current.environmentId === binding.environmentId &&
    current.environmentUpdatedAt === binding.environmentUpdatedAt
}

async function loadManaged(root) {
  let data
  try {
    await directory(root)
    data = await readRegular(join(root, 'extensions.json'), 2 * MIB, INVALID_CONFIG)
  } catch (error) {
    if (error.code === 'ENOENT') return { revision: 'empty', servers: [], skills: [] }
    throw new ExtensionError('无法读取扩展配置，请检查文件类型、大小和权限，原文件已保留。')
  }
  try {
    const config = JSON.parse(utf8.decode(data))
    check(onlyKeys(config, ['version', 'servers', 'skills']) && config.version === 1 &&
      Array.isArray(config.servers) && Array.isArray(config.skills), INVALID_CONFIG)
    const servers = config.servers.map(server => {
      const normalized = serverConfig(server)
      check(onlyKeys(server, Object.keys(normalized)), INVALID_CONFIG)
      return normalized
    })
    const skills = config.skills
    for (const item of skills) {
      check(onlyKeys(item, ['name', 'id', 'analysis', 'assistant']) && isSkillName(item.name) && scopesValid(item) &&
        typeof item.id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(item.id), INVALID_CONFIG)
    }
    check(distinct(servers) && distinct(skills) && new Set(skills.map(item => item.id)).size === skills.length, INVALID_CONFIG)
    return { revision: createHash('sha256').update(data).digest('hex'), servers, skills }
  } catch { throw new ExtensionError(INVALID_CONFIG) }
}

async function load(root) {
  const [state, ssh] = await Promise.all([loadManaged(root), readSsh(root)])
  const revision = createHash('sha256').update(JSON.stringify([state.revision, ssh])).digest('hex')
  return { ...state, ssh, revision }
}

async function inspectSkill(base, folders, source, item, preview, assistantContent) {
  const path = join(base, ...folders, 'SKILL.md')
  // Preserve the saved switches even if the file is missing, so that the
  // user can revoke them. Runtime consumers exclude entries with an error.
  const result = { source, path, name: item?.name ?? folders.at(-1), description: '',
    analysis: item?.analysis ?? false, assistant: item?.assistant ?? false }
  try {
    let current = base
    await directory(current)
    for (const segment of folders) {
      current = join(current, segment)
      await directory(current)
    }
    const doc = await skillDocument(path)
    if (item) {
      check(doc.name === item.name, 'Skill 名称已变化，请重新导入。')
      check(!doc.manual, '此 Skill 仅允许手动调用。')
      if (assistantContent === true && item.assistant) {
        result.content = doc.body
        result.userInvocable = doc.userInvocable
      }
    }
    result.name = doc.name
    result.description = doc.description
    if (preview?.path === path) preview.text = doc.text
  } catch (error) {
    if (!item && error.code === 'ENOENT') return null
    result.error = safeError(error, '无法读取 SKILL.md，请检查文件和权限。').message
  }
  return result
}

async function snapshot(root, state, options, preview) {
  const skills = []
  for (const item of state.skills) {
    skills.push(await inspectSkill(root, ['skills', item.id, item.name], 'managed', item, preview, options.assistantContent))
  }
  // Windows portable installs may use junctions for launch-root and local-skills.
  // The host supplies those roots. Below them, do not traverse links.
  async function scan(base, folders, source) {
    try {
      const trusted = await realpath(base)
      let dir = trusted
      for (const segment of folders) {
        dir = join(dir, segment)
        await directory(dir)
      }
      for await (const entry of await opendir(dir)) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const row = await inspectSkill(dir, [entry.name], source, undefined, preview)
        if (row) skills.push(row)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw new ExtensionError('无法读取内置或本地 Skill 目录，请检查目录和权限。')
    }
  }
  if (options.workspace) {
    for (const folder of ['.agents', '.opencode']) await scan(options.workspace, [folder, 'skills'], 'builtin')
  }
  if (options.localSkills) await scan(options.localSkills, [], 'local')
  return { revision: state.revision, servers: state.servers, ssh: state.ssh, skills }
}

export async function readExtensions(root, options = {}) {
  root = absoluteRoot(root)
  return snapshot(root, await load(root), options)
}

export async function readExtensionSkill(root, path, options = {}) {
  root = absoluteRoot(root)
  const preview = { path }
  const result = await snapshot(root, await load(root), options, preview)
  const row = result.skills.find(skill => skill.path === path)
  check(row && typeof preview.text === 'string', row?.error ?? '请从当前技能列表选择要查看的 Skill。')
  return preview.text
}

async function copyPackage(source, target) {
  let count = 0
  let remaining = 32 * MIB
  async function copy(from, to, depth) {
    check(depth <= 16, 'Skill 目录层级超过 16 层。')
    await directory(from)
    await mkdir(to, { mode: 0o700 })
    for await (const entry of await opendir(from)) {
      check(++count <= 1024, 'Skill 包最多包含 1024 个文件和目录。')
      check(!/[\\:*?"<>|\0-\x1f]|[ .]$/.test(entry.name) && !RESERVED_PATH.test(entry.name),
        'Skill 包含不兼容 Windows 的文件名。')
      const src = join(from, entry.name)
      const dest = join(to, entry.name)
      if (entry.isDirectory()) {
        await copy(src, dest, depth + 1)
      } else {
        check(entry.isFile(), INVALID_PACKAGE)
        const data = await readRegular(src, remaining, 'Skill 包总大小不能超过 32 MiB。')
        remaining -= data.length
        const executable = (await lstat(src)).mode & 0o111
        await writeFile(dest, data, { flag: 'wx', mode: executable ? 0o700 : 0o600 })
      }
    }
  }
  await copy(source, target, 0)
}

async function removeCopy(root, id) {
  const parent = join(root, 'skills')
  const target = join(parent, id)
  await directory(parent)
  await directory(target)
  await rm(target, { recursive: true, force: true, maxRetries: 2 })
}

async function importSkill(root, directoryPath, catalog) {
  check(typeof directoryPath === 'string' && isAbsolute(directoryPath), '请选择包含 SKILL.md 的技能目录。')
  await directory(directoryPath)
  const source = await realpath(directoryPath)
  const destination = await realpath(root)
  const nested = (base, candidate) => {
    const path = relative(base, candidate)
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
  }
  check(!nested(source, destination) && !nested(destination, source), '请选择扩展管理目录之外的独立 Skill 包。')
  const path = join(source, 'SKILL.md')
  const doc = await skillDocument(path).catch(error => { throw safeError(error, '请选择直接包含 SKILL.md 的目录。') })
  check(!doc.manual, '此 Skill 仅允许手动调用，不能导入为模型技能。')
  check(!catalog.some(row => row.name.toLowerCase() === doc.name && !(row.source === 'local' && row.path === path)),
    '已存在同名 Skill，请更换名称或先移除托管副本。')
  const parent = join(root, 'skills')
  await mkdir(parent, { recursive: true, mode: 0o700 })
  await directory(parent)
  // Publish the new UUID only after copying and checking its contents. Readers
  // cannot discover an incomplete import, even if a previous copy was removed.
  const id = randomUUID()
  const staging = join(parent, id)
  await mkdir(staging, { mode: 0o700 })
  try {
    const target = join(staging, doc.name)
    await copyPackage(source, target)
    check((await skillDocument(join(target, 'SKILL.md'))).text === doc.text, '导入过程中 SKILL.md 发生了变化，请重试。')
    return { id, name: doc.name, ...OFF }
  } catch (error) {
    await removeCopy(root, id).catch(() => {})
    throw safeError(error, '复制 Skill 包失败，请检查目录、文件名和权限。')
  }
}

function findIndex(entries, name) {
  const index = entries.findIndex(item => item.name === name)
  check(index !== -1, '该项不存在或只读，请刷新后重试。')
  return index
}

async function change(root, action, options) {
  const state = await load(root)
  check(action?.revision === state.revision, '扩展设置已变化，请刷新后重试。')
  const { servers, skills } = state
  const catalog = await snapshot(root, state, options)
  let added, removed, confirmation
  switch (action.type) {
    case 'setSshEnvironment':
      state.ssh = sshBinding(action.environmentId, action.environmentUpdatedAt)
      break
    case 'saveServer': {
      const index = action.previousName ? findIndex(servers, action.previousName) : servers.length
      servers[index] = serverConfig(action.server, servers[index] ?? OFF)
      check(distinct(servers), '已存在同名 MCP 服务，请更换名称。')
      if (servers[index].analysis || servers[index].assistant) confirmation = servers[index]
      break
    }
    case 'removeServer':
      servers.splice(findIndex(servers, action.name), 1)
      break
    case 'setScope': {
      const { name, kind, scope, enabled } = action
      check(['server', 'skill', 'ssh'].includes(kind) && ['analysis', 'assistant'].includes(scope) && typeof enabled === 'boolean',
        '请选择有效的扩展类型和启用范围。')
      if (kind === 'ssh') {
        check(name === 'liveverify' && (!enabled || state.ssh.environmentId), '请先选择 SSH 环境。')
        state.ssh[scope] = enabled
        if (enabled) confirmation = { ...state.ssh, name, transport: 'ssh' }
        break
      }
      const records = kind === 'server' ? servers : skills
      const index = findIndex(records, name)
      if (kind === 'skill' && enabled) check(!catalog.skills[index].error, catalog.skills[index].error)
      records[index][scope] = enabled
      if (kind === 'server' && enabled) confirmation = records[index]
      break
    }
    case 'importSkill':
      added = await importSkill(root, action.directory, catalog.skills)
      skills.push(added)
      break
    case 'removeSkill':
      removed = skills.splice(findIndex(skills, action.name), 1)[0]
      break
    default:
      throw new ExtensionError('不支持的扩展管理操作。')
  }
  let committed = false
  try {
    const writeSsh = action.type === 'setSshEnvironment' || (action.type === 'setScope' && action.kind === 'ssh')
    const content = JSON.stringify(writeSsh ? state.ssh : { version: 1, servers, skills }, null, 2) + '\n'
    check(Buffer.byteLength(content) <= 2 * MIB, '扩展配置总大小不能超过 2 MiB。')
    if (confirmation && options.confirmServer) {
      try { await options.confirmServer(confirmation) }
      catch { throw new ExtensionError('已取消启用 MCP 服务，未保存更改。') }
    }
    // Do not leave a lock held across a native dialog or a large import.
    // Re-check the revision under the lock to preserve intervening changes.
    const file = join(root, 'extensions.json')
    await withFileLock(file, async () => {
      check((await load(root)).revision === state.revision, '扩展设置已变化，请刷新后重试。')
      await writeFileAtomic(writeSsh ? join(root, 'ssh.json') : file, content, { mode: 0o600 })
      committed = true
    })
  } catch (error) {
    if (committed) throw new ExtensionError('扩展配置已保存，但写入锁未释放，请刷新列表。')
    if (added) await removeCopy(root, added.id).catch(() => {})
    throw safeError(error, '保存扩展配置失败，请检查文件权限和剩余空间。')
  }
  // Removal first retires the manifest entry. Never delete an import source.
  if (removed) {
    await removeCopy(root, removed.id).catch(error => {
      if (error.code !== 'ENOENT') throw new ExtensionError('已移除 Skill 配置，但托管副本清理失败，请刷新列表。')
    })
  }
  return readExtensions(root, options)
}

export async function changeExtensions(root, action, options = {}) {
  try {
    root = absoluteRoot(root)
    await mkdir(root, { recursive: true, mode: 0o700 })
    await directory(root)
    return await change(root, action, options)
  } catch (error) {
    throw safeError(error, '扩展设置写入失败，请检查目录权限或等待其他操作完成后重试。')
  }
}
