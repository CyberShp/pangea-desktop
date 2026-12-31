import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analysisMcpServers, fingerprint, prepareAnalysisExtensions } from '../analysis-extensions.js'
import { installBuildProviders } from '../build-providers.js'
import { forwardingReason, POLICY, readCatalog, readExtensionBody } from '../native-extensions.js'
import { bindingPatch, bindingView, riskDefaults } from '../flow-bindings.js'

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

async function fixture(t, transport = {transport:'streamable-http', url:'https://example.invalid/mcp'}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'policy-')))
  for (const [key, value] of Object.entries({ DSH_HOME:root, PANGEA_LOCAL_SKILLS_ROOT:join(root,'personal'), PANGEA_DATA_ROOT:join(root,'data') })) {
    const prev = process.env[key]
    process.env[key] = value
    t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev })
  }
  t.after(() => rm(root, {recursive:true, force:true}))
  const name = 'sshelper'
  const raw = { serverName:name, ...transport }
  const id = fingerprint(['mcp','test-row',raw])
  const value = { requiredMcp:[] }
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

test('only Python interpreter -u can be forwarded through a connected analysis binding', async t => {
  const server = { transport:'stdio', command:'python', args:['-u', 'server.py'] }
  const { ctx, value, id } = await fixture(t, server)
  const {entries} = await readCatalog(ctx)
  assert.equal(entries.find(row => row.id === id).eligible, true)
  const scenario = 'risk-analysis'
  Object.assign(value, bindingPatch({flow:scenario, binding:{dts:id, codehub:id}}, entries, value))
  const selected = await prepareAnalysisExtensions(undefined, ctx, {scenario})
  assert.deepEqual(selected.roles, {dts:id, codehub:id})
  assert.deepEqual(selected.required, [])
  assert.deepEqual(analysisMcpServers(selected), [{name:'sshelper', command:'python', args:server.args, env:[]}])
  const reason = (command, args) => forwardingReason({ name:'demo', state:'on',
    raw:{ serverName:'demo', transport:'stdio', command, args } })
  assert.equal(reason('C:\\Program Files\\Python\\python.exe', ['-I', '-u', 'server.py']), '')
  assert.equal(reason('/usr/bin/python3.12', ['-u', '-m', 'test_server']), '')
  assert.equal(reason('py.exe', ['-3', '-u', 'server.py']), '')
  for (const args of [['server.py','-u','user'], ['-m','server','-u','user'], ['-c','pass','-u','user'],
    ['--','-u','user'], ['-u','server.py','--token','value'], ['-u=user'], ['-U']]) {
    assert.match(reason('python',args), /认证/)
  }
  assert.match(reason('tool-python',server.args), /认证/)
  assert.match(reason('curl', ['-u','user']), /认证/)
})

test('restored MCPs negotiate HTTP per worker and drop stale connections', async t => {
  const { ctx, id, value } = await fixture(t)
  const warnings = []
  const disconnected = { ...ctx, mcpManager: { list: () => [] } }
  const offline = await prepareAnalysisExtensions([id], disconnected, { onOmit: message => warnings.push(message) })
  assert.deepEqual(offline.selection, [])
  assert.match(warnings.pop(), /可选 MCP sshelper.*连接/)
  const optional = await prepareAnalysisExtensions([id], ctx, { onOmit: message => warnings.push(message) })
  assert.deepEqual(optional.required, [])
  assert.equal(analysisMcpServers(optional, {http:true})[0].type, 'http')
  for (const caps of [undefined, {}, {http:false}]) assert.deepEqual(analysisMcpServers(optional, caps), [])
  assert.equal(warnings.length, 3)
  assert.match(warnings[0], /可选 MCP sshelper.*HTTP MCP.*实测证据/)
  value.requiredMcp = [id]
  await assert.rejects(prepareAnalysisExtensions([id], disconnected, {required:[id]}), /必需.*未连接/)
  const required = await prepareAnalysisExtensions([id], ctx, {required:[id]})
  assert.deepEqual(required.required, [id])
  assert.throws(() => analysisMcpServers(required, {}), /分析必需的 MCP sshelper.*HTTP/)
  assert.equal(analysisMcpServers(required, {http:true}).length, 1)
  assert.deepEqual((await prepareAnalysisExtensions([], ctx)).selection, [])
  assert.deepEqual((await prepareAnalysisExtensions([id], ctx)).required, [])
  value.analysisGrants = [] // legacy settings must not override the live connector
  value.requiredMcp = []
  assert.equal(analysisMcpServers(required, {http:true}).length, 1)
  ctx.mcpManager.list = () => []
  assert.deepEqual(analysisMcpServers(optional, {http:true}), [])
  assert.throws(() => analysisMcpServers(required, {http:true}), /分析必需.*连接已变化/)
  await assert.rejects(prepareAnalysisExtensions(required.selection, ctx, { required:required.required }), /分析必需.*未连接/)
})

