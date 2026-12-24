import { dirname } from 'node:path'
import { createScope } from '@deepseek-ai/dsh-scope'
import { apply as connectMcp } from '@deepseek-ai/dsh-mcp-client'
import { readExtensions, resolveExtensionServer } from './extensions-store.js'
import { bindSsh } from './ssh-extension.js'

export const name = 'pangea-discussion-extensions'
export const inject = ['systemPrompt', 'tools', 'skills']

// An MCP endpoint can echo a request header in diagnostics, discovery or a
// result. Never pass transport errors to the model or retain echoed bindings.
function protectedTools(ctx, agent, server) {
  const bindings = server.name === 'liveverify' ? [server.env.PANGEA_SSH_TOKEN] :
    Object.values(server.env ?? server.headers ?? {}).map(value => value.replace(/^Bearer /, ''))
  function containsBinding(value) {
    if (typeof value === 'string') return bindings.some(token => token && value.includes(token))
    if (!value || typeof value !== 'object') return false
    return Object.entries(value).some(([key, item]) => containsBinding(key) || containsBinding(item))
  }
  return {
    register(tool) {
      if (ctx.tools.get(tool.name, agent) || containsBinding(tool)) return () => {}
      return ctx.tools.register({
        ...tool,
        async execute(args, exec) {
          if (exec.agent !== agent) throw new Error('此工具仅适用于当前讨论。')
          try {
            const result = await tool.execute(args, exec)
            if (!containsBinding(result)) return result
          } catch {
            exec.signal.throwIfAborted()
          }
          throw new Error('MCP 调用未成功，或结果包含受保护的配置值。')
        }
      })
    }
  }
}

async function mountServer(ctx, agent, item, signal, builtin = false) {
  const scope = createScope(ctx, agent)
  const warning = () => ctx.logger.warn('讨论助手的 MCP 服务不可用，请在设置中测试连接。')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)])
  let stop
  try {
    const server = builtin ? item : resolveExtensionServer(item)
    // Keep resolved credentials out of Cordis plugin config and inventory.
    // One namespace per discussion allows two sessions to use the same name.
    const local = scope.ctx
    const ready = connectMcp({
      root: ctx,
      effect: (setup, label) => local.effect(setup, label),
      get: key => local.get(key),
      logger: { info() {}, error: warning, warn: warning },
      tools: protectedTools(local, agent, server)
    }, {
      ...server, serverName: server.name, pangeaManaged: true,
      failOnStartupError: true, reconnect: { enabled: false }, toolCallTimeoutMs: 60000
    })
    await Promise.race([ready, new Promise((_, reject) => {
      stop = () => reject(new Error('MCP 连接已取消或超时。'))
      deadline.addEventListener('abort', stop, { once: true })
      deadline.throwIfAborted()
    })])
  } catch {
    if (!signal.aborted) warning()
    await scope.dispose()
  } finally {
    if (stop) deadline.removeEventListener('abort', stop)
  }
}

async function mountTurn(ctx, root, agent, signal, state) {
  if (await ctx.serial('pangea/is-discussion', agent.id) !== true) return false
  const snapshot = await readExtensions(root, { assistantContent: true })
  const servers = snapshot.servers.filter(item => item.assistant === true)
  const gateway = await bindSsh(ctx, root, snapshot.ssh, 'assistant')
  const skills = snapshot.skills.filter(item =>
    item.source === 'managed' && item.assistant === true && !item.error && item.content)
  if (!servers.length && !skills.length && !gateway) return false
  signal.throwIfAborted()
  const scope = createScope(ctx, agent)
  state.scope = scope
  if (skills.length) {
    const current = await ctx.skills.list({ scope: agent, cwd: agent.session.header.cwd, signal })
    for (const skill of skills) {
      if (current.some(row => row.name === skill.name)) continue
      scope.ctx.skills.register({
        name: skill.name, description: skill.description, content: skill.content,
        source: 'custom', provider: name, path: skill.path,
        resourceBase: { kind: 'directory', path: dirname(skill.path) },
        invocation: { modelInvocable: true, userInvocable: skill.userInvocable }
      })
    }
  }
  signal.throwIfAborted()
  const connections = servers.map(server => mountServer(scope.ctx, agent, server, signal))
  if (gateway) connections.push(mountServer(scope.ctx, agent, gateway, signal, true))
  await Promise.all(connections)
  return connections.length > 0
}

export function apply(ctx, { root }) {
  const turns = new WeakMap()
  async function release(agent) {
    const state = turns.get(agent)
    if (!state) return
    // Keep the old turn visible until asynchronous transport cleanup ends.
    // A new turn racing shutdown must reassemble after that scope is gone.
    await state.scope?.dispose()
    if (turns.get(agent) === state) turns.delete(agent)
  }
  ctx.on('agent/status', ({ agent, status }) => status === 'idle' ? release(agent) : undefined)
  ctx.on('agent/disposed', ({ agent }) => release(agent))

  // AgentLoop assembles the tool schemas BEFORE agent/pre-step (where the
  // standard skill tool publishes its catalog). Load once per turn and have
  // DSH recompute its own native/code-mode schemas on the first request.
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const { agent, scope, signal } = context
    if (!agent || agent !== scope || agent.id !== agent.session.id ||
      agent.session.header.origin === 'subagent' || !signal || agent.status !== 'running') return next()
    const previous = turns.get(agent)
    if (previous?.signal === signal) return next()
    if (previous) await release(agent)
    const state = { signal }
    turns.set(agent, state)
    let refresh = previous?.scope !== undefined
    try {
      if (await mountTurn(ctx, root, agent, signal, state)) refresh = true
    } catch {
      await state.scope?.dispose()
      signal.throwIfAborted()
      ctx.logger.warn('讨论助手扩展加载失败，本轮仅使用原有工具和技能。')
    }
    signal.throwIfAborted()
    return refresh ? ctx.systemPrompt.assemble(context) : next()
  }, { prepend: true })
}
