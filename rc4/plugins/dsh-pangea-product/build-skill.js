import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isSkillName } from '@deepseek-ai/dsh-skill'

const win = process.platform === 'win32'
const samePath = (a, b) => win ? a.toLowerCase() === b.toLowerCase() : a === b
const script = /^[A-Za-z_][A-Za-z0-9_]{0,95}\.py$/
const actions = ['start', 'status', 'artifacts', 'cancel']
const check = ok => { if (!ok) throw new Error('构建技能不可用。') }
const maxBytes = 256 * 1024
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const fetchEntry = 'scripts/fetch.py'
export const fetchErrors = {
  ADAPTER_NOT_CONFIGURED: '取包脚本尚未接通制品服务。',
  ARTIFACT_CHANGED: '远端制品发生变化，请核对原始构建。',
  ARTIFACT_EXPIRED: '远端制品已过期，请核对制品保留期。',
  RANGE_UNSUPPORTED: '服务不支持从当前进度续传。',
  ENOSPC: '取包目录空间不足。',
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

// Directory/ZIP installation and discovery must accept exactly the same v1
// declaration. fetch.py is an optional transport, never a fifth build action.
export function buildDeclaration(name, raw, files) {
  check(isSkillName(name) && raw?.length <= maxBytes)
  const manifest = JSON.parse(raw.toString('utf8'))
  check(manifest.name === name && typeof manifest.version === 'string' && /^\d+\.\d+\.\d+$/.test(manifest.version) &&
    manifest.capability === 'build' && manifest.protocol === 'pangea-build-v1' &&
    Object.keys(manifest).every(k => ['name', 'version', 'capability', 'protocol', 'actions'].includes(k)))
  const declared = manifest.actions
  const tools = actions.filter(action => action !== 'cancel' || Object.hasOwn(declared, action))
  check(Object.keys(declared).length === tools.length && tools.every(k => typeof declared[k] === 'string'))
  check(files.size <= 64)
  let total = 0
  for (const [path, bytes] of files) {
    check(path.startsWith('scripts/') && script.test(path.slice(8)) && bytes.length <= maxBytes)
    total += bytes.length
    check(total <= 2 * 1024 * 1024)
  }
  // Exact keys only, never a command, a different package or a path supplied
  // by the browser, model or workspace.
  check(tools.every(action => files.has(declared[action])))
  return { declared, tools, fetch: files.has(fetchEntry) && !Object.values(declared).includes(fetchEntry) }
}

async function readBundle(ctx, home, skill, signal) {
  const { name } = skill
  const root = await directory(join(home, 'skills', name))
  const doc = join(root, 'SKILL.md')
  check(samePath(skill.path, doc))
  const raw = await capture(join(root, 'pangea.json'))
  const body = await capture(doc)
  const loaded = await ctx.skills.get(name, { signal })
  check(loaded?.provider === 'pangea-native' && samePath(loaded.path, doc) &&
    loaded.content && body.toString('utf8').trimEnd().endsWith(loaded.content))
  const scripts = await directory(join(root, 'scripts'))
  const files = new Map()
  let total = 0
  const names = await readdir(scripts)
  check(names.length <= 64)
  for (const file of names.sort()) {
    signal.throwIfAborted()
    check(script.test(file))
    const bytes = await capture(join(scripts, file))
    total += bytes.length
    check(total <= 2 * 1024 * 1024)
    files.set('scripts/' + file, bytes)
  }
  const { declared, tools, fetch } = buildDeclaration(name, raw, files)
  const id = digest(JSON.stringify(['build-skill-v1', root, digest(raw), digest(body),
    [...files].map(([key, bytes]) => [key, digest(bytes)])]))
  check(loaded.invocation?.userInvocable === true)
  return { descriptor: { id, name, kind: 'skill', tools, ...(fetch && { fetch: true }), modelInvocable: loaded.invocation.modelInvocable === true }, home, files, declared,
    modelInvocable: loaded.invocation.modelInvocable === true }
}

export async function buildSkills(ctx, signal, selected) {
  const path = process.env.DSH_HOME
  if (!path || !isAbsolute(path) || !isAbsolute(process.env.PANGEA_PYTHON || '')) return []
  const home = await directory(resolve(path))
  await directory(join(home, 'skills'))
  const result = []
  for (const skill of await ctx.skills.list({ signal })) {
    signal.throwIfAborted()
    if (skill.provider !== 'pangea-native' || typeof skill.name !== 'string' || !isSkillName(skill.name) || (selected && selected !== skill.name) ||
        typeof skill.path !== 'string' || !samePath(skill.path, join(home, 'skills', skill.name, 'SKILL.md'))) continue
    try {
      const bundle = await readBundle(ctx, home, skill, signal)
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
        else if (target) diagnostics.push(chunk)
      })
      pipe.on('error', stop)
    }
    child.stdin.on('error', stop)
    child.on('error', stop)
    child.once('close', code => {
      signal.removeEventListener('abort', stop)
      if (target && !failed && !signal.aborted && code !== 0) {
        const reason = Buffer.concat(diagnostics).toString('utf8').trim()
        if (Object.hasOwn(fetchErrors, reason)) return reject(Object.assign(new Error(fetchErrors[reason]), { code: reason }))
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
export async function executeSkill(bundle, action, payload, signal, authorize, target) {
  const { home, descriptor, files, declared } = bundle
  const transfer = action === 'fetch'
  check(transfer ? descriptor.fetch && isAbsolute(target) : !target && descriptor.tools.includes(action))
  const parent = await directory(join(home, 'pangea-build-state'), true)
  const state = await directory(join(parent, descriptor.name), true)
  const cwd = await mkdtemp(join(parent, '.build-'))
  try {
    await directory(join(cwd, 'scripts'), true)
    for (const [file, bytes] of files) {
      signal.throwIfAborted()
      await writeFile(join(cwd, file), bytes, { flag: 'wx', mode: 0o400 })
    }
    await authorize()
    return await runPython(join(cwd, transfer ? fetchEntry : declared[action]), cwd, state, payload, signal, target)
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}
