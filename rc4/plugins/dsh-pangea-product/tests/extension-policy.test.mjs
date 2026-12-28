import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analysisMcpServers, fingerprint, prepareAnalysisExtensions } from '../analysis-extensions.js'
import { forwardingReason, POLICY, readCatalog } from '../native-extensions.js'

test('forwarding evaluates option boundaries and reserved names without echoing credential values', () => {
  const reason = (args, more = {}, name = 'sshelper') => forwardingReason({
    name, state:'on', raw:{ serverName:name, transport:'stdio', command:'node', args, ...more }
  })
  assert.equal(reason(['D:/tools/tokenizer.js']), '')
  assert.equal(reason(['secret-reader.js', '--tokenize', 'data']), '')
  for (const arg of ['--token', '--api-key', '--client-secret', '--accessToken', '--password', '--ssh-host', '--header', '-H', 'Authorization: Bearer']) {
    const why = reason([arg, 'sensitive-value'])
    assert.ok(why, arg)
    assert.doesNotMatch(why, /sensitive-value/)
  }
  assert.match(reason(['--api-key=sensitive-value']), /认证/)
  for (const config of [{ env:{ KEY:'a' } }, { oauth:{} }, { headers:{ foo:'bar' } }]) {
    assert.match(reason([], config), /认证/)
  }
  assert.match(reason([], {transport:'streamable-http', url:'https://example.invalid/mcp?key=private'}), /地址/)
  for (const name of ['SSH','liveverify','pangea-internal']) assert.match(reason([], {}, name), /冲突/)
})

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'policy-')))
  for (const [key, value] of Object.entries({ DSH_HOME:root, PANGEA_LOCAL_SKILLS_ROOT:join(root,'personal'), PANGEA_DATA_ROOT:join(root,'data') })) {
    const prev = process.env[key]
    process.env[key] = value
    t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev })
  }
  t.after(() => rm(root, {recursive:true, force:true}))
  const name = 'sshelper'
  const raw = { serverName:name, transport:'streamable-http', url:'https://example.invalid/mcp' }
  const id = fingerprint(['mcp','test-row',raw])
  const value = { analysisGrants:[id], requiredMcp:[], verificationGrants:[] }
  const services = {
    connectors:{ async *watchServers() { yield { available:true, servers:[{ name, raw, id:'test-row', state:'on' }] } } },
    configEditor:{ configuration:() => [{ inserted:true, entry:{ options:{ name:'@deepseek-ai/dsh-mcp-manager/server', id:'test-row', config:raw }, fiber:{ uid:'current' } } }] }
  }
  const ctx = {
    get: key => services[key],
    skills:{ list: async () => [] },
    settings:{ describe: () => [{ ns:POLICY, value }] },
    mcpManager:{ list: () => [{ name, status:{ state:'connected', connectedAt:1 } }] }
  }
  return { root, value, ctx, id }
}

test('HTTP capability is negotiated per worker and mandatory service selection stays frozen across revocation', async t => {
  const { ctx, id, value } = await fixture(t)
  const warnings = []
  const disconnected = { ...ctx, mcpManager: { list: () => [] } }
  const offline = await prepareAnalysisExtensions(undefined, disconnected, { onOmit: message => warnings.push(message) })
  assert.deepEqual(offline.selection, [])
  assert.match(warnings.pop(), /可选 MCP sshelper.*连接/)
  const optional = await prepareAnalysisExtensions(undefined, ctx, { onOmit: message => warnings.push(message) })
  assert.deepEqual(optional.required, [])
  assert.equal(analysisMcpServers(optional, {http:true})[0].type, 'http')
  for (const caps of [undefined, {}, {http:false}]) assert.deepEqual(analysisMcpServers(optional, caps), [])
  assert.equal(warnings.length, 3)
  assert.match(warnings[0], /可选 MCP sshelper.*HTTP MCP.*实测证据/)
  value.requiredMcp = [id]
  await assert.rejects(prepareAnalysisExtensions(undefined, disconnected), /必需.*未连接/)
  const required = await prepareAnalysisExtensions(undefined, ctx)
  assert.deepEqual(required.required, [id])
  assert.throws(() => analysisMcpServers(required, {}), /分析必需的 MCP sshelper.*HTTP/)
  assert.equal(analysisMcpServers(required, {http:true}).length, 1)
  assert.deepEqual((await prepareAnalysisExtensions([], ctx)).selection, [])
  assert.deepEqual((await prepareAnalysisExtensions([id], ctx)).required, [])
  value.analysisGrants = []
  value.requiredMcp = []
  assert.deepEqual(analysisMcpServers(optional, {http:true}), [])
  assert.throws(() => analysisMcpServers(required, {http:true}), /分析必需.*授权/)
  await assert.rejects(prepareAnalysisExtensions(required.selection, ctx, { required:required.required }), /分析必需.*未获授权/)
})