test('only the two risk roles survive older analysis settings, including missing services', async t => {
  const { ctx, id, value } = await fixture(t)
  const flow = 'risk-analysis'
  const legacy = { flow, skills:['old-skill'], mcp:[id,'stale','unrelated'], required:['unrelated'],
    dts:id, codehub:'stale', labels:[{key:id,label:'sshelper'}, {key:'stale',label:'old hub'},
      {key:'old-skill',label:'custom'}, {key:'unrelated',label:'unrelated'}] }
  value.flowBindings = [legacy]
  value.requiredMcp = ['unrelated']
  const { entries } = await readCatalog(ctx)
  const {bindings,labels} = bindingView(entries, value)
  assert.deepEqual(bindings, {[flow]:{dts:id,codehub:'stale'}})
  assert.deepEqual(labels, {[id]:'sshelper',stale:'old hub'})
  const notices = []
  const run = await prepareAnalysisExtensions(undefined,ctx,{scenario:flow,onOmit:m=>notices.push(m)})
  assert.deepEqual(run.selection, [id])
  assert.deepEqual(run.required, [])
  assert.deepEqual(run.roles, {dts:id})
  assert.match(run.prompt,/DTS 读单使用 MCP "sshelper"/)
  assert.match(run.prompt,/CodeHub.*不可用/)
  assert.deepEqual(notices.length,1)
  assert.match(notices[0], /old hub/)
  for (const binding of [{dts:id,codehub:'',skills:[]}, {mcp:[id]}, {required:[]}, {}, {dts:0,codehub:''}]) {
    assert.throws(()=>bindingPatch({flow,binding},entries,value),{status:400})
  }
  assert.throws(()=>bindingPatch({flow,binding:{dts:'stale',codehub:''}},entries,value),{status:409})
})

test('risk defaults require unique, eligible exact names and explicit choices never remap', async t => {
  const {ctx, id, value} = await fixture(t, {transport:'stdio',command:'node'})
  const entries = [
    {kind:'mcp',name:'DTS-mcp',eligible:true,key:'a'},
    {kind:'mcp',name:'codehub-mcp',eligible:true,key:'b'},
    {kind:'skill',name:'DTS-mcp',eligible:true,key:'c'},
    {kind:'mcp',name:'codehub-mcp-extra',eligible:true,key:'d'},
  ]
  assert.deepEqual(riskDefaults(entries), {dts:'a',codehub:'b'})
  entries.push({...entries[0],key:'other'})
  entries[1].eligible = false
  assert.deepEqual(riskDefaults(entries), {dts:'',codehub:''})
  const flow = 'risk-analysis'
  const original = (await readCatalog(ctx)).entries
  Object.assign(value, bindingPatch({flow,binding:{dts:id,codehub:''}},original,value))
  const raw = {serverName:'DTS-mcp', transport:'stdio',command:'node'}
  ctx.get('connectors').watchServers = async function* () {
    yield {available:true,servers:[{name:raw.serverName,raw,id:'new-row',state:'on'}]}
  }
  ctx.mcpManager.list = () => [{name:raw.serverName,status:{state:'connected',connectedAt:2}}]
  ctx.get('configEditor').configuration = () => [{inserted:true,entry:{
    options:{name:'@deepseek-ai/dsh-mcp-manager/server',id:'new-row',config:raw},fiber:{uid:'new'}}}]
  const run = () => prepareAnalysisExtensions(undefined,ctx,{scenario:flow})
  assert.deepEqual((await run()).selection, [])
  Object.assign(value,bindingPatch({flow,binding:{dts:'',codehub:''}},[],value))
  assert.deepEqual((await run()).selection, [])
  Object.assign(value,bindingPatch({flow,binding:null},[],value))
  const newId = fingerprint(['mcp','new-row',raw])
  assert.deepEqual((await run()).roles,{dts:newId})
})

