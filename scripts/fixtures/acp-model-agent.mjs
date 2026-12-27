import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
const fixtureMode = process.env.PANGEA_FIXTURE_MODE
const mode = fixtureMode.replace('-drift', '')
const failure = mode === 'mcp' && JSON.parse(process.env.PANGEA_FIXTURE_FAILURE || 'null')
// Discovery and analysis use separate processes. Simulate a changed Agent default
// between them to verify that the host freezes the discovered model ID.
const defaultStatePath = process.env.PANGEA_FIXTURE_DEFAULT_STATE
let model = fixtureMode.endsWith('-drift') && existsSync(defaultStatePath) ? 'fixture/selected' : 'fixture/default'
if (fixtureMode.endsWith('-drift')) writeFileSync(defaultStatePath, model)
let pendingPrompt, promptCount = 0, effort = 'medium'
const options = () => [{ id: 'llm', name: 'Model', category: 'model', type: 'select', currentValue: model,
  options: [{ group: 'fixture', name: 'Fixture', options: [
    { value: 'fixture/default', name: 'Default' }, { value: 'fixture/selected', name: 'Selected' },
  ] }] },
  ...(mode === 'mcp' && model === 'fixture/selected' ? [
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort,
      options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }] },
  ] : [])]
const send = value => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`)
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line)
  appendFileSync(process.env.PANGEA_FIXTURE_LOG, `${line}\n`)
  const reply = result => send({ id: request.id, result })
  if (request.method === 'initialize' && mode !== 'hang') reply({ protocolVersion: 1, agentCapabilities: mode === 'mcp' ? { loadSession: true } : {} })
  if (failure && request.method === failure.method && (!failure.onlyWithMcp || request.params.mcpServers.length)) {
    if (failure.sessionStarted) send({ method: 'session/update', params: { sessionId: 'models-session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'already bound' },
    } } })
    send({ id: request.id, error: failure.error })
    return
  }
  if (request.method === 'session/load' && mode === 'mcp') reply({})
  if (request.method === 'session/new') reply({ sessionId: 'models-session',
    ...(mode === 'none' ? {} : mode === 'legacy' ? { models: { currentModelId: model, availableModels: [
      { modelId: 'fixture/default', name: 'Default' }, { modelId: 'fixture/selected', name: 'Selected' },
    ] } } : { configOptions: options() }) })
  if (['session/set_config_option', 'session/set_model'].includes(request.method)) {
    if (mode === 'reject') { send({ id: request.id, error: { code: -32602, message: 'Model access denied' } }); return }
    if (request.params.configId === 'effort') {
      if (!failure?.ignoreEffort) effort = request.params.value
      if (failure?.switchModel) model = 'fixture/default'
    } else if (mode !== 'ignored') model = request.params.value ?? request.params.modelId
    reply(request.method === 'session/set_model' ? {} : { configOptions: options() })
  }
  if (request.method === 'session/cancel' && mode === 'cancel-confirmed' && pendingPrompt) {
    send({ id: pendingPrompt.id, result: { stopReason: 'cancelled' } }); pendingPrompt = null
  }
  if (request.method === 'session/prompt') {
    if (['cancel-confirmed', 'cancel-ignored'].includes(mode) && promptCount++ === 0) {
      pendingPrompt = request
      send({ method: 'session/update', params: { sessionId: 'models-session', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '就绪' },
      } } })
      return
    }
    send({ method: 'session/update', params: { sessionId: 'models-session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: model },
    } } })
    reply({ stopReason: 'end_turn' })
  }
}).on('close', () => process.exit(0))