test('register local and project packages separately, invalidate both permissions on file edits', async t => {
  const { root, value, ctx } = await fixture(t)
  const files = [join(root,'personal','coverage-query'),join(root,'data','skills','project')]
  for (const folder of files) {
    await mkdir(folder, {recursive:true})
    await writeFile(join(folder,'SKILL.md'), 'Skill page')
  }
  const catalog = async () => (await readCatalog(ctx)).entries.filter(row => row.kind === 'skill')
  const rows = await catalog()
  assert.deepEqual(rows.map(row => row.source), ['项目目录包','本地目录包'])
  assert.ok(rows.every(row => row.eligible && !row.authorized && !row.verification))
  value.analysisGrants = [rows[1].id]
  value.verificationGrants = [rows[1].liveKey]
  assert.ok((await catalog())[1].verification)
  assert.match((await prepareAnalysisExtensions(undefined, ctx)).prompt, /coverage-query/)
  await writeFile(rows[1].path, 'Edited page')
  assert.ok((await catalog()).every(row => !row.authorized && !row.verification))
})

test('a failed, malformed, or hung Skills read affects only that catalog and can be retried', async t => {
  const { ctx } = await fixture(t)
  const ready = ctx.skills.list
  let timeoutSignal
  for (const list of [
    async () => { throw Error('sensitive diagnostic') },
    async () => [null],
    ({signal}) => { timeoutSignal = signal; return new Promise(() => {}) },
  ]) {
    ctx.skills.list = list
    const {unavailable,entries} = await readCatalog(ctx, {timeoutMs:40})
    assert.match(unavailable.skill, /技能列表.*重试/)
    assert.doesNotMatch(JSON.stringify(unavailable), /sensitive/)
    assert.equal(unavailable.mcp, undefined)
    assert.deepEqual(entries.map(row => row.kind), ['mcp'])
  }
  assert.equal(timeoutSignal.aborted, true)
  let calls = 0
  ctx.skills.list = async () => { calls++; return [] }
  await readCatalog(ctx,{view:'mcp'})
  assert.equal(calls,0)
  ctx.skills.list = ready
  assert.deepEqual((await readCatalog(ctx,{view:'skills'})).unavailable, {})
})

test('malformed MCP data disables optional forwarding but preserves mandatory checks and independent skills', async t => {
  const { ctx, id, value } = await fixture(t)
  const healthy = ctx.mcpManager.list
  const notices = []
  const binding = await prepareAnalysisExtensions(undefined,ctx,{onOmit:text=>notices.push(text)})
  value.requiredMcp = [id]
  const mandatory = await prepareAnalysisExtensions(undefined,ctx)
  ctx.mcpManager.list = () => ({unexpected:'sensitive provider details'})
  ctx.skills.list = async () => [{ name:'sample', description:'available' }]
  const {unavailable,entries} = await readCatalog(ctx)
  assert.match(unavailable.mcp, /MCP.*重试/)
  assert.deepEqual(entries.map(row => row.name), ['sample'])
  assert.deepEqual(analysisMcpServers(binding,{http:true}), [])
  assert.match(notices[0],/MCP.*缺失/)
  assert.throws(() => analysisMcpServers(mandatory,{http:true}), /必需.*重试/)
  await assert.rejects(prepareAnalysisExtensions(undefined,ctx), /必需.*重试/)
  assert.deepEqual((await prepareAnalysisExtensions([],ctx)).selection, [])
  value.requiredMcp = []
  const optional = await prepareAnalysisExtensions(undefined,ctx,{onOmit:text=>notices.push(text)})
  assert.deepEqual(optional.selection, [])
  assert.doesNotMatch(JSON.stringify(notices), /sensitive/)
  ctx.mcpManager.list = healthy
  assert.deepEqual((await readCatalog(ctx)).unavailable,{})
  assert.deepEqual((await prepareAnalysisExtensions(undefined,ctx)).selection,[id])
})
