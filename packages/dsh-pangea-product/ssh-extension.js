import { sshEnabled } from './extensions-store.js'

// Only Companion can issue the local MCP transport. Persisted settings never
// contain an executable, gateway address or credentials.
export async function bindSsh(ctx, root, binding, scope) {
  const { environmentId, environmentUpdatedAt } = binding
  if (!binding[scope] || !environmentId) return
  try {
    const server = await ctx?.serial?.('pangea/ssh-mcp', {
      environmentId, environmentUpdatedAt, scope,
      isEnabled: () => sshEnabled(root, binding, scope)
    })
    if (server?.name === 'liveverify' && server.transport === 'stdio' && server.command === process.execPath &&
        server.args?.length === 2 && server.args[1] === '--ssh' && server.env?.PANGEA_SSH_TOKEN) return server
  } catch {
    // Do not log endpoint details or key-provider errors.
  }
  ctx?.logger?.warn('内置 SSH MCP 未挂载，请在设置中检查已选环境并重新启用。')
}
