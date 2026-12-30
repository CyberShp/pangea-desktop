import { bindCoverageSkillResolver, bindLiveSkillGrants } from 'dsh-pangea-companion/skill-library'
import { ExtensionError, rootPath, skillRows, writeSkill } from './native-skills.js'
import { agentProviderId } from './build-candidates.js'
import z from '@deepseek-ai/schemastery'
import { fingerprint } from './analysis-extensions.js'
import { sshPatch, sshSelection } from './ssh-extension.js'
import { packageRows } from './skill-packages.js'
import { bindingPatch, bindingSchema, bindingView, catalogKeys, coverageFilter, liveGrants, resolveCoverage } from './flow-bindings.js'

// Absent flow overrides inherit the original policy. An explicit empty
// selection means none and must not turn into auto-selection on restart.
export const Config = z.object({
  flowBindings: bindingSchema,
  requiredMcp: z.array(String).default([]).volatile(),
  sshId: z.string().default('').volatile(), sshUpdatedAt: z.string().default('').volatile(),
})
export const POLICY = 'pangea-product-shell'
export const ROUTE = '/api/pangea-product/native-extensions'

async function connectorRows(ctx, signal) {
  const connectors = ctx.get('connectors')
  if (connectors) {
    for await (const list of connectors.watchServers(signal)) {
      if (list.available) return list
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
function unsafeArguments(command, args = []) {
  if (!command || unsafeArgument(command) || !Array.isArray(args)) return true
  // Only the interpreter's own -u disables buffering. After the program,
  // -m, -c, -- or an unknown option, treat it as a regular application flag.
  let python = /(?:^|[\\/])(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?$/i.test(command)
  for (const arg of args) {
    if (python && arg === '-u') continue
    if (unsafeArgument(arg)) return true
    python &&= /^-(?:[bBdEhiIOPqRsSuvVx]+|3(?:\.\d+)?)$/.test(arg)
  }
  return false
}
export function forwardingReason({ name, raw, state, inherited }) {
  if (inherited) return '继承的配置只在工作台内生效'
  if (state !== 'on' || !raw || raw.serverName !== name) return '服务未启用或配置已变化'
  if (/^(?:liveverify|ssh)$/i.test(name) || /^pangea[-_]/i.test(name)) return '名称与内置服务冲突'
  if (raw.oauth || Object.keys(raw.env ?? {}).length || Object.keys(raw.headers ?? {}).length ||
      /\$\{/.test(JSON.stringify(raw))) return '存在认证、环境变量或自定义请求头'
  if (raw.cwd) return '配置依赖固定工作目录'
  if (raw.transport === 'stdio') {
    if (unsafeArguments(raw.command, raw.args ?? [])) return '启动命令或参数含认证或受限选项'
    return ''
  }
  if (raw.transport !== 'streamable-http' || !URL.canParse(raw.url)) return '不支持该传输方式或地址无效'
  const url = new URL(raw.url)
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
    ? '' : '地址含认证信息、查询参数或不支持的协议'
}

export async function mcpRows(ctx, signal) {
  const { servers, revision } = await connectorRows(ctx, signal)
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
    // A failed or uneditable row still belongs to the profile. If Connectors
    // omits its config, bind its removal to this exact list revision.
    const id = raw ? fingerprint(['mcp', row.id, raw]) : fingerprint(['mcp-opaque', row.id, revision])
    const deletable = row.inherited === false && !!row.id && typeof row.id === 'string' &&
      !!revision && typeof revision === 'string'
    const reason = forwardingReason(row)
    const eligible = enabled && !reason
    entries.push({ kind: 'mcp', id, name, enabled, eligible, reason, configuredOn: row.state === 'on',
      deletable, connector: deletable ? { id: row.id, revision } : undefined,
      state: status?.state ?? row.state, toolCount: status?.toolCount, connectedAt: status?.connectedAt, server: raw })
    live.delete(name)
  }
  for (const [name, status] of live) entries.push({ kind: 'mcp', name, state: status.state, toolCount: status.toolCount })
  return entries
}

async function deleteMcp(ctx, item, buildGuard, connectorRevision) {
  if (!item?.deletable) throw new ExtensionError('仅可删除当前用户添加的 MCP 服务，请刷新后重试。', 409)
  if (connectorRevision !== undefined && connectorRevision !== item.connector.revision) {
    throw new ExtensionError('MCP 配置已变更，请刷新后重试。', 409)
  }
  if (buildGuard) {
    try { await buildGuard.refreshForDispatch() }
    catch { throw new ExtensionError('暂时无法读取构建设置，请刷新后重试。', 503) }
    if (buildGuard.reserved(item.name)) {
      throw new ExtensionError('此服务已绑定自动化构建，请先在设置 → 流程绑定中解除绑定。', 409)
    }
  }
  // Only Connectors owns the underlying profile row, its OAuth grants and
  // credential references. The browser never supplies the native row id.
  const {id, revision} = item.connector
  let partial = false
  try { await ctx.get('connectors').removeServer(id, revision) }
  catch (error) {
    if (error?.code === 'connectors/conflict') throw new ExtensionError('MCP 配置已变更，请刷新后重试。', 409)
    // The row may already be gone if releasing its private credentials failed.
    const list = await optionalList(signal => connectorRows(ctx, signal), 5000)
    if (!list?.servers || list.servers.some(row => row.id === id)) {
      throw new ExtensionError('MCP 删除未完成，请刷新并检查服务配置。', 502)
    }
    partial = true
  }
  // Keep unrelated required services and SSH selection. A native profile edit
  // can race the removal, so retry only the settings merge, never the removal.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const policy = ctx.settings.describe().find(s => s.ns === POLICY)
      const ids = policy.value.requiredMcp ?? []
      if (ids.includes(item.id)) {
        await ctx.settings.update(POLICY, {requiredMcp: ids.filter(id => id !== item.id)}, policy.revision)
      }
      break
    } catch (error) {
      if (!attempt && error?.code === 'SETTINGS_CONFLICT') continue
      throw new ExtensionError('MCP 配置已删除，但分析必需设置未能同步，请检查设置。', 500)
    }
  }
  if (partial) throw new ExtensionError('MCP 配置已删除，但未能确认关联凭据已清理。', 502)
}

export async function readCatalog(ctx, {view, timeoutMs = 5000, dataRoot, buildGuard} = {}) {
  const [servers, skills] = await Promise.all([
    view === 'skills' ? [] : optionalList(signal => mcpRows(ctx, signal), timeoutMs),
    view === 'mcp' ? [] : optionalList(async signal => {
      const list = await ctx.skills.list({ signal })
      if (!Array.isArray(list) || list.some(row => typeof row?.name !== 'string' || typeof row.description !== 'string')) throw new Error('SKILL_LIST_INVALID')
      return skillRows(ctx, list, signal, dataRoot)
    }, timeoutMs)
  ])
  const policy = ctx.settings.describe().find(s => s.ns === POLICY)
  if (!policy) throw new Error('DSH extension policy unavailable')
  const unavailable = {}
  if (!servers) unavailable.mcp = 'MCP 服务列表暂时无法读取，请重试。'
  if (!skills) unavailable.skill = '技能列表暂时无法读取，请重试。'
  // ACP can only forward a whole server. The settings page and the worker
  // must agree about which servers are reserved for the build workflow.
  if (buildGuard && servers?.some(row => row.enabled)) {
    let ready = true
    try { await buildGuard.refreshForDispatch() } catch { ready = false }
    for (const row of servers) {
      if (row.enabled && (!ready || buildGuard.reserved(row.name))) {
        row.reserved = true
        row.eligible = false
        row.reason = ready ? '该服务已绑定自动化构建' : '暂时无法读取构建设置'
      }
    }
  }
  for (const row of servers ?? []) row.required = policy.value.requiredMcp?.includes(row.id)
  const entries = [...(servers ?? []), ...(skills ?? [])]
  catalogKeys(entries)
  return { entries, policy, unavailable,
    canRestorePackages: skills?.canRestorePackages || undefined }
}

async function change(ctx, input, view, buildGuard) {
  const { entries, policy, unavailable } = await readCatalog(ctx, {view, buildGuard})
  const { action, id, revision } = input
  if (revision !== policy.revision) throw new ExtensionError('设置已更改，请先刷新。', 409)
  if (view === 'bindings' && action === 'bind-flow') {
    return ctx.settings.update(POLICY, bindingPatch(input, entries, policy.value), revision)
  }
  if (action === 'delete-mcp') {
    if (view === 'skills' || unavailable.mcp) throw new ExtensionError('请先重新读取 MCP 列表。', 503)
    const item = entries.find(s => s.kind === 'mcp' && s.id && s.id === id)
    return deleteMcp(ctx, item, buildGuard, input.connectorRevision)
  }
  if (action === 'select-ssh') return ctx.settings.update(POLICY, sshPatch(input), revision)
  if (action === 'require' || action === 'optional') {
    const item = entries.find(s => s.id && s.id === id)
    const required = new Set(policy.value.requiredMcp)
    if (item?.kind !== 'mcp' || (action === 'require' && !item.eligible)) throw new ExtensionError('请先连接支持分析的服务。',409)
    if (action === 'require') required.add(id)
    else required.delete(id)
    return ctx.settings.update(POLICY, { requiredMcp:[...required] }, revision)
  }
  if (['install', 'update', 'enable', 'disable', 'install-package', 'install-build', 'restore-packages', 'delete'].includes(action)) {
    if (view === 'mcp' || unavailable.skill) throw new ExtensionError('请先重新读取技能列表。', 503)
    const skill = entries.find(s => s.kind === 'skill' && s.id && s.id === id)
    if (buildGuard && skill && (action === 'delete' || action === 'disable')) {
      let bindings
      try { bindings = await buildGuard.refresh() }
      catch { throw new ExtensionError('暂时无法读取构建设置，请刷新后重试。', 503) }
      const matches = bindings.filter(b => b.kind === 'skill' && b.provider === skill.name)
      const agentId = matches.some(b => b.execution === 'agent') && await agentProviderId(skill, AbortSignal.timeout(5000))
        .catch(() => undefined)
      const bound = matches.filter(b => b.execution === 'agent' ? b.provider_id === agentId : skill.native)
      if (bound.length) {
        const flows = bound.map(b => b.fetch_only ? '构建包获取' : '打桩自动构建').join('、')
        throw new ExtensionError('此技能已绑定「' + flows + '」，请先在设置 → 流程绑定中解除绑定。', 409)
      }
    }
    await writeSkill(ctx, entries, input)
    // ui-skill caches its initial skills/list for each open Session. After
    // DSH has reloaded this plugin's files, invalidate catalog consumers over
    // the same forwarded event that native plug-in updates use.
    ctx.emit('plugin-manager/changed', { reason: 'plugin' })
  } else throw new ExtensionError('未知操作。')
}

export async function readExtensionBody(req, origin, view) {
  if (req.headers.origin !== origin || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new ExtensionError('仅允许同源操作。', 403)
  }
  const chunks = []
  // Package data is base64-encoded. Keep ordinary requests under the original limit.
  const maxBytes = view === 'skills' ? 46 * 1024 * 1024 : 512 * 1024
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > maxBytes) throw new ExtensionError('请求过大。', 413)
    chunks.push(chunk)
  }
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch { /* invalid JSON */ }
  if (!['install-package', 'install-build'].includes(value?.action) && length > 512 * 1024) throw new ExtensionError('请求过大。', 413)
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  throw new ExtensionError('请求格式错误。')
}

