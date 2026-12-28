import { bindLiveSkillGrants } from 'dsh-pangea-companion/skill-library'
import { ExtensionError, rootPath, skillRows, writeSkill } from './native-skills.js'
import z from '@deepseek-ai/schemastery'
import { fingerprint } from './analysis-extensions.js'
import { sshPatch, sshSelection } from './ssh-extension.js'

// Connectors owns ordinary MCP definitions. The built-in SSH bridge only
// stores a Companion selector, its revision and two opt-in permissions.
export const Config = z.object({
  verificationGrants: z.array(String).default([]).volatile(),
  requiredMcp: z.array(String).default([]).volatile(),
  analysisGrants: z.array(String).default([]).volatile(),
  sshId: z.string().default('').volatile(), sshUpdatedAt: z.string().default('').volatile(),
  sshAnalysis: z.boolean().default(false).volatile(), sshAssistant: z.boolean().default(false).volatile(),
})
export const POLICY = 'pangea-product-shell'
export const ROUTE = '/api/pangea-product/native-extensions'

async function connectorRows(ctx, signal) {
  const connectors = ctx.get('connectors')
  if (connectors) {
    for await (const list of connectors.watchServers(signal)) {
      if (list.available) return list.servers
      break
    }
  }
  throw new Error('CONNECTOR_LIST_UNAVAILABLE')
}

// Some providers reject the abort signal and others ignore it. Bound both
// cases, discard late replies, and never pass provider diagnostics to clients.
async function optionalList(load, timeoutMs) {
  const controller = new AbortController()
  let timer
  try {
    return await Promise.race([
      new Promise(resolve => {
        timer = setTimeout(() => { resolve(null); controller.abort() }, timeoutMs)
      }),
      load(controller.signal)
    ])
  } catch { return null }
  finally { clearTimeout(timer) }
}

