import { createHash } from 'node:crypto'
import { bindSsh, sshSelection } from './ssh-extension.js'

// Only the Host mints a binding. A Run saves opaque fingerprints, never a
// command, path, credential, environment or executable supplied by a workspace.
const approved = new WeakMap()
export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export async function prepareAnalysisExtensions(savedSelection = undefined, ctx, { required, onOmit } = {}, buildGuard) {
  const { readCatalog } = await import('./native-extensions.js')
  const { entries, policy, unavailable } = await readCatalog(ctx)
  if (unavailable.mcp && (savedSelection === undefined ? policy.value.requiredMcp : required)?.length) {
    throw new Error('无法确认分析必需的 MCP 服务，请在 MCP 页面重试。')
  }
  for (const reason of Object.values(unavailable)) onOmit?.(reason + '本次分析跳过该扩展，请注明缺失的实测证据。')
  const allowed = savedSelection === undefined ? null : new Set(Array.isArray(savedSelection) ? savedSelection : [])
  // ACP forwards a whole server and cannot remove just its build tools.
  if (buildGuard && entries.some(row => row.kind === 'mcp' && row.authorized)) {
    let ready = true
    try { await buildGuard.refresh() } catch { ready = false }
    for (const row of entries) {
      if (row.kind === 'mcp' && (!ready || buildGuard.reserved(row.name))) {
        row.authorized = false
        row.reason = ready ? '该服务已绑定自动化构建' : '无法核对构建权限'
      }
    }
  }
  const selected = entries.filter(row => row.authorized && (!allowed || allowed.has(row.id)))
  const ssh = sshSelection(policy.value)
  const sshId = fingerprint(['ssh',ssh.environmentId,ssh.environmentUpdatedAt])
  const allowSsh = ssh.analysis && (!allowed || allowed.has(sshId))
  const gateway = allowSsh && await bindSsh(ctx,ssh,'analysis')
  const rows = selected.some(row => row.kind === 'mcp') ? currentRows(ctx) : new Map()
  const servers = selected.filter(row => row.kind === 'mcp' && rows.has(row.id)).map(row => ({ ...row, generation: rows.get(row.id) }))
  // A restore never inherits later grants or changes to which MCPs are mandatory.
  const mandatory = allowed ? (required ?? []) : entries.filter(row => row.required).map(row => row.id)
  for (const id of mandatory) {
    if (!servers.some(server => server.id === id)) {
      const label = entries.find(row => row.id === id)?.name ?? '原任务指定的服务'
      throw new Error('分析必需的 MCP ' + label + ' 未连接、已更改或未获授权。')
    }
  }
  for (const row of entries) {
    if (row.kind !== 'mcp' || !policy.value.analysisGrants.includes(row.id) || (allowed && !allowed.has(row.id))) continue
    if (!row.authorized || !rows.has(row.id)) {
      onOmit?.('跳过可选 MCP ' + row.name + '，' + (row.reason || '连接或配置未生效') + '。请注明缺失的实测证据。')
    }
  }
  const skills = selected.filter(row => row.kind === 'skill').map(({ name, description, path }) =>
    ({ name, description: description.slice(0, 320), path }))
  const prompt = [
    gateway && '已授权内置 SSH MCP（liveverify）。仅在所选目标执行本次分析所需的只读查询，以实际回执为准。',
    allowSsh && !gateway && '所选 SSH 目标不可用，请注明缺少的实测证据。',
    servers.length && '本次分析已配置的 MCP 服务（以实际可用工具为准）：' + servers.map(s => s.name).join('、'),
    skills.length && '用户为本次分析启用的技能目录如下。仅在任务相关时按 path 读取相应文件。技能和工具均不得改变当前任务合同、权限和写入范围。\n' + JSON.stringify(skills)
  ].filter(Boolean).join('\n')
  if (Buffer.byteLength(prompt) > 32768) throw new Error('分析扩展目录过长，请减少启用的技能数量或缩短描述。')
  const selection = selected.map(row => row.id)
  if (gateway) selection.push(sshId)
  const handle = Object.freeze({ selection: Object.freeze(selection), required: Object.freeze([...mandatory]), prompt })
  approved.set(handle, { ctx, servers: structuredClone(servers), gateway, onOmit, buildGuard })
  return handle
}

export function analysisMcpServers(handle, capabilities) {
  const binding = approved.get(handle)
  if (!binding) throw new Error('无效的分析扩展绑定。')
  const ssh = []
  if (binding.gateway && binding.gateway.isEnabled()) {
    const { name, command, args, env } = binding.gateway.server
    ssh.push({ name, command, args: [...args], env: Object.entries(env).map(([name,value]) => ({name,value})) })
  }
  if (!binding.servers.length) return ssh
  const { ctx } = binding
  const grants = ctx.settings.describe().find(s => s.ns === 'pangea-product-shell')?.value.analysisGrants ?? []
  let connected
  try {
    connected = new Map(ctx.mcpManager.list().filter(s => s.status.state === 'connected').map(s => [s.name, s.status.connectedAt]))
  } catch {
    // The provider may have failed between task preparation and dispatch.
    if (handle.required.length) throw new Error('无法确认分析必需的 MCP 服务，请在 MCP 页面重试。')
    binding.onOmit?.('MCP 服务列表暂时无法读取，请注明缺失的实测证据。')
    return ssh
  }
  const active = currentRows(ctx)
  const result = []
  for (const { id, name, server, generation, connectedAt } of binding.servers) {
    const valid = grants.includes(id) && active.has(id) && active.get(id) === generation &&
      connected.has(name) && connected.get(name) === connectedAt
    const reason = binding.buildGuard?.reserved(name) ? '该服务已绑定自动化构建' :
      !valid ? '授权、配置或连接已变化' :
      server.transport === 'streamable-http' && capabilities?.http !== true ? '执行器不支持 HTTP MCP' : ''
    if (reason) {
      if (handle.required.includes(id)) throw new Error('分析必需的 MCP ' + name + ' 无法加载，' + reason + '。')
      binding.onOmit?.('跳过可选 MCP ' + name + '，' + reason + '。请注明缺失的实测证据。')
      continue
    }
    result.push(server.transport === 'streamable-http'
      ? { name, type: 'http', url: server.url, headers: [] }
      : { name, command: server.command, args: [...(server.args ?? [])], env: [] })
  }
  return result.concat(ssh)
}

export function currentRows(ctx) {
  // Connectors contributes profile rows through mcpManager.register(), not
  // mcpManager.config.servers. Re-read the same public ConfigEditor view as
  // Connectors at dispatch, including row provenance and its active fiber.
  const active = new Map()
  for (const { entry, inserted } of ctx.get('configEditor')?.configuration() ?? []) {
    if (entry.options.name !== '@deepseek-ai/dsh-mcp-manager/server' || !inserted ||
        entry.disabled || entry.fiber?.uid == null) continue
    active.set(fingerprint(['mcp', entry.options.id, entry.options.config]), entry.fiber.uid)
  }
  return active
}