export function apply(ctx, buildGuard) {
  ctx.effect(() => ctx.settings.configure({ auto: false }))
  const skillsAt = dataRoot => readCatalog(ctx, {view:'skills', dataRoot})
  ctx.effect(() => bindLiveSkillGrants(async dataRoot => liveGrants(await skillsAt(dataRoot))))
  ctx.effect(() => bindCoverageSkillResolver(async dataRoot => {
    const policy = ctx.settings.describe().find(s => s.ns === POLICY)
    const entries = await optionalList(async signal => {
      const rows = []
      await packageRows(rows, await rootPath(), dataRoot, signal, coverageFilter(policy.value))
      catalogKeys(rows)
      return rows
    }, 5000)
    return resolveCoverage({policy, entries:entries || [], unavailable:entries ? {} : {skill:'暂时无法读取查询技能，请重试。'}})
  }))
  let tail = Promise.resolve()
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE, handler: async (req, res) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    try {
      const view = new URL(req.url, 'http://localhost').searchParams.get('view')
      if (req.method === 'POST') {
        const input = await readExtensionBody(req, ctx.webServer.getOrigin(), view)
        const pending = tail.then(() => change(ctx, input, view, buildGuard))
        tail = pending.catch(() => {})
        await pending
      } else if (req.method !== 'GET') throw new ExtensionError('不支持此方法。', 405)
      const { entries, policy, unavailable, canRestorePackages } = await readCatalog(ctx, {view, buildGuard})
      // Deliberate allowlist. No raw server rows, file paths or credential references.
      const safe = entries.map(({ kind, id, key, coverage, live, assistant, name, description, enabled, eligible, state, toolCount, managed, source, required, reason,
        deletable, package: bundle, fileCount, scripts, dependencies, warnings, missingScript, removable, updatable, unregisterOnly }) => ({
        kind, id: eligible || managed || required || deletable || removable ? id : undefined, name, description,
        enabled, eligible, state, toolCount, managed, source, required, reason, deletable,
        ...(view === 'bindings' && { key, coverage, live, assistant }),
        ...(view === 'skills' && { package: bundle, fileCount, scripts, dependencies, warnings, missingScript, removable, updatable, unregisterOnly }),
      }))
      // Only the Skills page needs the user-managed package locations.
      const locations = view === 'skills'
        ? { personal:process.env.PANGEA_LOCAL_SKILLS_ROOT, project:process.env.PANGEA_DATA_ROOT, build:await rootPath().catch(() => undefined) } : undefined
      res.end(JSON.stringify({ entries: safe, locations, canRestorePackages, unavailable,
        ...(view === 'bindings' && bindingView(entries, policy.value)),
        revision: policy.revision, ssh: sshSelection(policy.value) }))
    } catch (error) {
      res.statusCode = error instanceof ExtensionError ? error.status : 500
      const conflicts = res.statusCode === 409 && Array.isArray(error.conflicts)
        ? error.conflicts.map(({ id, name }) => ({ id, name })) : undefined
      res.end(JSON.stringify({ error: error instanceof ExtensionError ? error.message : 'DSH 扩展操作失败，请刷新后重试。', conflicts }))
    }
  }}))
}
