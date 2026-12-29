import { createScope } from '@deepseek-ai/dsh-scope'
import { apply as connectMcp } from '@deepseek-ai/dsh-mcp-client'
import { fileURLToPath } from 'node:url'
import { discussionTools, limitDiscussionTools } from './discussion-bindings.js'
import { ExtensionError } from './native-skills.js'

const companionEntry = fileURLToPath(new URL('./live-verification-mcp.mjs',import.meta.resolve('dsh-pangea-companion')))
const current = ctx => ctx.settings.describe().find(s => s.ns === 'pangea-product-shell')?.value
export function sshSelection(value) {
  return {
    environmentId: value?.sshId || '', environmentUpdatedAt: value?.sshUpdatedAt || '',
  }
}
function same(a,b) {
  return !!a.environmentId && !!a.environmentUpdatedAt &&
    a.environmentId === b.environmentId && a.environmentUpdatedAt === b.environmentUpdatedAt
}

export function sshPatch(input) {
  const { action, environmentId, environmentUpdatedAt } = input
  const keys = ['action','environmentId','environmentUpdatedAt','revision']
  const valid = typeof environmentId === 'string' && environmentId.length <= 512 &&
    !/[\0-\x1f\x7f]/.test(environmentId) && typeof environmentUpdatedAt === 'string' &&
    environmentUpdatedAt.length <= 64 && (environmentId ? Number.isFinite(Date.parse(environmentUpdatedAt)) : !environmentUpdatedAt)
  if (valid && action === 'select-ssh' && Object.keys(input).every(k => keys.includes(k))) {
    return { sshId:environmentId, sshUpdatedAt:environmentUpdatedAt }
  }
  throw new ExtensionError('SSH 目标已变化，请刷新后重新选择。',409)
}

// Companion owns the saved devices, revision check, credential resolution,
// management lock and execution guard. No client-supplied transport is accepted.
export async function bindSsh(ctx,selection,scope) {
  if (!['analysis', 'assistant'].includes(scope)) return
  const {environmentId,environmentUpdatedAt} = selection
  const isEnabled = () => same(sshSelection(current(ctx)),selection)
  if (!isEnabled()) return
  try {
    const peer = await ctx.serial('pangea/ssh-mcp',{environmentId,environmentUpdatedAt,scope,isEnabled})
    const env = peer?.env
    if (!isEnabled() || peer?.name !== 'liveverify' || peer.transport !== 'stdio' ||
        peer.command !== process.execPath || !Array.isArray(peer.args) || peer.args.length !== 2 ||
        peer.args[0] !== companionEntry || peer.args[1] !== '--ssh' ||
        !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(env?.PANGEA_SSH_URL) ||
        !/^[a-f0-9]{64}$/.test(env?.PANGEA_SSH_TOKEN) ||
        !['host','array','host,array'].includes(env?.PANGEA_SSH_TARGETS)) return
    const {PANGEA_SSH_URL,PANGEA_SSH_TOKEN,PANGEA_SSH_TARGETS} = env
    const server = {name:'liveverify',transport:'stdio',command:process.execPath,args:[companionEntry,'--ssh'],
      env:{PANGEA_SSH_URL,PANGEA_SSH_TOKEN,PANGEA_SSH_TARGETS,...(process.versions.electron ? {ELECTRON_RUN_AS_NODE:'1'} : {})}}
    return {server,isEnabled}
  } catch {
    // Never relay a transport error to the browser, model or log.
    return undefined
  }
}

// DSH captures a ToolStep before system-prompt/assemble. Prepare only on
// a user prompt, including when its Agent is created by the resume path.
export function discussionSsh(ctx, buildGuard) {
  const turns = new WeakMap()
  const pending = new Map()
  limitDiscussionTools(ctx, turns)
  async function release(agent) {
    const state = turns.get(agent)
    if (!state) return
    turns.delete(agent)
    state.tools?.dispose?.()
    await state.mounted?.dispose()
  }
  async function attach(agent,selection, binding) {
    if (!agent || agent.id !== agent.session?.id || agent.session.header.origin === 'subagent') return
    const previous = turns.get(agent)
    if (previous) return previous.ready
    const state = {}
    turns.set(agent,state)
    state.ready = (async () => {
      if (await ctx.serial('pangea/is-discussion',agent.id) !== true) return
      if (binding) {
        const { readCatalog } = await import('./native-extensions.js')
        const { entries } = await readCatalog(ctx, {buildGuard})
        if (turns.get(agent) !== state) return
        state.tools = discussionTools(ctx, agent, binding, entries)
      }
      if (!selection.environmentId) return
      try {
        const gateway = await bindSsh(ctx,selection,'assistant')
        if (!gateway || turns.get(agent) !== state) return
        state.mounted = createScope(ctx,agent)
        const mount = state.mounted.ctx.plugin({
          name:'pangea-discussion-ssh',inject:['tools'],
          apply:local=>connectMcp(local,{
            ...gateway.server, serverName:'liveverify', failOnStartupError:true, reconnect:{enabled:false},
            toolCallTimeoutMs:60000, startupTimeoutMs:8000, closeTimeoutMs:5000, expandTemplates:false,
          }),
        })
        await mount.await()
      } catch {
        await state.mounted?.dispose()
        state.mounted = undefined
        ctx.logger.warn('当前讨论未挂载 SSH MCP，请检查所选环境和连接。')
      }
    })()
    await state.ready
  }
  ctx.on('agent/status',({agent,status}) => status === 'idle' ? release(agent) : undefined)
  ctx.on('agent/disposed',({agent}) => release(agent))
  ctx.on('agent/created',async ({agent}) => {
    const entry = pending.get(agent.id)
    if (entry) await attach(agent,entry.selection,entry.binding)
  })
  ctx.on('pangea/before-prompt',async id => {
    const value = current(ctx)
    const selection = sshSelection(value)
    const binding = value?.flowBindings?.find(row => row.flow === 'assistant')
    if ((!selection.environmentId && !binding) || !id) return
    const entry = pending.get(id) ?? {selection, binding, count:0}
    entry.count++
    pending.set(id,entry)
    const finish = async () => {
      if (--entry.count) return
      pending.delete(id)
      const agent = ctx.agents.get(id)
      if (agent?.status === 'idle') await release(agent)
    }
    try {
      await attach(ctx.agents.get(id),entry.selection,entry.binding)
      return finish
    } catch (error) {
      await finish()
      throw error
    }
  })
}
