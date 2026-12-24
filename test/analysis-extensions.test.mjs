import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { apply, Config } from '@deepseek-ai/dsh-subagent-acp'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { analysisMcpServers, prepareAnalysisExtensions } from '../packages/dsh-pangea-product/analysis-extensions.js'
import { changeExtensions, readExtensions } from '../packages/dsh-pangea-product/extensions-store.js'

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'analysis-ext-'))
  const root = join(workspace, 'extensions')
  const old = process.env.PANGEA_EXTENSIONS_ROOT
  process.env.PANGEA_EXTENSIONS_ROOT = root
  const ctx = new Context()
  const subprocess = new LocalSubprocessRuntime(ctx)
  t.after(async () => {
    await ctx.fiber.dispose()
    if (old === undefined) delete process.env.PANGEA_EXTENSIONS_ROOT
    else process.env.PANGEA_EXTENSIONS_ROOT = old
    await rm(workspace, { recursive: true, force: true })
  })
  const change = async action => changeExtensions(root, { ...action, revision: (await readExtensions(root)).revision })
  const local = { name: 'local', transport: 'stdio', command: 'node', args: ['tools.js'], analysis: true }
  const remote = {
    name: 'remote', transport: 'streamable-http', url: 'https://example.invalid/mcp', analysis: true,
    headers: { 'X-Env': '${PANGEA_EXTENSIONS_ROOT}' }
  }
  await change({ type: 'saveServer', server: local })
  await change({ type: 'saveServer', server: { ...local, name: 'discussion', assistant: true, analysis: false } })
  const log = join(workspace, 'requests.jsonl')
  // Exercise ACP on the wire, without running the advertised MCP executables.
  const script = join(workspace, 'peer.mjs')
  await writeFile(script, `
    import { createInterface } from 'node:readline'
    import { appendFileSync } from 'node:fs'
    createInterface({ input: process.stdin }).on('line', line => {
      const {method, id, params} = JSON.parse(line)
      if (id == null) return
      appendFileSync(process.argv[2], line + '\\n')
      const mode = process.argv[3]
      const result = method === 'initialize'
        ? {protocolVersion:1,agentCapabilities:{loadSession:true,mcpCapabilities:{http:mode!=='legacy'}}}
        : method === 'session/new' ? {sessionId:'r1'} : method === 'session/prompt' ? {stopReason:'end_turn'} : {}
      const error = mode === 'reject' && method === 'session/new'
        ? {code:-32602,message:'Unsupported MCP server'} : undefined
      console.log(JSON.stringify({jsonrpc:'2.0',id,...(error ? {error} : {result})}))
    })
  `)
  async function start(mode, handle, resume) {
    let provider
    apply({
      logger: { warn() {} }, subprocess,
      subagents: { registerProvider(p) { provider = p } }
    }, Config({
      providerName: 'pangea-nga', command: process.execPath, args: [script, log, mode],
      disposeEofGraceMs: 200, disposeGraceMs: 200
    }))
    const worker = await provider.start({
      parent: { session: { header: { cwd: workspace } } }, pangeaCliWorker: true,
      scratchDirectory: join(workspace, 'tmp'), pangeaAnalysis: handle,
      signal: AbortSignal.timeout(5000), prompt: resume ? [] : [{ type: 'text', text: 'hello' }], resume
    })
    try {
      assert.equal((await worker.result).stopReason, 'completed')
      return { taskId: worker.id, remoteSessionId: worker.remoteSessionId }
    } finally { await worker.dispose() }
  }
  return { root, workspace, local, remote, change, start,
    messages: async () => (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse) }
}

test('only enabled analysis servers reach session/new and session/load, including HTTP on capable agents', async t => {
  const { change, start, messages, remote, root } = await fixture(t)
  await change({ type: 'saveServer', server: remote })
  const handle = await prepareAnalysisExtensions()
  assert.doesNotMatch(JSON.stringify(handle), /discussion|X-Env|tools\.js|example\.invalid/)
  const resume = await start('modern', handle)
  await start('modern', handle, resume)
  const rows = (await messages()).filter(row => ['session/new', 'session/load'].includes(row.method))
  assert.deepEqual(rows.map(row => row.method), ['session/new', 'session/load'])
  for (const row of rows) assert.deepEqual(row.params.mcpServers, [
    { name: 'local', command: 'node', args: ['tools.js'], env: [] },
    { name: 'remote', type: 'http', url: remote.url, headers: [{ name: 'X-Env', value: root }] }
  ])
})

test('cannot forge descriptors or silently drop managed servers on a legacy executor', async t => {
  const { change, start, messages, remote } = await fixture(t)
  const handle = await prepareAnalysisExtensions()
  assert.throws(() => analysisMcpServers(structuredClone(handle)), /无效/)
  await assert.rejects(start('reject', handle), /Unsupported MCP server/)
  await change({ type: 'saveServer', server: remote })
  await assert.rejects(start('legacy', await prepareAnalysisExtensions()), /未声明支持 HTTP MCP/)
  assert.equal((await messages()).filter(row => row.method === 'session/new').length, 1)
})

