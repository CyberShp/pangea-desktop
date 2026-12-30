import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isSkillName } from '@deepseek-ai/dsh-skill'
import { parameterSchema, parameterValues } from 'dsh-pangea-companion/build-parameters'

const win = process.platform === 'win32'
const samePath = (a, b) => win ? a.toLowerCase() === b.toLowerCase() : a === b
const script = /^[A-Za-z_][A-Za-z0-9_]{0,95}\.py$/
const actions = ['start', 'status', 'artifacts', 'cancel']
const check = ok => { if (!ok) throw new Error('构建技能不可用。') }
const maxBytes = 256 * 1024
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const fetchEntry = 'scripts/fetch.py'
const platformPaths = ['platform.json', 'scripts/platform.json']
export const buildErrors = {
  ADAPTER_NOT_CONFIGURED: '请先配置构建服务。',
  INVALID_BUILD_PARAMETERS: '构建参数与当前 Skill 声明不符，请核对后重试。',
  INVALID_STATE_DIR: '构建状态目录不可用，请检查工作台数据目录。',
  PLATFORM_NETWORK: '构建平台网络异常，可继续原有请求。',
  ARTIFACT_QUERY_FAILED: '查询构建产物失败，可重试。',
  CHECKOUT_QUERY_FAILED: '查询检出记录失败，可重试。',
  FETCH_NETWORK: '下载连接中断，可继续取包。',
  BUILD_NOT_BOUND: '未绑定构建服务。',
  BUILD_BINDING_MISMATCH: '构建服务或主包规则与原请求不一致。',
  REQUEST_CONFLICT: '请求编号已用于其他构建输入，请核对原始请求。',
  ARTIFACT_AMBIGUOUS: '未能唯一确定主包，请核对匹配规则。',
  CHECKOUT_MISMATCH: '实际检出记录与构建请求不一致。',
  ARTIFACT_CHANGED: '远端制品发生变化，请核对原始构建。',
  ARTIFACT_EXPIRED: '远端制品已过期，请核对制品保留期。',
  BUILD_TIMEOUT: '构建服务响应超时，可继续原有请求。',
}
export const fetchErrors = {
  ...buildErrors,
  INVALID_FETCH_TARGET: '取包临时文件或长度无效。',
  RANGE_NOT_SUPPORTED: '服务不支持从当前进度续传。',
  RANGE_UNSUPPORTED: '服务不支持从当前进度续传。',
  ENOSPC: '取包目录空间不足。',
}
export const buildFailure = code => Object.assign(new Error(buildErrors[code]), { code })

// Only expose the field types to the binding editor. All other platform
// settings stay in the captured package, including when no override is used.
function platformConfig(files) {
  const paths = platformPaths.filter(path => files.has(path))
  if (!paths.length) return
  check(paths.length === 1)
  const [path] = paths
  const bytes = files.get(path)
  check(bytes.length <= maxBytes)
  const data = JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(bytes))
  check(data && typeof data === 'object' && !Array.isArray(data))
  const rule = data.main_package
  if (rule == null) return { path, data }
  const shape = {}
  for (const key of ['include', 'exclude']) {
    const value = rule[key] ?? (key === 'exclude' ? rule.include : undefined)
    if (typeof value === 'string') shape[key] = 'string'
    else if (Array.isArray(value) && value.every(item => typeof item === 'string')) shape[key] = 'array'
    else return { path, data } // Leave unknown platform syntax to the adapter.
  }
  return { path, data, shape }
}

function overridePlatform(platform, rule) {
  const mismatch = () => { throw buildFailure('BUILD_BINDING_MISMATCH') }
  if (!platform?.shape || !['debug','hitest','product','asan'].includes(rule.variant)) mismatch()
  const main = { ...platform.data.main_package }
  for (const key of ['include', 'exclude']) {
    const values = rule[key]
    if (!Array.isArray(values) || (key === 'include' && !values.length) ||
        values.some(value => typeof value !== 'string' || !value.trim() || value.includes('\0'))) mismatch()
    if (platform.shape[key] === 'string' && values.length > 1) mismatch()
    main[key] = platform.shape[key] === 'string' ? values[0] ?? '' : values
  }
  const raw = Buffer.from(JSON.stringify({ ...platform.data, main_package: main }))
  if (raw.length > maxBytes) mismatch()
  return raw
}

async function directory(path, create = false) {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  check((await lstat(path)).isDirectory() && samePath(await realpath(path), path))
  return path
}

// Capture bounded bytes once. Execution uses only these bytes, never the
// live plugin path after it was checked. Reject hard links and reparse points.
async function capture(path) {
  const before = await lstat(path)
  check(before.isFile() && before.nlink === 1 && before.size <= maxBytes && samePath(await realpath(path), path))
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    check(info.isFile() && info.nlink === 1 && info.ino === before.ino && info.dev === before.dev && info.size === before.size)
    const bytes = Buffer.alloc(info.size + 1)
    let used = 0
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used)
      if (!bytesRead) break
      used += bytesRead
    }
    check(used === info.size)
    return bytes.subarray(0, used)
  } finally { await file.close() }
}