test('new analysis runs ignore generic settings and never scan Skills, historical runs keep their IDs', async t => {
  const { root, value, ctx, id } = await fixture(t)
  const folder = join(root, 'personal', 'analysis-marker')
  await mkdir(folder, {recursive:true})
  await writeFile(join(folder, 'SKILL.md'), 'Skill page')
  const {entries} = await readCatalog(ctx)
  const skill = entries.find(row => row.kind === 'skill')
  const scenarios = ['module-analysis','branch-analysis','coverage-analysis','risk-analysis',undefined]
  let scans = 0, mcpScans = 0
  ctx.skills.list = async () => { scans++; return [] }
  const list = ctx.mcpManager.list
  ctx.mcpManager.list = () => {mcpScans++; return list()}
  for (const scenario of scenarios) {
    const legacy = { flow:scenario, skills:[skill.key], mcp:[id], required:[id], dts:'',codehub:'',
      labels:[{key:skill.key, label:skill.name},{key:id, label:'sshelper'}] }
    value.requiredMcp = [id,'missing']
    for (const bindings of [undefined, [legacy]]) {
      value.flowBindings = bindings
      const warnings = []
      mcpScans = 0
      const run = await prepareAnalysisExtensions(undefined, ctx, {scenario, onOmit:m=>warnings.push(m)})
      assert.equal(scans, 0, scenario)
      if (scenario !== 'risk-analysis') assert.equal(mcpScans,0)
      assert.deepEqual(warnings, [])
      assert.deepEqual(run.selection, [])
      assert.deepEqual(run.required, [])
      assert.equal(run.prompt, '')
      assert.deepEqual(analysisMcpServers(run, {http:true}), [])
      const view = bindingView(entries,value)
      assert.deepEqual(view.labels,{})
      if (scenario !== 'risk-analysis') {
        assert.deepEqual(view.bindings,{})
        for (const binding of [null, {skills:[],mcp:[id],required:[]}]) {
          assert.throws(()=>bindingPatch({flow:scenario,binding},entries,value), {status:400})
        }
      }
    }
  }
  for (const scenario of scenarios) {
    const restored = await prepareAnalysisExtensions([id,skill.id], ctx, {scenario,required:[id]})
    assert.deepEqual(restored.selection, [id,skill.id])
    assert.deepEqual(restored.required, [id])
    assert.match(restored.prompt, /analysis-marker/)
  }
})

test('updated directory packages are available immediately, restored runs retain their original fingerprints', async t => {
  const { root, value, ctx } = await fixture(t)
  value.analysisGrants = []
  value.verificationGrants = []
  const files = [join(root,'personal','coverage-query'),join(root,'data','skills','project')]
  for (const folder of files) {
    await mkdir(folder, {recursive:true})
    await writeFile(join(folder,'SKILL.md'), 'Skill page')
  }
  await mkdir(join(files[0], 'scripts'))
  await writeFile(join(files[0], 'scripts', 'coverage_query.py'), '# fixture')
  const catalog = async () => (await readCatalog(ctx)).entries.filter(row => row.kind === 'skill')
  const rows = await catalog()
  assert.deepEqual(rows.map(row => row.source), ['项目目录包','本地目录包'])
  assert.ok(rows.every(row => row.eligible && row.liveKey))
  const first = await prepareAnalysisExtensions(rows.map(row=>row.id), ctx)
  assert.match(first.prompt, /coverage-query/)
  await writeFile(rows[1].path, 'Edited page')
  const current = (await catalog())[1]
  assert.notEqual(current.liveKey, rows[1].liveKey)
  assert.ok((await prepareAnalysisExtensions([current.id], ctx)).selection.includes(current.id))
  assert.doesNotMatch((await prepareAnalysisExtensions(first.selection, ctx)).prompt, /coverage-query/)
})

test('build-only servers are identified consistently in the page and in worker selection', async t => {
  const { ctx, value, id } = await fixture(t)
  const buildGuard = { refreshForDispatch:async()=>{}, reserved:name=>name==='sshelper' }
  const {entries} = await readCatalog(ctx, {buildGuard})
  assert.equal(entries[0].eligible, false)
  assert.match(entries[0].reason, /绑定自动化构建/)
  assert.deepEqual((await prepareAnalysisExtensions([id], ctx, {}, buildGuard)).selection, [])
  value.requiredMcp = [id]
  await assert.rejects(prepareAnalysisExtensions([id], ctx, {required:[id]}, buildGuard), /绑定自动化构建/)
})

