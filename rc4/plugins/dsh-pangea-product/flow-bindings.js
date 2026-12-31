import { dirname, join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { ExtensionError } from './skill-import.js'

export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const locationKey = file => fingerprint(['skill-location', process.platform === 'win32' ? file.toLowerCase() : file])
const coverage = 'coverage-query'
const live = 'live-verification'
const assistant = 'assistant'
const risk = 'risk-analysis'
const fields = new Map([
  [coverage, ['skill']], [live, ['skills']], [assistant, ['skills','mcp']], [risk, ['dts','codehub']],
])

// Only stable catalog references and display labels go in the profile.
// The per-Run snapshot continues to use version-specific fingerprints.
export const bindingSchema = z.array(z.object({
  flow: z.string(), skill: z.string(), skills: z.array(String), mcp: z.array(String),
  inheritMcp: z.boolean().default(false),
  required: z.array(String), dts: z.string(), codehub: z.string(),
  labels: z.array(z.object({ key:z.string(), label:z.string() })),
})).default([]).volatile()

// Older profiles may still contain generic analysis bindings. Only expose
// the two service references and their display names from an old risk row.
export function flowBinding(value, flow) {
  if (!fields.has(flow)) return
  const item = value.flowBindings?.find(row => row.flow === flow)
  if (!item || flow !== risk) return item
  const {dts = '', codehub = '', labels = []} = item
  return {dts, codehub, labels:labels.filter(row => row.key && (row.key === dts || row.key === codehub))}
}

// Resolve the same two conventional names in the editor and the worker.
// A saved choice (including an empty or stale reference) always wins.
export function riskDefaults(entries) {
  const find = name => {
    const matches = entries.filter(row => row.kind === 'mcp' && row.eligible && row.name === name)
    return matches.length === 1 ? matches[0].key : ''
  }
  return {dts:find('DTS-mcp'), codehub:find('codehub-mcp')}
}

export function catalogKeys(entries) {
  for (const row of entries) {
    if (row.kind === 'mcp') {
      // A changed command or endpoint needs a new choice, even with the same name.
      row.key = row.id
      row.assistant = !!(row.id && row.enabled && !row.reserved && !/^(ssh|liveverify)$/i.test(row.name))
    } else if (row.path && row.id) {
      const file = row.bindingPath || row.path
      row.key = locationKey(file)
      row.live = !!(row.eligible && row.liveKey)
      row.assistant = !!(row.assistant && row.enabled && !row.missingScript)
      row.coverage = !!(row.enabled && !row.native && row.package && row.version &&
        row.scripts?.includes('scripts/coverage_query.py'))
    } else if (row.assistant) {
      row.key = fingerprint(['session-skill', row.provider, row.name])
    }
  }
}

// Workbench polling only needs this package. Match against files found
// under the two configured roots, never a path from the renderer.
export function coverageFilter(value) {
  const setting = flowBinding(value, coverage)
  if (setting) return file => locationKey(file) === setting.skill
  const local = process.env.PANGEA_LOCAL_SKILLS_ROOT
  const legacy = local && join(resolve(local), coverage, 'SKILL.md')
  return file => file === legacy
}

function legacySkill(entries) {
  const matches = coverageFilter({})
  return entries.find(row => row.coverage && matches(row.path))
}

export function resolveCoverage({ entries, policy, unavailable }) {
  const setting = flowBinding(policy.value, coverage)
  const item = setting ? entries.find(row => row.key && row.key === setting.skill && row.coverage) : legacySkill(entries)
  if (item) return {root:dirname(item.path), name:item.name}
  const name = setting ? setting.labels.find(row => row.key === setting.skill)?.label || '' : coverage
  return {root:'', name, reason:unavailable.skill || (setting && !setting.skill
    ? '平台查询已关闭。可在设置 → 流程绑定中选择查询技能。'
    : '查询技能「' + name + '」未安装、已停用或缺少 scripts/coverage_query.py，请检查设置 → 流程绑定。')}
}

export function liveGrants({ entries, policy }) {
  const setting = flowBinding(policy.value, live)
  const selected = setting && new Set(setting.skills)
  return entries.filter(row => row.live && (!selected || selected.has(row.key))).map(row => row.liveKey)
}

export function bindingView(entries, value) {
  const bindings = {}
  const labels = {}
  for (const [flow, keys] of fields) {
    const item = flowBinding(value, flow)
    if (!item) continue
    bindings[flow] = Object.fromEntries(keys.map(key => [key, item[key]]))
    for (const {key, label} of item.labels) labels[key] = label
  }
  return {bindings, labels, riskDefaults:riskDefaults(entries), coverageDefault:legacySkill(entries)?.key || ''}
}

export function bindingPatch({flow, binding}, entries, value) {
  const invalid = () => { throw new ExtensionError('流程或绑定选项无效，请刷新后重试。') }
  const allowed = fields.get(flow)
  if (!allowed) invalid()
  const flowBindings = (value.flowBindings || []).filter(item => item.flow !== flow)
  if (binding === null) return {flowBindings}
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) invalid()
  if (Object.keys(binding).some(key => !allowed.includes(key))) invalid()
  const labels = []
  const rows = new Map(entries.filter(row => row.key).map(row => [row.key, row]))
  const select = (key, kind, flag) => {
    if (typeof key !== 'string' || !key) invalid()
    const row = rows.get(key)
    if (row?.kind !== kind || !row[flag]) {
      throw new ExtensionError('所选技能或服务已不可用，请刷新后重新选择。',409)
    }
    labels.push({ key, label:[row.name, row.source].filter(Boolean).join(' · ') })
    return key
  }
  const list = (keys, kind, flag) => {
    if (!Array.isArray(keys)) invalid()
    return [...new Set(keys)].map(key => select(key, kind, flag))
  }
  const result = {flow, skill:'', skills:[], mcp:[], required:[], dts:'', codehub:'', labels}
  if (flow === coverage) {
    if (binding.skill !== '') result.skill = select(binding.skill, 'skill', 'coverage')
  } else if (flow === assistant) {
    result.skills = list(binding.skills, 'skill', 'assistant')
    result.mcp = list(binding.mcp, 'mcp', 'assistant')
  } else if (flow === live) {
    result.skills = list(binding.skills, 'skill', 'live')
  } else {
    const {dts, codehub} = binding
    if (dts !== '') result.dts = select(dts, 'mcp', 'eligible')
    if (codehub !== '') result.codehub = codehub === dts ? result.dts : select(codehub, 'mcp', 'eligible')
  }
  return {flowBindings: [...flowBindings, result]}
}
