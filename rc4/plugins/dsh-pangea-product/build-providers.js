import { isDeepStrictEqual } from 'node:util'
import { fingerprint, currentRows } from './analysis-extensions.js'
import { mcpRows } from './native-extensions.js'
import { buildErrors, buildFailure, executeSkill, matchesBuildIdentity } from './build-skill.js'
import { buildCandidates } from './build-candidates.js'
import { buildAgents, executeAgentSkill } from './build-agent.js'
import { fetchArtifact, fetchGrant } from './build-fetch.js'

const actions = new Set(['start', 'status', 'artifacts', 'cancel'])
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const check = ok => { if (!ok) throw new Error('构建服务或运行设置已变化。') }
const limit = 256 * 1024
const blocked = '此工具已绑定自动化构建，请通过构建入口操作。'

function json(value) {
  check(object(value))
  const text = JSON.stringify(value)
  check(Buffer.byteLength(text) <= limit)
  return text
}

async function bounded(signal, operation) {
  signal.throwIfAborted()
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([operation(), cancelled]) }
  finally { signal.removeEventListener('abort', abort) }
}

// Only profile rows owned by Connectors, currently mounted by DSH. A build
// grant never forwards headers, credential templates or a command to an Agent.
// The UI selects the suffix of the DSH public name, never a raw wire command.
function mcpProviders(ctx, rows) {
  const active = currentRows(ctx)
  const live = ctx.mcpManager.list()
  const available = ctx.tools.getAll()
  const result = []
  for (const row of rows) {
    const { name, server } = row
    if (!row.enabled || !active.has(row.id) || server?.serverName !== name || server.toolLoading === 'on-demand' ||
        !/^[A-Za-z0-9_-]{1,32}$/.test(name) || /^(ssh|liveverify)$/i.test(name)) continue
    const peer = live.find(s => s.name === name && s.configured && s.status.state === 'connected')
    if (!peer || peer.status.connectedAt !== row.connectedAt) continue
    const prefix = 'mcp__' + name + '__'
    const defs = available.filter(tool => tool.name.startsWith(prefix) &&
      tool.output?.schema?.properties?.structuredContent && typeof tool.execute === 'function')
    // Prefixes can overlap when a server name contains "__". Never let an
    // ambiguous namespace or a loader stand in for an individual MCP tool.
    if (!defs.length || defs.length !== peer.status.toolCount || defs.length > 512 ||
        defs.some(tool => live.some(s => s.name !== name && tool.name.startsWith('mcp__' + s.name + '__')))) continue
    const mapped = new Map(defs.map(tool => [tool.name.slice(prefix.length), tool]))
    const tools = [...mapped.keys()].sort()
    const id = fingerprint(['build-mcp-v1', row.id, tools.map(key => {
      const tool = mapped.get(key)
      return [key, tool.description, tool.parameters, tool.output.schema]
    })])
    result.push({ descriptor: { kind: 'mcp', id, name, tools }, mapped })
  }
  return result
}

async function providers(ctx, query) {
  const signal = AbortSignal.timeout(5000)
  const name = query?.fetch_provider
  if (name !== undefined && (typeof name !== 'string' || !name)) return []
  const failure = (name, scope) => [{descriptor:{ kind:'issue', name, scope,
    reason:signal.aborted ? '扫描超时，请刷新服务列表。' : '读取失败，请检查服务状态后刷新。' }}]
  const [skills, servers] = await Promise.all([
    bounded(signal, () => buildCandidates(ctx, signal, name)).catch(() => failure('Skills')),
    name ? [] : bounded(signal, async () => mcpProviders(ctx, await mcpRows(ctx, signal)))
      .catch(() => failure('MCP', 'build')),
  ])
  let agents
  const rows = [...skills, ...servers].map(({descriptor}) => {
    if (descriptor.execution !== 'agent') return descriptor
    agents ??= buildAgents(ctx)
    if (!agents.length) return { kind:'issue', name:descriptor.name,
      reason:'普通 Skill 需要外部 Agent。请在设置中检测可用 Agent，再刷新服务列表。' }
    return { ...descriptor, agents }
  })
  return name ? rows.filter(row => row.fetch) : rows
}