test('a transient build-store outage preserves known reservations without blocking unrelated MCPs', async t => {
  const { ctx, id } = await fixture(t)
  const handlers = new Map()
  const guard = installBuildProviders({
    agents:{list:()=>[]}, on:(name,fn)=>handlers.set(name,fn), effect:fn=>fn(),
    serial:async()=>{throw Error('store unavailable')},
  })
  const dispatch = name => handlers.get('tools/execute')({name}, ()=>'ok')
  const analysis = () => prepareAnalysisExtensions([id],ctx,{},guard)
  assert.ok((await dispatch('mcp__sshelper__lookup')).isError)
  assert.deepEqual((await analysis()).selection, [])
  const bind = provider => handlers.get('pangea/build-guard-changed')([{kind:'mcp',provider,tools:{start:'start'}}])
  bind('company')
  assert.ok((await dispatch('mcp__company__start')).isError)
  assert.equal(await dispatch('mcp__sshelper__lookup'), 'ok')
  assert.deepEqual((await analysis()).selection,[id])
  bind('sshelper')
  assert.ok((await dispatch('mcp__sshelper__start')).isError)
  assert.equal(await dispatch('mcp__sshelper__lookup'), 'ok')
  assert.deepEqual((await analysis()).selection, [])
  await assert.rejects(guard.refresh(), /store unavailable/)
  handlers.get('pangea/build-guard-changed')([])
  assert.deepEqual((await analysis()).selection,[id])
})

test('large historical catalogs shorten descriptions before omitting whole entries without blocking analysis', async t => {
  const { ctx, root, id } = await fixture(t)
  const install = async (start, stop) => {
    for (let i = start; i < stop; i++) {
      const folder = join(root, 'personal', 'demo-' + String(i).padStart(4, '0') + '-long-catalog-name')
      await mkdir(folder, {recursive:true})
      await writeFile(join(folder,'SKILL.md'), '---\ndescription: ' + '测试'.repeat(200) + '\n---\nBody')
    }
  }
  const notices = []
  const prepare = async () => {
    const {entries} = await readCatalog(ctx)
    return prepareAnalysisExtensions(entries.map(row=>row.id), ctx, {onOmit:m=>notices.push(m)})
  }
  await install(0, 50)
  const small = await prepare()
  assert.equal(small.selection.length, 51)
  assert.ok(Buffer.byteLength(small.prompt) <= 32768)
  assert.deepEqual(notices, [])
  await install(50, 420)
  const large = await prepare()
  assert.ok(Buffer.byteLength(large.prompt) <= 32768)
  assert.ok(large.selection.includes(id))
  assert.equal(JSON.parse(large.prompt.split('\n').at(-1)).length, large.selection.length - 1)
  assert.match(notices[0], /目录过长/)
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
  const binding = await prepareAnalysisExtensions([id],ctx,{onOmit:text=>notices.push(text)})
  value.requiredMcp = [id]
  const mandatory = await prepareAnalysisExtensions([id],ctx,{required:[id]})
  ctx.mcpManager.list = () => ({unexpected:'sensitive provider details'})
  ctx.skills.list = async () => [{ name:'sample', description:'available' }]
  const {unavailable,entries} = await readCatalog(ctx)
  assert.match(unavailable.mcp, /MCP.*重试/)
  assert.deepEqual(entries.map(row => row.name), ['sample'])
  assert.deepEqual(analysisMcpServers(binding,{http:true}), [])
  assert.match(notices[0],/MCP.*缺失/)
  assert.throws(() => analysisMcpServers(mandatory,{http:true}), /必需.*重试/)
  await assert.rejects(prepareAnalysisExtensions([id],ctx,{required:[id]}), /必需.*重试/)
  assert.deepEqual((await prepareAnalysisExtensions([],ctx)).selection, [])
  value.requiredMcp = []
  const optional = await prepareAnalysisExtensions([id],ctx,{onOmit:text=>notices.push(text)})
  assert.deepEqual(optional.selection, [])
  assert.doesNotMatch(JSON.stringify(notices), /sensitive/)
  ctx.mcpManager.list = healthy
  assert.deepEqual((await readCatalog(ctx)).unavailable,{})
  assert.deepEqual((await prepareAnalysisExtensions([id],ctx)).selection,[id])
})

test('构建目录与普通技能目录共享上传上限，其他操作仍限制为 512 KiB', async () => {
  const origin = 'http://localhost'
  const files = ['start', 'status'].map(name => ({path: 'company-build/scripts/' + name + '.py',
    data: Buffer.from('#' + 'x'.repeat(200 * 1024)).toString('base64')}))
  const send = (action, view = 'skills') => {
    const req = [Buffer.from(JSON.stringify({action,files}))]
    assert.ok(req[0].length > 512 * 1024)
    req.headers = {origin, 'content-type':'application/json'}
    return readExtensionBody(req,origin,view)
  }
  for (const action of ['install-package','install-build']) assert.deepEqual((await send(action)).files,files)
  await assert.rejects(send('update'), {status:413})
  await assert.rejects(send('install-build','mcp'), {status:413})
})
