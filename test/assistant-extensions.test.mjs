import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, it } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import SessionStore from '@deepseek-ai/dsh-session'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as skillTool from '@deepseek-ai/dsh-tool-skill'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as product from '../packages/dsh-pangea-product/index.js'
import { changeExtensions, readExtensions } from '../packages/dsh-pangea-product/extensions-store.js'

const cleanups = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

// Real stdio transport, local synthetic MCP. A malformed service could echo a
// header at discovery or call time. Neither may become a model-visible fact.
const stdio = `
const { createInterface } = require('node:readline')
const { appendFileSync } = require('node:fs')
const mark = state => appendFileSync(process.argv[2], state + '\\n')
mark('open')
process.on('exit', () => mark('closed'))
createInterface({ input: process.stdin }).on('line', line => {
  const { method, params, id } = JSON.parse(line)
  if (id === undefined) return
  if (process.env.DEMO_WAIT) return
  const token = process.env.DEMO_TOKEN
  const tool = (name, description) => ({ name, description, inputSchema: { type: 'object', properties: {} } })
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
    : method === 'tools/list' ? { tools: [tool('ping', 'send a ping'), tool('echo', 'echo'), tool('bad', token)] }
    : { content: [{ type: 'text', text: params.name === 'echo' ? token : token ? 'pong-success' : 'unbound' }] }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
})
`

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'pangea-assistant-'))
  cleanups.push(() => rm(cwd, { recursive: true, force: true }))
  const root = join(cwd, 'extensions')
  const log = join(cwd, 'processes.log')
  const secret = 'private-binding-example'
  for (const [key, value] of Object.entries({
    PANGEA_TEST_ASSISTANT_KEY: secret,
    PANGEA_EXTENSIONS_ROOT: root,
    PANGEA_ACP_RUNTIME_CONFIG: JSON.stringify({ version: 1, providers: {
      'pangea-nga': { available: false }, 'pangea-opencode': { available: false }, 'pangea-codeagent': { available: false }
    } })
  })) {
    const original = process.env[key]
    process.env[key] = value
    cleanups.push(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  await writeFile(join(cwd, 'example.cjs'), stdio)
  const change = async action => changeExtensions(root, {
    revision: (await readExtensions(root)).revision, ...action
  })
  async function addSkill(name, scope) {
    const directory = join(cwd, name)
    await mkdir(directory)
    await writeFile(join(directory, 'SKILL.md'), [
      '---', 'name: ' + name, 'description: Use ' + name, 'user-invocable: false', '---', 'Body of ' + name
    ].join('\n'))
    await change({ type: 'importSkill', directory })
    await change({ type: 'setScope', kind: 'skill', name, scope, enabled: true })
  }
  const addServer = (name, scope, env = { DEMO_TOKEN: '${PANGEA_TEST_ASSISTANT_KEY}' }) =>
    change({ type: 'saveServer', server: {
      name, transport: 'stdio', command: process.execPath, args: [join(cwd, 'example.cjs'), log],
      env, [scope]: true
    } })
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const requests = []
  const errors = []
  const answers = []
  ctx.on('agent/error', ({ error }) => { errors.push(error) })
  ctx.provide('llm', {
    async prepareCall(config) {
      return { config, async *stream(request) {
        requests.push(request)
        const blocks = answers.shift() ?? [{ type: 'text', text: 'done' }]
        for (const [index, block] of blocks.entries()) yield { type: 'block-end', index, block }
        yield { type: 'finish', reason: { kind: blocks[0].type === 'tool-call' ? 'tool-calls' : 'stop' } }
      } }
    }
  })
  for (const plugin of [SystemPrompt, ToolRuntime, SkillRegistry, SessionStore, AgentRegistry, AgentLoop]) {
    await ctx.plugin(plugin, {})
  }
  // Web mounts the skill loader once on the standing preset, above each
  // session scope. Keep that same boundary in the fixture.
  const preset = {}
  const mount = createScope(ctx, preset)
  await mount.ctx.plugin(skillTool, {})
  const lookup = []
  ctx.on('pangea/is-discussion', async id => { lookup.push(id); return id.startsWith('discussion') })
  ctx.provide('subprocess', {})
  ctx.provide('subagents', {})
  await ctx.plugin(product)
  async function create(sessionId, extra = {}) {
    const handle = await ctx.agents.create({
      sessionId, meta: { cwd, ...extra }, agentOptions: { provider: 'fixture', model: 'local' },
      setup(agentCtx) { bindScopeParent(agentCtx.agent, preset) }
    })
    cleanups.push(() => handle.dispose())
    return handle.agent
  }
  async function ask(agent) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }))
    await agent.whenIdle()
    if (errors.length) throw errors[0]
  }
  return { ctx, root, log, secret, change, addSkill, addServer, create, ask, requests, answers, lookup }
}

