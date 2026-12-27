import { ExtensionError, skillRows, writeSkill } from './native-skills.js'
import z from '@deepseek-ai/schemastery'
import { fingerprint } from './analysis-extensions.js'
import { sshPatch, sshSelection } from './ssh-extension.js'

// Connectors owns ordinary MCP definitions. The built-in SSH bridge only
// stores a Companion selector, its revision and two opt-in permissions.
export const Config = z.object({
  analysisGrants: z.array(String).default([]).volatile(),
  sshId: z.string().default('').volatile(), sshUpdatedAt: z.string().default('').volatile(),
  sshAnalysis: z.boolean().default(false).volatile(), sshAssistant: z.boolean().default(false).volatile(),
})
export const POLICY = 'pangea-product-shell'
export const ROUTE = '/api/pangea-product/native-extensions'

async function connectorRows(ctx) {
  const connectors = ctx.get('connectors')
  if (connectors) {
    for await (const list of connectors.watchServers(AbortSignal.timeout(5000))) {
      if (list.available) return list.servers
      break
    }
  }
  return []
}

function canForward({ name, raw, state, inherited }) {
  if (inherited || state !== 'on' || !raw || raw.serverName !== name ||
      /^(liveverify|ssh|pangea[-_])/i.test(name) || raw.oauth || raw.cwd ||
      Object.keys(raw.env ?? {}).length || Object.keys(raw.headers ?? {}).length ||
      JSON.stringify(raw).includes('${')) return false
  if (raw.transport === 'stdio') return typeof raw.command === 'string' &&
    (raw.args ?? []).every(value => typeof value === 'string' && !/password|token|secret|api[-_]?key|--ssh/i.test(value))
  if (raw.transport !== 'streamable-http' || !URL.canParse(raw.url)) return false
  const url = new URL(raw.url)
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
}

export async function readCatalog(ctx) {
  const entries = []
  const [servers, skills] = await Promise.all([connectorRows(ctx), ctx.skills.list({ signal: AbortSignal.timeout(5000) })])
  const policy = ctx.settings.describe().find(s => s.ns === POLICY)
  if (!policy) throw new Error('DSH extension policy unavailable')
  const live = new Map(ctx.mcpManager.list().map(s => [s.name, s.status]))
  for (const row of servers) {
    const { name, raw } = row
    const status = live.get(name)
    const enabled = row.state === 'on' && status?.state === 'connected'
    const id = fingerprint(['mcp', row.id, raw])
    const eligible = enabled && canForward(row)
    entries.push({ kind: 'mcp', id, name, enabled, eligible,
      state: status?.state ?? row.state, toolCount: status?.toolCount, connectedAt: status?.connectedAt,
      authorized: eligible && policy.value.analysisGrants.includes(id), server: raw })
    live.delete(name)
  }
  for (const [name, status] of live) entries.push({ kind: 'mcp', name, state: status.state, toolCount: status.toolCount })
  for (const skill of await skillRows(ctx, skills)) {
    entries.push({ ...skill, authorized: skill.eligible && policy.value.analysisGrants.includes(skill.id) })
  }
  return { entries, policy }
}

async function change(ctx, input) {
  const { entries, policy } = await readCatalog(ctx)
  const { action, id, revision } = input
  if (revision !== policy.revision) throw new ExtensionError('设置已更改，请先刷新。', 409)
  if (['select-ssh','grant-ssh','revoke-ssh'].includes(action)) {
    await ctx.settings.update(POLICY, sshPatch(policy.value,input), revision)
    return
  }
  if (['install', 'update', 'enable', 'disable'].includes(action)) {
    await writeSkill(ctx, entries, input)
    // ui-skill caches its initial skills/list for each open Session. After
    // DSH has reloaded this plugin's files, invalidate catalog consumers over
    // the same forwarded event that native plug-in updates use.
    ctx.emit('plugin-manager/changed', { reason: 'plugin' })
  } else if (action === 'grant' || action === 'revoke') {
    const item = entries.find(s => s.id && s.id === id)
    if (!item || (action === 'grant' && !item.eligible)) throw new ExtensionError('该扩展不可授权，请先刷新。', 409)
  } else throw new ExtensionError('未知操作。')
  if (action === 'grant' || action === 'revoke' || (['disable', 'update'].includes(action) && policy.value.analysisGrants.includes(id))) {
    const grants = new Set(policy.value.analysisGrants)
    if (action === 'grant') grants.add(id)
    else grants.delete(id)
    await ctx.settings.update(POLICY, { analysisGrants: [...grants] }, revision)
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
  let tail = Promise.resolve()
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE, handler: async (req, res) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    try {
      if (req.method === 'POST') {
        const input = await body(req, ctx.webServer.getOrigin())
        const pending = tail.then(() => change(ctx, input))
        tail = pending.catch(() => {})
        await pending
      } else if (req.method !== 'GET') throw new ExtensionError('不支持此方法。', 405)
      const { entries, policy } = await readCatalog(ctx)
      // Deliberate allowlist. No raw server rows, file paths or credential references.
      const safe = entries.map(({ kind, id, name, description, enabled, eligible, authorized, state, toolCount, managed }) =>
        ({ kind, id: eligible || managed ? id : undefined, name, description, enabled, eligible, authorized, state, toolCount, managed }))
      res.end(JSON.stringify({ entries: safe, revision: policy.revision, ssh: sshSelection(policy.value) }))
    } catch (error) {
      res.statusCode = error instanceof ExtensionError ? error.status : 500
      res.end(JSON.stringify({ error: error instanceof ExtensionError ? error.message : 'DSH 扩展操作失败，请刷新后重试。' }))
    }
  }}))
}
