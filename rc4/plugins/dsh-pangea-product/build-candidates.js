import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { parse } from 'yaml'
import { isSkillName } from '@deepseek-ai/dsh-skill'
import { fingerprint } from './flow-bindings.js'
import { skillRows } from './native-skills.js'
import { buildIssue, captureSkillFile, readBuildBundle } from './build-skill.js'

const issue = (name, reason) => ({ descriptor: { kind: 'issue', name, reason } })

// Hash exactly the bytes staged in the Agent's private working copy, never
// timestamps. Changes to the Agent list or Python bytecode must not rebind it.
async function snapshot(row, signal) {
  const files = new Map()
  const hashes = []
  let remaining = 32 * 1024 * 1024
  for (const file of row.sourceFiles || ['SKILL.md']) {
    signal.throwIfAborted()
    if (/(?:^|\/)__pycache__\/|\.py[co]$/i.test(file)) continue
    const path = row.package ? join(dirname(row.path), file) : row.path
    const bytes = await captureSkillFile(path, remaining)
    remaining -= bytes.length
    hashes.push([file, createHash('sha256').update(bytes).digest('hex')])
    files.set(file, bytes)
  }
  return { id:fingerprint(['build-agent-v1', row.path, hashes]), files }
}

export async function agentProviderId(row, signal) {
  return (await snapshot(row, signal)).id
}

function flag(value, fallback) {
  if (value === undefined) return fallback
  if (/^(?:true|yes|1|on)$/i.test(String(value))) return true
  if (/^(?:false|no|0|off)$/i.test(String(value))) return false
  throw new Error('invalid flag')
}

function instructions(raw, name) {
  const parts = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/)
  if (!parts && /^---\r?\n/.test(raw)) throw new Error('invalid frontmatter')
  const header = parts ? parse(parts[1], {maxAliasCount:0}) : {}
  const content = (parts ? parts[2] : raw).trim()
  if (!content || raw.includes('\0') || header?.name !== undefined && header.name !== name) throw new Error('invalid document')
  return {
    content, user:flag(header?.['user-invocable'], true), model:!flag(header?.['disable-model-invocation'], false),
  }
}

async function ordinary(row, native, signal, selected) {
  const { name, path } = row
  if (!path || !row.id || (row.package || row.native) && !row.version) {
    return issue(name, '无法核对技能文件，请检查链接、文件大小和权限后刷新。')
  }
  if (row.missingScript) return issue(name, '缺少技能说明引用的脚本，请在 Skills 查看缺失项，重新安装完整文件夹或 ZIP。')
  if (row.package && !native && !row.liveKey) return issue(name, '目录名与技能名称不一致，请核对 SKILL.md。')
  const { id, files } = await snapshot(row, signal)
  const bytes = files.get('SKILL.md')
  if (row.native && !files.has('pangea.json') && [...files].some(([file, data]) =>
    (file === 'SKILL.md' || file.endsWith('.py')) && (data.includes('pangea-build-v1') ||
      data.includes('PANGEA_FETCH_TARGET') && data.includes('package_sha256') && data.includes('artifact_ref')))) {
    return issue(name, '构建或取包协议包缺少 pangea.json，请重新安装完整包。')
  }
  if (!row.package && fingerprint(['skill', path, bytes.toString('utf8')]) !== row.id) {
    return issue(name, '技能已更改，请刷新服务列表。')
  }
  const raw = new TextDecoder('utf-8', {fatal:true}).decode(bytes)
  let doc
  try { doc = instructions(raw, name) }
  catch { return issue(name, '请检查 SKILL.md 的名称、YAML 文件头、调用设置和正文。') }
  if (!doc.user || native && native.invocation?.userInvocable !== true) {
    return issue(name, '该技能未开放用户调用，请核对 user-invocable。')
  }
  const root = row.package ? dirname(path) : ''
  const descriptor = {
    id, kind:'skill', name, execution:'agent', tools:['start','status','artifacts','cancel'], fetch:true,
    modelInvocable:doc.model && (!native || native.invocation?.modelInvocable === true),
    note:(row.source || '工作台单文件') + '。未声明构建协议，Agent 将按技能说明执行，实际能力取决于技能内容。' +
      (row.warnings?.length ? '技能文件有提示，请在 Skills 查看详情。' : ''),
  }
  if (!selected) return {descriptor}
  return {descriptor, agentSkill:{name, content:doc.content, root, path, files}}
}

async function inspect(ctx, home, row, native, signal, selected) {
  const { name } = row
  if (!row.enabled) return issue(name, row.managed ? '技能已停用，请在 Skills 中启用后刷新。'
    : '无法读取技能，请核对 SKILL.md 的名称、正文和目录权限。')
  if (row.sourceFiles?.includes('pangea.json')) {
    const manifest = join(dirname(row.path), 'pangea.json')
    if (row.native) return readBuildBundle(ctx, home, native, signal, selected)
    // Directory imports can include custom metadata unrelated to CI.
    let value
    try { value = JSON.parse((await captureSkillFile(manifest)).toString('utf8')) }
    catch { return issue(name, '无法读取 pangea.json，请检查文件格式和权限。') }
    if (['build','fetch'].includes(value?.capability) || /^pangea-build-/.test(value?.protocol)) {
      return issue(name, '检测到构建协议，请从 Skills 选择「安装为构建或取包技能」安装完整包。')
    }
  }
  return ordinary(row, native, signal, selected)
}

// Only the settings inventory supplies paths. A directed execution lookup
// re-reads the registration and the named Skill, never a path from a client.
export async function buildCandidates(ctx, signal, selected) {
  if (!isAbsolute(process.env.DSH_HOME || '')) return [issue('工作台技能', '工作台技能目录未配置。')]
  const home = resolve(process.env.DSH_HOME)
  const result = []
  let list
  try {
    list = selected ? [await ctx.skills.get(selected, {signal})] : await ctx.skills.list({signal})
    if (!Array.isArray(list)) throw new Error('invalid inventory')
  } catch {
    signal.throwIfAborted()
    result.push(issue('工作台技能', '暂时无法读取工作台技能，请刷新服务列表。'))
    list = []
  }
  const native = new Map()
  for (const skill of list) {
    if (skill?.provider !== 'pangea-native' || typeof skill.name !== 'string' || !isSkillName(skill.name) ||
        selected && selected !== skill.name) continue
    const base = join(home, 'skills', skill.name)
    if (skill.path === base + '.md' || skill.path === join(base, 'SKILL.md')) native.set(skill.name, skill)
  }
  const filter = selected ? path => basename(dirname(path)) === selected : undefined
  const rows = await skillRows(ctx, [...native.values()], signal, process.env.PANGEA_DATA_ROOT, filter)
  for (const row of rows) {
    signal.throwIfAborted()
    if (selected && row.name !== selected) continue
    try {
      const skill = row.native || row.provider ? native.get(row.name) : undefined
      const item = await inspect(ctx, home, row, skill, signal, selected)
      result.push(selected ? item : {descriptor:item.descriptor})
    } catch (error) {
      signal.throwIfAborted()
      result.push(issue(row.name, buildIssue(error)))
    }
  }
  return result
}