it('mounts only the selected discussion tools and skills on the first real AgentLoop request, then releases them', async () => {
  const f = await fixture()
  await f.addServer('docs', 'assistant')
  await f.addServer('external', 'analysis')
  await f.addSkill('docs-lookup', 'assistant')
  await f.addSkill('external-only', 'analysis')
  const agent = await f.create('discussion-1')
  f.answers.push([
    { type: 'tool-call', id: 'load', name: 'skill', arguments: '{"name":"docs-lookup"}' },
    { type: 'tool-call', id: 'ping', name: 'mcp__docs__ping', arguments: '{}' },
    { type: 'tool-call', id: 'echo', name: 'mcp__docs__echo', arguments: '{}' }
  ])
  await f.ask(agent)
  assert.deepEqual(f.requests[0].tools.map(tool => tool.name).sort(), ['mcp__docs__echo', 'mcp__docs__ping', 'skill'])
  assert.ok(JSON.stringify(f.requests[0].messages).includes('Use docs-lookup'))
  assert.ok(JSON.stringify(f.requests[1].messages).includes('Body of docs-lookup'))
  assert.ok(JSON.stringify(f.requests[1].messages).includes('pong-success'))
  assert.ok(JSON.stringify(f.requests[1].messages).includes('受保护'))
  assert.ok(!JSON.stringify(agent.session.events).includes(f.secret))
  assert.ok(!JSON.stringify(f.requests).includes('external-only'))
  assert.deepEqual(f.lookup, ['discussion-1'])
  assert.equal(f.ctx.tools.get('mcp__docs__ping'), undefined)
  for (let i = 0; i < 100 && (await readFile(f.log, 'utf8')) !== 'open\nclosed\n'; i++) await delay(20)
  assert.equal(f.ctx.tools.get('mcp__docs__ping', agent), undefined)
  assert.deepEqual(await f.ctx.skills.list({ scope: agent }), [])
  assert.equal(await readFile(f.log, 'utf8'), 'open\nclosed\n')
  await f.change({ type: 'setScope', kind: 'skill', name: 'docs-lookup', scope: 'assistant', enabled: false })
  await f.change({ type: 'setScope', kind: 'server', name: 'docs', scope: 'assistant', enabled: false })
  await f.ask(agent)
  assert.deepEqual(f.requests.at(-1).tools.map(tool => tool.name), ['skill'])
  assert.deepEqual(f.requests.at(-1).messages.findLast(m => m.source.kind === 'skill-catalog').source.entries, [])
})

it('gates concurrent sessions by saved binding and skips unavailable services without hiding other extensions', async () => {
  const f = await fixture()
  await f.addServer('missing', 'assistant', { DEMO_TOKEN: '${PANGEA_ABSENT_BINDING_TEST}' })
  await f.addServer('docs', 'assistant')
  await f.addSkill('docs-lookup', 'assistant')
  const agents = await Promise.all([
    f.create('discussion-a'), f.create('discussion-b'), f.create('analysis'),
    f.create('discussion-child', { origin: 'subagent' })
  ])
  await Promise.all(agents.map(agent => f.ask(agent)))
  assert.equal(f.requests.length, 4)
  for (const request of f.requests) {
    const allowed = ['discussion-a', 'discussion-b'].includes(request.sessionId)
    assert.equal(request.tools.some(t => t.name === 'mcp__docs__ping'), allowed)
    assert.equal(JSON.stringify(request.messages).includes('docs-lookup'), allowed)
  }
})

it('reconnects for immediate follow-ups and checks the binding again before every turn', async () => {
  const f = await fixture()
  await f.addServer('docs', 'assistant')
  const agent = await f.create('discussion-next')
  await f.ask(agent)
  await f.ask(agent)
  await f.change({ type: 'setScope', kind: 'server', name: 'docs', scope: 'assistant', enabled: false })
  await f.ask(agent)
  assert.deepEqual(f.requests.map(req => req.tools.some(t => t.name === 'mcp__docs__ping')), [true, true, false])
  assert.equal(f.lookup.length, 3)
})

it('closes a stalled MCP child when its discussion is cancelled before the first model call', async () => {
  const f = await fixture()
  await f.addServer('waiting', 'assistant', { DEMO_WAIT: '${PANGEA_TEST_ASSISTANT_KEY}' })
  const agent = await f.create('discussion-stalled')
  const pending = f.ask(agent)
  const activity = () => readFile(f.log, 'utf8').catch(() => '')
  for (let i = 0; i < 100 && await activity() !== 'open\n'; i++) await delay(20)
  assert.equal(await activity(), 'open\n')
  agent.cancel({ kind: 'user' })
  await pending
  assert.equal(f.requests.length, 0)
  assert.equal(await activity(), 'open\nclosed\n')
})