// Detect credential *options* and assignments, not words in script names.
// Never echo rejected values to the renderer.
const sensitive = /(?:^|[\s?&"'{,])(?:--?)?(?:[\w.-]+[-_.])?(?:passw(?:or)?d|(?:access|auth|refresh|bearer)?token|(?:client)?secret|api[-_]?key|authorization|bearer|ssh(?:[-_][a-z]+)?)(?:[-_](?:key|file|agent|password|token))?["']?(?:$|[=\s:])/i
const unsafeArgument = value => typeof value !== 'string' || sensitive.test(value) ||
  /[a-z][a-z0-9+.-]*:\/\/[^/\s]+@/i.test(value) || /(?:^|\s)(?:--?(?:header|auth|credentials?|user)|-H|-u)(?:$|[= ])/i.test(value)
export function forwardingReason({ name, raw, state, inherited }) {
  if (inherited) return '继承的配置只在工作台内生效'
  if (state !== 'on' || !raw || raw.serverName !== name) return '服务未启用或配置已变化'
  if (/^(?:liveverify|ssh)$/i.test(name) || /^pangea[-_]/i.test(name)) return '名称与内置服务冲突'
  if (raw.oauth || Object.keys(raw.env ?? {}).length || Object.keys(raw.headers ?? {}).length ||
      /\$\{/.test(JSON.stringify(raw))) return '存在认证、环境变量或自定义请求头'
  if (raw.cwd) return '配置依赖固定工作目录'
  if (raw.transport === 'stdio') {
    if (!raw.command || unsafeArgument(raw.command) || !Array.isArray(raw.args ?? []) ||
        (raw.args ?? []).some(unsafeArgument)) return '启动命令或参数含认证或受限选项'
    return ''
  }
  if (raw.transport !== 'streamable-http' || !URL.canParse(raw.url)) return '不支持该传输方式或地址无效'
  const url = new URL(raw.url)
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
    ? '' : '地址含认证信息、查询参数或不支持的协议'
}

export async function mcpRows(ctx, signal) {
  const servers = await connectorRows(ctx, signal)
  const liveServers = await ctx.mcpManager.list()
  if (!Array.isArray(servers) || !Array.isArray(liveServers) ||
      servers.some(row => typeof row?.name !== 'string' || typeof row.state !== 'string') ||
      liveServers.some(row => typeof row?.name !== 'string' || typeof row.status?.state !== 'string')) {
    throw new Error('MCP_LIST_INVALID')
  }
  const live = new Map(liveServers.map(s => [s.name, s.status]))
  const entries = []
  for (const row of servers) {
    const { name, raw } = row
    const status = live.get(name)
    const enabled = row.state === 'on' && status?.state === 'connected'
    const id = fingerprint(['mcp', row.id, raw])
    const reason = forwardingReason(row)
    const eligible = enabled && !reason
    entries.push({ kind: 'mcp', id, name, enabled, eligible, reason,
      state: status?.state ?? row.state, toolCount: status?.toolCount, connectedAt: status?.connectedAt, server: raw })
    live.delete(name)
  }
  for (const [name, status] of live) entries.push({ kind: 'mcp', name, state: status.state, toolCount: status.toolCount })
  return entries
}

export async function readCatalog(ctx, {view, timeoutMs = 5000} = {}) {
  const [servers, skills] = await Promise.all([
    view === 'skills' ? [] : optionalList(signal => mcpRows(ctx, signal), timeoutMs),
    view === 'mcp' ? [] : optionalList(async signal => {
      const list = await ctx.skills.list({ signal })
      if (!Array.isArray(list) || list.some(row => typeof row?.name !== 'string' || typeof row.description !== 'string')) throw new Error('SKILL_LIST_INVALID')
      return skillRows(ctx, list, signal)
    }, timeoutMs)
  ])
  const policy = ctx.settings.describe().find(s => s.ns === POLICY)
  if (!policy) throw new Error('DSH extension policy unavailable')
  const unavailable = {}
  if (!servers) unavailable.mcp = 'MCP 服务列表暂时无法读取，请重试。'
  if (!skills) unavailable.skill = '技能列表暂时无法读取，请重试。'
  const entries = [...(servers ?? []), ...(skills ?? [])]
  for (const row of entries) {
    if (row.kind === 'mcp') row.required = policy.value.requiredMcp?.includes(row.id)
    if (row.liveKey) row.verification = policy.value.verificationGrants?.includes(row.liveKey) ?? false
    row.authorized = row.eligible && policy.value.analysisGrants.includes(row.id)
  }
  return { entries, policy, unavailable }
}

async function change(ctx, input, view) {
  const { entries, policy, unavailable } = await readCatalog(ctx, {view})
  const { action, id, revision } = input
  if (revision !== policy.revision) throw new ExtensionError('设置已更改，请先刷新。', 409)
  if (['select-ssh','grant-ssh','revoke-ssh'].includes(action)) {
    await ctx.settings.update(POLICY, sshPatch(policy.value,input), revision)
    return
  }
  const item = entries.find(s => s.id && s.id === id)
  const live = new Set(policy.value.verificationGrants)
  const required = new Set(policy.value.requiredMcp)
  if (action === 'allow-live' || action === 'deny-live') {
    if (!item?.liveKey) throw new ExtensionError('技能已变化，请先刷新。',409)
    if (action === 'allow-live') live.add(item.liveKey)
    else live.delete(item.liveKey)
    return ctx.settings.update(POLICY, { verificationGrants:[...live] }, revision)
  }
  if (action === 'require' || action === 'optional') {
    if (item?.kind !== 'mcp' || (action === 'require' && !item.authorized)) throw new ExtensionError('请先连接并授权服务。',409)
    if (action === 'require') required.add(id)
    else required.delete(id)
    return ctx.settings.update(POLICY, { requiredMcp:[...required] }, revision)
  }
  if (['install', 'update', 'enable', 'disable'].includes(action)) {
    if (view === 'mcp' || unavailable.skill) throw new ExtensionError('请先重新读取技能列表。', 503)
    await writeSkill(ctx, entries, input)
    // ui-skill caches its initial skills/list for each open Session. After
    // DSH has reloaded this plugin's files, invalidate catalog consumers over
    // the same forwarded event that native plug-in updates use.
    ctx.emit('plugin-manager/changed', { reason: 'plugin' })
  } else if (action === 'grant' || action === 'revoke') {
    if (!item || (action === 'grant' && !item.eligible)) throw new ExtensionError('该扩展不可授权，请先刷新。', 409)
  } else throw new ExtensionError('未知操作。')
  if (['grant','revoke','disable','update'].includes(action)) {
    const grants = new Set(policy.value.analysisGrants)
    if (action === 'grant') grants.add(id)
    else grants.delete(id)
    if (action === 'revoke') required.delete(id)
    if (action === 'disable' || action === 'update') live.delete(item?.liveKey)
    await ctx.settings.update(POLICY, { analysisGrants: [...grants], requiredMcp:[...required], verificationGrants:[...live] }, revision)
  }
}

async function body(req, origin) {
  if (req.headers.origin !== origin || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new ExtensionError('仅允许同源操作。', 403)
  }
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 512 * 1024) throw new ExtensionError('请求过大。', 413)
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* invalid JSON */ }
  throw new ExtensionError('请求格式错误。')
}

export function apply(ctx) {
  ctx.effect(() => ctx.settings.configure({ auto: false }))
  ctx.effect(() => bindLiveSkillGrants(() => ctx.settings.describe().find(s => s.ns === POLICY)?.value.verificationGrants ?? []))
  let tail = Promise.resolve()
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE, handler: async (req, res) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    try {
      const view = new URL(req.url, 'http://localhost').searchParams.get('view')
      if (req.method === 'POST') {
        const input = await body(req, ctx.webServer.getOrigin())
        const pending = tail.then(() => change(ctx, input, view))
        tail = pending.catch(() => {})
        await pending
      } else if (req.method !== 'GET') throw new ExtensionError('不支持此方法。', 405)
      const { entries, policy, unavailable } = await readCatalog(ctx, {view})
      // Deliberate allowlist. No raw server rows, file paths or credential references.
      const safe = entries.map(({ kind, id, name, description, enabled, eligible, authorized, state, toolCount, managed, verification, source, required, reason }) =>
        ({ kind, id: eligible || managed || required ? id : undefined, name, description, enabled, eligible, authorized, state, toolCount, managed, verification, source, required, reason }))
      // Only the Skills page needs the user-managed package locations.
      const locations = view === 'skills'
        ? { personal:process.env.PANGEA_LOCAL_SKILLS_ROOT, project:process.env.PANGEA_DATA_ROOT, build:await rootPath().catch(() => undefined) } : undefined
      res.end(JSON.stringify({ entries: safe, locations, unavailable, revision: policy.revision, ssh: sshSelection(policy.value) }))
    } catch (error) {
      res.statusCode = error instanceof ExtensionError ? error.status : 500
      res.end(JSON.stringify({ error: error instanceof ExtensionError ? error.message : 'DSH 扩展操作失败，请刷新后重试。' }))
    }
  }}))
}