// A standalone transport has no build tools. A combined build adapter still
// opts in via an undeclared scripts/fetch.py, preserving its v1 fingerprint.
export function buildDeclaration(name, raw, files) {
  check(isSkillName(name) && raw?.length <= maxBytes)
  const manifest = JSON.parse(raw.toString('utf8'))
  const fetchOnly = manifest.capability === 'fetch'
  check(manifest.name === name && typeof manifest.version === 'string' && /^\d+\.\d+\.\d+$/.test(manifest.version) &&
    (fetchOnly || manifest.capability === 'build') && manifest.protocol === 'pangea-build-v1' &&
    Object.keys(manifest).every(k => ['name', 'version', 'capability', 'protocol', 'actions', 'parameters'].includes(k)))
  const declared = manifest.actions
  check(declared && typeof declared === 'object' && !Array.isArray(declared))
  if (fetchOnly) check(manifest.parameters === undefined && declared.fetch === fetchEntry)
  const parameters = parameterSchema(manifest.parameters)
  const entries = fetchOnly ? ['fetch'] : actions.filter(action => action !== 'cancel' || Object.hasOwn(declared, action))
  check(Object.keys(declared).length === entries.length && entries.every(k => typeof declared[k] === 'string'))
  const platform = platformConfig(files)
  check(files.size <= (platform ? 65 : 64))
  let total = 0
  for (const [path, bytes] of files) {
    if (path === platform?.path) continue
    check(path.startsWith('scripts/') && script.test(path.slice(8)) && bytes.length <= maxBytes)
    total += bytes.length
    check(total <= 2 * 1024 * 1024)
  }
  // Exact keys only, never a command, a different package or a path supplied
  // by the browser, model or workspace.
  check(entries.every(action => files.has(declared[action]) && declared[action] !== platform?.path))
  if (fetchOnly) return { declared, tools: [], platform, fetch: true, fetchOnly: true }
  return { declared, tools: entries, platform, parameters, fetch: files.has(fetchEntry) && !Object.values(declared).includes(fetchEntry) }
}

async function readBundle(ctx, home, skill, signal, selected) {
  const { name } = skill
  const root = await directory(join(home, 'skills', name))
  const doc = join(root, 'SKILL.md')
  check(samePath(skill.path, doc))
  const raw = await capture(join(root, 'pangea.json'))
  const body = await capture(doc)
  const loaded = selected ? skill : await ctx.skills.get(name, { signal })
  check(loaded?.provider === 'pangea-native' && samePath(loaded.path, doc) &&
    loaded.content && body.toString('utf8').trimEnd().endsWith(loaded.content))
  const scripts = await directory(join(root, 'scripts'))
  const files = new Map()
  let total = 0
  const names = await readdir(scripts)
  check(names.length <= 65)
  for (const file of names.sort()) {
    signal.throwIfAborted()
    check(script.test(file) || file === 'platform.json')
    const bytes = await capture(join(scripts, file))
    if (file !== 'platform.json') total += bytes.length
    check(total <= 2 * 1024 * 1024)
    files.set('scripts/' + file, bytes)
  }
  if ((await readdir(root)).includes('platform.json')) files.set('platform.json', await capture(join(root, 'platform.json')))
  const { declared, tools, fetch, fetchOnly, platform, parameters } = buildDeclaration(name, raw, files)
  const id = digest(JSON.stringify(['build-skill-v1', root, digest(raw), digest(body),
    [...files].map(([key, bytes]) => [key, digest(bytes)])]))
  check(loaded.invocation?.userInvocable === true)
  // A dynamic variant belongs to the job. Its adapter must select the
  // matching package from that job, without a static workspace override.
  const dynamicVariant = parameters?.some(field => field.key === 'build_variant')
  return { descriptor: { id, name, kind: 'skill', tools, ...(fetch && { fetch: true }),
    ...(fetchOnly && { fetch_only: true }),
    ...(parameters && { parameters }), ...(!fetchOnly && platform?.shape && !dynamicVariant && { main_package: platform.shape }),
    modelInvocable: loaded.invocation.modelInvocable === true }, home, files, declared, platform,
    modelInvocable: loaded.invocation.modelInvocable === true }
}