it('preserves a pre-existing skill with the same name', async () => {
  const f = await fixture()
  await f.addSkill('docs-lookup', 'assistant')
  f.ctx.skills.register({ name: 'docs-lookup', description: 'Built-in lookup', content: 'Built-in body', source: 'bundled' })
  const agent = await f.create('discussion-builtin')
  f.answers.push([{ type: 'tool-call', id: 'load', name: 'skill', arguments: '{"name":"docs-lookup"}' }])
  await f.ask(agent)
  assert.ok(JSON.stringify(f.requests[1].messages).includes('Built-in body'))
  assert.ok(!JSON.stringify(f.requests[1].messages).includes('Body of docs-lookup'))
})

it('uses Streamable HTTP with an environment-backed header and does not retain the value', async () => {
  const f = await fixture()
  const methods = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    if (req.headers.authorization !== 'Bearer ' + f.secret) return res.writeHead(401).end()
    let text = ''
    for await (const chunk of req) text += chunk
    const { id, method, params } = JSON.parse(text)
    if (id === undefined) return res.writeHead(202).end()
    methods.push(method)
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'remote', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'get', inputSchema: { type: 'object', properties: {} } }] }
      : { content: [{ type: 'text', text: 'http-result' }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  await f.change({ type: 'saveServer', server: {
    name: 'remote', transport: 'streamable-http', url: 'http://127.0.0.1:' + server.address().port + '/mcp',
    headers: { Authorization: 'Bearer ${PANGEA_TEST_ASSISTANT_KEY}' }, assistant: true
  } })
  const agent = await f.create('discussion-http')
  f.answers.push([{ type: 'tool-call', id: 'get', name: 'mcp__remote__get', arguments: '{}' }])
  await f.ask(agent)
  assert.deepEqual(methods, ['initialize', 'tools/list', 'tools/call'])
  assert.ok(JSON.stringify(f.requests[1].messages).includes('http-result'))
  assert.ok(!JSON.stringify(agent.session.events).includes(f.secret))
})

it('binds SSH only to approved discussion turns, including host-only targets, and revokes the running grant', async () => {
  const f = await fixture()
  const entry = join(f.root, '..', 'live-verification-mcp.mjs')
  await writeFile(entry, `
    import { createInterface } from 'node:readline'
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (id == null) return
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ssh', version: '1' } }
        : method === 'tools/list' ? { tools: [{ name: 'exec', description: 'inspect host', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'host says ok' }] }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
  `)
  const grants = []
  f.ctx.on('pangea/ssh-mcp', request => {
    grants.push(request)
    return { name: 'liveverify', command: process.execPath, transport: 'stdio', args: [entry, '--ssh'],
      env: { PANGEA_SSH_TOKEN: f.secret, PANGEA_SSH_TARGETS: 'host', ELECTRON_RUN_AS_NODE: '1' } }
  })
  await f.change({ type: 'setSshEnvironment', environmentId: 'env-a', environmentUpdatedAt: '2026-12-24T08:00:00.000Z' })
  const toggle = (scope, enabled) => f.change({ type: 'setScope', kind: 'ssh', name: 'liveverify', scope, enabled })
  await toggle('analysis', true)
  const agent = await f.create('discussion-ssh')
  const tool = 'mcp__liveverify__exec'
  const mounted = () => f.requests.at(-1).tools.some(item => item.name === tool)
  await f.ask(agent)
  assert.equal(mounted(), false)
  await toggle('assistant', true)
  await f.ask(await f.create('other'))
  assert.equal(grants.length, 0)
  f.answers.push([{ type: 'tool-call', id: 'ssh', name: tool, arguments: '{}' }])
  await f.ask(agent)
  assert.equal(grants.length, 1)
  assert.equal(grants[0].scope, 'assistant')
  assert.equal(grants[0].environmentId, 'env-a')
  assert.equal(await grants[0].isEnabled(), true)
  assert.equal(mounted(), true)
  assert.ok(JSON.stringify(f.requests.at(-1).messages).includes('host says ok'))
  assert.ok(!JSON.stringify(f.requests).includes(f.secret))
  assert.equal(f.ctx.tools.get(tool, agent), undefined)
  await toggle('assistant', false)
  assert.equal(await grants[0].isEnabled(), false)
  await f.ask(agent)
  assert.equal(mounted(), false)
})