test('projects four independent skill scopes and never grants new or edited servers to resumed runs', async t => {
  const { change, workspace, local, remote } = await fixture(t)
  const directory = join(workspace, 'sample')
  await mkdir(directory)
  await writeFile(join(directory, 'SKILL.md'), '---\nname: quick-check\ndescription: Read notes\n---\nPrivate body')
  await change({ type: 'importSkill', directory })
  const toggle = (scope, enabled) => change({ type: 'setScope', kind: 'skill', name: 'quick-check', scope, enabled })
  for (const [analysis, assistant] of [[false, false], [false, true], [true, true], [true, false]]) {
    await toggle('assistant', assistant)
    await toggle('analysis', analysis)
    const handle = await prepareAnalysisExtensions()
    assert.equal(handle.prompt.includes('quick-check'), analysis)
    assert.equal(handle.prompt.includes('SKILL.md'), analysis)
    assert.doesNotMatch(handle.prompt, /Private body|discussion/)
  }
  const first = await prepareAnalysisExtensions()
  await change({ type: 'saveServer', server: remote })
  await change({ type: 'saveServer', server: { ...local, args: ['changed.js'] }, previousName: local.name })
  await toggle('analysis', false)
  assert.deepEqual(analysisMcpServers(first)[0].args, ['tools.js'])
  const restored = await prepareAnalysisExtensions(first.selection)
  assert.equal(restored.prompt, '')
  assert.deepEqual(analysisMcpServers(restored), [])
  assert.deepEqual(analysisMcpServers(await prepareAnalysisExtensions([])), [])
})

test('only an approved analysis binding can receive the SSH gateway, including on ACP restore', async t => {
  const { change, start, messages, workspace } = await fixture(t)
  const select = { type: 'setSshEnvironment', environmentId: 'lab-1', environmentUpdatedAt: '2026-12-24T09:00:00.000Z' }
  const toggle = (scope, enabled) => change({ type: 'setScope', name: 'liveverify', kind: 'ssh', scope, enabled })
  const token = 'fixture-gateway-token'
  const bindings = []
  const runtime = new Context()
  t.after(() => runtime.fiber.dispose())
  runtime.on('pangea/ssh-mcp', request => {
    bindings.push(request)
    return { name: 'liveverify', transport: 'stdio', command: process.execPath,
      args: [join(workspace, 'live-verification-mcp.mjs'), '--ssh'],
      env: { PANGEA_SSH_TOKEN: token, PANGEA_SSH_TARGETS: 'host' } }
  })
  const prepare = selection => prepareAnalysisExtensions(selection, runtime)
  const names = handle => analysisMcpServers(handle).map(item => item.name)
  await change(select)
  await toggle('assistant', true)
  const old = await prepare()
  assert.deepEqual(names(old), ['local'])
  await toggle('analysis', true)
  assert.deepEqual(names(await prepare(old.selection)), ['local'])
  assert.equal(bindings.length, 0)
  const current = await prepare()
  assert.deepEqual(names(current), ['local', 'liveverify'])
  assert.equal(bindings[0].scope, 'analysis')
  assert.equal(bindings[0].environmentId, 'lab-1')
  assert.equal(await bindings[0].isEnabled(), true)
  assert.match(current.prompt, /SSH MCP/)
  assert.doesNotMatch(JSON.stringify(current), /fixture-gateway-token|lab-1|\.mjs/)
  const resume = await start('modern', current)
  await toggle('assistant', false)
  await start('modern', await prepare(current.selection), resume)
  const rows = (await messages()).filter(row => ['session/new', 'session/load'].includes(row.method))
  assert.equal(rows.length, 2)
  for (const row of rows) {
    const servers = row.params.mcpServers
    assert.deepEqual(servers.map(server => server.name), ['local', 'liveverify'])
    assert.equal(servers[1].args[1], '--ssh')
    assert.deepEqual(servers[1].env[0], { name: 'PANGEA_SSH_TOKEN', value: token })
  }
  await toggle('analysis', false)
  assert.equal(await bindings[0].isEnabled(), false)
  assert.deepEqual(names(await prepare(current.selection)), ['local'])
  await change({ ...select, environmentUpdatedAt: '2026-12-25T09:00:00.000Z' })
  await toggle('analysis', true)
  assert.equal(await bindings[0].isEnabled(), false)
  assert.deepEqual(names(await prepare(current.selection)), ['local'])
  const unbound = await prepareAnalysisExtensions(undefined, { serial: async () => undefined })
  assert.deepEqual(names(unbound), ['local'])
  assert.match(unbound.prompt, /SSH 环境不可用/)
})