async function invoke(ctx, guard, request, signal) {
  const { provider_id, tool, action, input, main_package } = request
  check(actions.has(action) && typeof provider_id === 'string' && /^[a-f0-9]{64}$/.test(provider_id) &&
    typeof tool === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(tool))
  const agentStart = request.agent === true && action === 'start'
  const payload = json(input)
  const authorize = async () => {
    const rows = await bounded(signal, guard.refresh)
    if (!rows.length) throw buildFailure('BUILD_NOT_BOUND')
    const match = rows.find(row => !row.fetch_only && row.provider_id === provider_id && row.tools[action] === tool &&
      row.execution === request.execution && row.agent_provider === request.agent_provider &&
      isDeepStrictEqual(row.main_package, main_package))
    if (!match || (agentStart && match.allow_agent !== true)) throw buildFailure('BUILD_BINDING_MISMATCH')
    return match
  }
  const binding = await authorize()
  const matches = ({ descriptor }) => matchesBuildIdentity(descriptor, binding) && descriptor.name === binding.provider &&
    descriptor.kind === binding.kind && descriptor.tools.includes(tool)
  let result
  if (binding.kind === 'skill') {
    const bundle = (await bounded(signal, () => buildCandidates(ctx, signal, binding.provider))).find(matches)
    if (!bundle || tool !== action || (agentStart && !bundle.descriptor.modelInvocable)) throw buildFailure('BUILD_BINDING_MISMATCH')
    if (bundle.descriptor.execution !== binding.execution) throw buildFailure('BUILD_BINDING_MISMATCH')
    if (binding.execution === 'agent') {
      if (main_package || Object.hasOwn(input, 'parameters') || Object.hasOwn(input, 'build_variant'))
        throw buildFailure('INVALID_BUILD_PARAMETERS')
      result = await executeAgentSkill(ctx, bundle, binding, action, JSON.parse(payload), signal, authorize)
    } else {
      result = await executeSkill(bundle, action, payload, signal, authorize, { main_package: binding.main_package })
    }
  } else {
    check(!main_package)
    const args = JSON.parse(payload)
    if (Object.hasOwn(args, 'parameters') || Object.hasOwn(args, 'build_variant')) throw buildFailure('INVALID_BUILD_PARAMETERS')
    const rows = await bounded(signal, () => mcpRows(ctx, signal))
    await authorize()
    const provider = mcpProviders(ctx, rows).find(matches)
    const definition = provider?.mapped.get(tool)
    check(definition && ctx.tools.get(definition.name) === definition)
    const reply = await bounded(signal, () => definition.execute(args, { signal }))
    check(!reply?.isError)
    result = reply.structuredContent
  }
  signal.throwIfAborted()
  return JSON.parse(json(result))
}