export async function buildSkills(ctx, signal, selected) {
  const path = process.env.DSH_HOME
  if (!path || !isAbsolute(path) || !isAbsolute(process.env.PANGEA_PYTHON || '')) return []
  const home = await directory(resolve(path))
  await directory(join(home, 'skills'))
  const result = []
  const candidates = selected ? [await ctx.skills.get(selected, { signal })] : await ctx.skills.list({ signal })
  for (const skill of candidates) {
    signal.throwIfAborted()
    if (skill?.provider !== 'pangea-native' || typeof skill.name !== 'string' || !isSkillName(skill.name) || (selected && selected !== skill.name) ||
        typeof skill.path !== 'string' || !samePath(skill.path, join(home, 'skills', skill.name, 'SKILL.md'))) continue
    try {
      const bundle = await readBundle(ctx, home, skill, signal, selected)
      result.push(selected ? bundle : { descriptor: bundle.descriptor })
    } catch { signal.throwIfAborted() } // Broken or unrelated packages never become executable.
  }
  return result
}

const bootstrap = [
  'import os, runpy, sys',
  'sys.argv = sys.argv[1:]',
  'sys.path.insert(0, os.path.dirname(sys.argv[0]))',
  'runpy.run_path(sys.argv[0], run_name="__main__")',
].join('\n')

function runPython(entry, cwd, state, payload, signal, target) {
  const python = process.env.PANGEA_PYTHON
  check(isAbsolute(python || ''))
  const env = {
    HOME: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd, TMPDIR: cwd,
    PANGEA_BUILD_STATE_DIR: state, ...(win ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(target && { PANGEA_FETCH_TARGET: target }),
  }
  signal.throwIfAborted()
  return new Promise((accept, reject) => {
    const child = spawn(python, ['-I', '-S', '-B', '-X', 'utf8', '-c', bootstrap, entry], {
      cwd, env, shell: false, windowsHide: true, detached: !win, stdio: 'pipe',
    })
    let failed = false
    const chunks = []
    const diagnostics = []
    let bytes = 0
    const stop = () => {
      if (failed) return
      failed = true
      // Do not wait on a script's inherited pipe handles after cancellation.
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy()
      if (!child.pid) return
      if (!win) {
        try { process.kill(-child.pid, 'SIGKILL'); return } catch { /* process already stopped */ }
      }
      child.kill('SIGKILL')
    }
    signal.addEventListener('abort', stop, { once: true })
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.on('data', chunk => {
        bytes += chunk.length
        if (bytes > maxBytes) stop()
        else if (pipe === child.stdout) chunks.push(chunk)
        else diagnostics.push(chunk)
      })
      pipe.on('error', stop)
    }
    child.stdin.on('error', stop)
    child.on('error', stop)
    child.once('close', code => {
      signal.removeEventListener('abort', stop)
      if (!failed && !signal.aborted && code !== 0) {
        const reason = Buffer.concat(diagnostics).toString('utf8').trim()
        const messages = target ? fetchErrors : buildErrors
        if (Object.hasOwn(messages, reason)) return reject(Object.assign(new Error(messages[reason]), { code: reason }))
      }
      if (failed || signal.aborted || code !== 0) return reject(new Error('构建技能执行失败。'))
      try { accept(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))) }
      catch { reject(new Error('构建技能返回格式无效。')) }
    })
    child.stdin.end(payload)
  })
}

// Trusted, user-installed code with a narrow process environment. This is
// not a sandbox for untrusted Python. State persists outside the fingerprinted files.
export async function executeSkill(bundle, action, payload, signal, authorize, { target, main_package } = {}) {
  const { home, descriptor, files, declared, platform } = bundle
  const transfer = action === 'fetch'
  check(transfer ? descriptor.fetch && isAbsolute(target) : !target && descriptor.tools.includes(action))
  if (main_package && !descriptor.main_package) throw buildFailure('BUILD_BINDING_MISMATCH')
  const input = JSON.parse(payload)
  if (action === 'start' && descriptor.parameters) {
    // Revalidate the frozen payload against the captured Skill bytes before
    // starting any process. Never inject defaults from a later binding.
    if (Object.keys(input).some(key => !['build_id', 'request_id', 'version', 'repositories', 'parameters'].includes(key)))
      throw buildFailure('INVALID_BUILD_PARAMETERS')
    input.parameters = parameterValues(descriptor.parameters, input.parameters)
    payload = JSON.stringify(input)
  } else if (Object.hasOwn(input, 'parameters') || Object.hasOwn(input, 'build_variant')) {
    throw buildFailure('INVALID_BUILD_PARAMETERS')
  }
  const override = main_package && overridePlatform(platform, main_package)
  let parent, state
  try {
    check(isAbsolute(home))
    parent = await directory(join(home, 'pangea-build-state'), true)
    state = await directory(join(parent, descriptor.name), true)
  } catch { throw buildFailure('INVALID_STATE_DIR') }
  const cwd = await mkdtemp(join(parent, '.build-'))
  try {
    await directory(join(cwd, 'scripts'), true)
    for (const [file, bytes] of files) {
      signal.throwIfAborted()
      const body = override && file === platform.path ? override : bytes
      await writeFile(join(cwd, file), body, { flag: 'wx', mode: 0o400 })
    }
    await authorize()
    return await runPython(join(cwd, transfer ? fetchEntry : declared[action]), cwd, state, payload, signal, target)
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}
