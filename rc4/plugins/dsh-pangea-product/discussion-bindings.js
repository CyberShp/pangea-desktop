import { escapeText } from '@deepseek-ai/dsh-skill'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

// Native sessions publish a durable catalog, including on history restores.
// Limit the automatic loader to this discussion without changing explicit
// /skill invocations, other sessions or the global connector registry.
function previousCatalog(session) {
  const visible = new Set(session.surface.nodes)
  for (let index = session.seq - 1; index >= 0; index--) {
    const event = session.eventAt(index)
    if (event?.type === 'user/message' && event.data.source?.kind === 'skill-catalog' &&
        visible.has(event.seq) && Array.isArray(event.data.source.entries)) return event.data.source
  }
}

export function discussionCatalog(decision, session, skills) {
  if (decision.kind !== 'enter') return decision
  const original = decision.messages.find(item => item.source?.kind === 'skill-catalog')
  const previous = previousCatalog(session)
  const source = original?.source || previous
  if (!Array.isArray(source?.entries)) return decision
  const entries = source.entries.filter(row => skills.has(row?.name) && typeof row.description === 'string')
  const messages = decision.messages.filter(item => item !== original)
  if (previous && previous.incomplete === source.incomplete &&
      JSON.stringify(previous.entries) === JSON.stringify(entries)) return { ...decision, messages }
  const catalog = createUserMessage({
    source:{ ...source, ...(previous && {update:true}), entries },
    content:[{ type:'text', text:[
      entries.length ? '当前讨论可自动调用的技能如下，以本次列表为准。根据任务需要通过 skill 工具按名称加载。'
        : '当前讨论没有可自动调用的技能，请忽略此前的技能列表。',
      '用户通过 / 命令手动加载的技能无需重复加载。',
      '<available_skills>',
      ...entries.map(row => '- ' + escapeText(row.name) + '　' + escapeText(row.description)),
      '</available_skills>',
      ...(source.incomplete ? ['部分技能暂时无法读取。'] : []),
    ].join('\n') }],
  })
  return { ...decision, messages:original ? decision.messages.map(item => item === original ? catalog : item) : [...messages, catalog] }
}

export function discussionTools(ctx, agent, binding, entries) {
  const skills = new Set(entries.filter(row => row.kind === 'skill' && row.assistant &&
    binding.skills.includes(row.key)).map(row => row.name))
  const servers = entries.filter(row => row.kind === 'mcp' && row.name !== 'liveverify')
  const allowed = new Set(servers.filter(row => row.assistant && binding.mcp.includes(row.key)))
  const accepts = name => {
    if (!name.startsWith('mcp__') || name.startsWith('mcp__liveverify__')) return true
    const owners = servers.filter(row => name.startsWith('mcp__' + row.name + '__'))
    return owners.length === 1 && allowed.has(owners[0])
  }
  const deny = ctx.tools.getAll().map(tool => tool.name).filter(name => !accepts(name))
  if (!skills.size) deny.push('skill')
  return { skills, accepts, dispose:deny.length ? agent.ctx.tools.restrict({deny}) : undefined }
}

export function limitDiscussionTools(ctx, turns) {
  ctx.on('agent/pre-step', async ({agent}, next) => {
    const selection = turns.get(agent)?.tools
    const decision = await next()
    return selection ? discussionCatalog(decision, agent.session, selection.skills) : decision
  }, { prepend:true })
  // A connector may publish fresh tools after ToolStep capture.
  ctx.on('tools/execute', (exec, next) => {
    const selection = turns.get(exec.agent)?.tools
    if (!selection || (exec.name === 'skill' ? selection.skills.has(exec.arguments?.name) : selection.accepts(exec.name))) {
      return next()
    }
    const message = '此工具未在当前讨论中启用，请检查设置 → 流程绑定。'
    return { isError:true, error:{message}, content:[{type:'text', text:message}] }
  })
}