export function installBuildProviders(ctx) {
  let epoch = 0
  let bindings = []
  // Keep bound MCP schemas out of the model's inherited tool declarations.
  // The dispatch check below also covers stale steps and local overrides.
  const masks = new Map()
  const transfers = new Map()
  let denied = new Set()
  const release = agent => {
    const dispose = masks.get(agent)
    masks.delete(agent)
    dispose?.()
  }
  const attach = agent => {
    if (denied.size && !masks.has(agent)) {
      masks.set(agent, agent.ctx.tools.restrict({ deny: [...denied] }))
    }
  }
  const set = rows => {
    check(Array.isArray(rows) && rows.every(row => ['skill', 'mcp'].includes(row?.kind) &&
      typeof row.provider === 'string' && object(row.tools)))
    bindings = structuredClone(rows)
    epoch++
    for (const [controller, grant] of transfers) if (!grant(bindings)) controller.abort()
    const names = new Set(rows.filter(row => row.kind === 'mcp').flatMap(row =>
      Object.values(row.tools).map(tool => 'mcp__' + row.provider + '__' + tool)))
    if (names.size === denied.size && [...names].every(name => denied.has(name))) return
    for (const agent of masks.keys()) release(agent)
    denied = names
    for (const agent of ctx.agents.list()) attach(agent)
  }
  const guard = {
    async refresh() {
      const snapshot = epoch
      const rows = await bounded(AbortSignal.timeout(5000), () => ctx.serial('pangea/build-guard'))
      if (snapshot === epoch) set(rows)
      return bindings
    },
    // The owning profile emits every bind/unbind below. A transient read
    // failure must not disable unrelated tools once we know the reserved
    // set. Build submissions always use refresh() directly, never this path.
    async refreshForDispatch() {
      try { await guard.refresh() }
      catch (error) { if (!epoch) throw error }
    },
    reserved: name => bindings.some(row => row.kind === 'mcp' && row.provider === name),
  }
  ctx.on('agent/created', async ({ agent }) => {
    try { await guard.refresh() } catch { /* Dispatch remains guarded when the store is unavailable. */ }
    attach(agent)
  }, { global: true })
  ctx.on('agent/disposed', ({ agent }) => release(agent), { global: true })
  ctx.effect(() => () => {
    for (const controller of transfers.keys()) controller.abort()
    for (const agent of masks.keys()) release(agent)
  })
  ctx.on('pangea/build-guard-changed', set)
  ctx.on('pangea/build-providers', query => providers(ctx, query))
  ctx.on('pangea/build-fetch', async request => {
    const controller = new AbortController()
    const grant = fetchGrant(request)
    transfers.set(controller, grant)
    try { return await fetchArtifact(ctx, guard, request, controller.signal, grant) }
    finally { transfers.delete(controller) }
  })
  ctx.on('pangea/build-invoke', async request => {
    const agent = request?.execution === 'agent'
    const revoked = new AbortController()
    if (agent) transfers.set(revoked, rows => rows.some(row => !row.fetch_only && row.execution === 'agent' &&
      row.provider_id === request.provider_id && row.agent_provider === request.agent_provider &&
      row.tools[request.action] === request.tool && (!request.agent || request.action !== 'start' || row.allow_agent)))
    const signal = AbortSignal.any([AbortSignal.timeout(agent ? 120000 : 30000), revoked.signal,
      ...(request?.signal ? [request.signal] : [])])
    try { return await invoke(ctx, guard, request, signal) }
    catch (error) {
      if (revoked.signal.aborted) throw buildFailure('BUILD_BINDING_MISMATCH')
      // Reconstruct fixed errors here. Never pass through an SDK error,
      // subprocess stderr, URL or other arbitrary diagnostic.
      if (signal.reason?.name === 'TimeoutError' || error?.name === 'TimeoutError' || error?.code === 'MCP_TIMEOUT')
        throw buildFailure('BUILD_TIMEOUT')
      // DSH wraps MCP isError replies in an exception with the text as message.
      const code = error?.code === 'MCP_TOOL_ERROR' ? error.message : error?.code
      if (typeof code === 'string' && Object.hasOwn(buildErrors, code)) throw buildFailure(code)
      if (agent) throw buildFailure('BUILD_AGENT_FAILED')
      throw new Error('构建接入未返回有效回执，请核对配置及平台状态。')
    } finally { transfers.delete(revoked) }
  })
  // Native model calls pass through DSH dispatch. Only the trusted host
  // bridge above can call a reserved definition directly after authorization.
  ctx.on('tools/execute', async (exec, next) => {
    if (!exec.name.startsWith('mcp__')) return next()
    let message
    try {
      await guard.refreshForDispatch()
      if (denied.has(exec.name)) message = blocked
    } catch { message = '暂时无法读取构建工具绑定。' }
    if (message) return { isError: true, error: { message }, content: [{ type: 'text', text: message }] }
    return next()
  })
  return guard
}
