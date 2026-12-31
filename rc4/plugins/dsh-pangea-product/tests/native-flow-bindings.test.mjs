// Run against an isolated packaged DSH profile, the real Python CLI and local fixtures.
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { boot } from '../../../native/boot.mjs'
import { browserCookie } from '../../../native/probe.mjs'
import { POLICY, ROUTE } from '../native-extensions.js'

const companion = import.meta.resolve('dsh-pangea-companion')
const { queryCoverageAsset, workbenchSnapshot } = await import(new URL('./workbench-api.js', companion))
const { buildLiveSkillContext } = await import(new URL('./live-skill-context.js', companion))
const host = await boot({instance:'flows-'+randomUUID(),acp:true})
try {
  const {ctx} = host
  const {origin} = new URL(host.entry)
  const cookie = await browserCookie(host.entry)
  const {PANGEA_DATA_ROOT:dataRoot, PANGEA_WORKSPACE_ROOT:cwd, PANGEA_LOCAL_SKILLS_ROOT:local} = process.env
  let revision
  async function request(input, expected = 200, view = 'bindings') {
    const response = await fetch(origin + ROUTE + '?view=' + view, {
      method:input ? 'POST' : 'GET', headers:{origin, cookie, 'content-type':'application/json'},
      body:input && JSON.stringify({revision, ...input}), signal:AbortSignal.timeout(10000),
    })
    const text = await response.text()
    assert.equal(response.status, expected, text.slice(0,200))
    if (view === 'bindings') {
      assert.doesNotMatch(text,/marker-mcp.mjs|SKILL.md|scripts[/\\]main.py|PANGEA_SSH_TOKEN/)
      assert.ok(!text.includes(JSON.stringify(local).slice(1,-1)))
    }
    const result = JSON.parse(text)
    if (response.ok) revision = result.revision
    return result
  }
  const bind = (flow, binding, expected) => request({action:'bind-flow', flow, binding}, expected)
  const platform = 'coverage-query'
  const ready = async () => (await workbenchSnapshot({cwd, dataRoot})).capabilities.coverage_query_skill
  const query = () => queryCoverageAsset({cwd, dataRoot, query:{product:'fixture', c_version:'1', scope:'net', skill_root:local}})
  const project = join(dataRoot,'skills')
  for (const [base, folder, label] of [[local, platform, 'legacy'], [local,'团队包 A','local'], [project,'团队包 A','project']]) {
    await mkdir(join(base, folder, 'scripts'), {recursive:true})
    await writeFile(join(base, folder, 'SKILL.md'), '---\nname: coverage-query\ndescription: Query\n---\nRead data')
    await writeFile(join(base, folder, 'scripts/coverage_query.py'), [
      'import json, sys',
      'assert sys.argv[1] == "combined"',
      'print(json.dumps({"status":"no_data","message":"' + label + '", "scope":{"requested":"net","recursive":True}}))',
    ].join('\n'))
  }
  assert.equal((await ready()).name, platform)
  assert.equal((await query()).message, 'legacy')
  const first = await request()
  const rows = first.entries.filter(row => row.name === '团队包 A')
  assert.equal(rows.length, 2)
  assert.ok(rows.every(row => row.coverage && !row.live && !row.eligible))
  const personal = rows.find(row => row.source === '本地目录包')
  const other = rows.find(row => row !== personal)
  assert.notEqual(personal.key, other.key)
  await bind(platform, {skill:local},409)
  await bind(platform,{skill:personal.key})
  await request({revision:first.revision,action:'bind-flow',flow:platform,binding:null},409)
  assert.equal((await ready()).name, personal.name)
  assert.equal((await query()).message, 'local')
  const current = await bind(platform,{skill:other.key})
  assert.equal(current.bindings[platform].skill,other.key)
  assert.equal((await query()).message,'project')
  await request({action:'disable',id:other.id},200,'skills')
  assert.equal((await ready()).available,false)
  await assert.rejects(query(),/已停用/)
  const disabled = (await request()).entries.find(row => row.key === other.key)
  await request({action:'enable',id:disabled.id},200,'skills')
  assert.equal((await query()).message,'project')
  await request({action:'delete',id:other.id},200,'skills')
  await assert.rejects(query(),/已停用/)
  assert.ok((await request()).labels[other.key].includes('项目'))
  await bind(platform,{skill:''})
  assert.equal((await ready()).available,false)
  await bind(platform,null)
  assert.equal((await query()).message,'legacy')
  console.log('Default, same-name query providers, cached switching, stale updates, disable, delete, reset passed')

  const peer = 'flowsmarker'
  const originRows = async () => {
    for await (const item of ctx.connectors.watchServers(AbortSignal.timeout(5000))) return item
  }
  const names = [peer, 'DTS-mcp', 'codehub-mcp']
  for (const name of names) {
    await ctx.connectors.saveServer({ name, transport:'stdio', command:process.execPath,
      args:[join(import.meta.dirname,'marker-mcp.mjs')], env:[], cwd:'', headers:[], url:'',
      auth:'none', token:'', clientId:'', scope:'' }, (await originRows()).revision)
  }
  const readyServers = () => names.every(name => ctx.mcpManager.list().some(row =>
    row.name === name && row.status.state === 'connected'))
  for (let i = 0; i < 80 && !readyServers(); i++) await sleep(100)
  assert.ok(readyServers(), 'All local MCP fixtures must be connected')
  const tool = 'mcp__' + peer + '__marker'
  const skill = 'discussion-marker'
  await request({action:'install',text:'---\nname: '+skill+'\ndescription: test\n---\nRead marker'},200,'skills')
  const {entries, bindings, riskDefaults} = await request()
  const service = entries.find(row => row.name === peer)
  const knowledge = entries.find(row => row.name === skill)
  assert.ok(service.assistant && service.eligible && knowledge.assistant && knowledge.live)
  const policy = ctx.pangeaAcpPolicy
  const analysis = scenario => policy.prepareAnalysisExtensions(undefined,{scenario, dataRoot})
  const scenarios = ['module-analysis','branch-analysis','coverage-analysis']
  const risk = 'risk-analysis'
  const defaults = {dts:entries.find(row=>row.name==='DTS-mcp').key,
    codehub:entries.find(row=>row.name==='codehub-mcp').key}
  const mapped = {dts:service.key, codehub:service.key}
  const off = {dts:'', codehub:''}
  assert.deepEqual(riskDefaults,defaults)
  for (const scenario of [...scenarios,risk]) {
    assert.equal(bindings[scenario],undefined)
    await bind(scenario,{mcp:[service.key],required:[service.key],skills:[]},400)
    await bind(scenario,{skills:[knowledge.key],mcp:[],required:[]},400)
  }
  const initial = await analysis(risk)
  assert.deepEqual(initial.roles, defaults)
  assert.deepEqual(new Set(initial.selection), new Set(Object.values(defaults)))
  assert.deepEqual(initial.required,[])
  assert.doesNotMatch(initial.prompt,/discussion-marker|flowsmarker/)
  // An upgraded profile can still contain generic selections, missing Skills
  // and required services. Only a historical run may use its frozen grants.
  const profile = () => ctx.settings.describe().find(row => row.ns === POLICY)
  const prior = [...scenarios,risk].map(flow => ({
    flow, skill:'', skills:[knowledge.key,'removed-skill'], mcp:[service.key,'removed-mcp'],
    required:['removed-mcp'], ...(flow===risk ? mapped : off),
    labels:[{key:'removed-skill',label:'old skill'},{key:'removed-mcp',label:'old service'},
      {key:service.key,label:peer},{key:knowledge.key,label:skill}],
  }))
  await ctx.settings.update(POLICY,{flowBindings:prior,requiredMcp:[service.id]},profile().revision)
  const previous = await request()
  for (const scenario of [...scenarios,undefined]) {
    if (scenario) assert.equal(previous.bindings[scenario],undefined)
    const fresh = await analysis(scenario)
    assert.deepEqual(fresh.selection,[])
    assert.deepEqual(fresh.required,[])
    assert.deepEqual(policy.analysisMcpServers(fresh),[])
    assert.doesNotMatch(fresh.prompt,/discussion-marker|flowsmarker|removed-skill|removed-mcp/)
  }
  assert.deepEqual(previous.bindings[risk],mapped)
  assert.equal(previous.labels['removed-skill'],undefined)
  assert.equal(previous.labels['removed-mcp'],undefined)
  assert.deepEqual((await analysis(risk)).selection,[service.id])
  await bind(risk,{...mapped,skills:[]},400)
  await bind(risk,{dts:knowledge.key,codehub:''},409)
  assert.deepEqual((await bind(risk,off)).bindings[risk],off)
  assert.deepEqual((await analysis(risk)).selection,[])
  const custom = await bind(risk,mapped)
  assert.deepEqual(custom.bindings[risk],mapped)
  assert.deepEqual(custom.riskDefaults,defaults)
  const scoped = await analysis(risk)
  assert.deepEqual(scoped.selection,[service.id])
  assert.deepEqual(scoped.required,[])
  assert.deepEqual(scoped.roles,mapped)
  assert.deepEqual(policy.analysisMcpServers(scoped).map(row=>row.name),[peer])
  assert.doesNotMatch(scoped.prompt,/discussion-marker/)
  const reset = await bind(risk,null)
  assert.equal(reset.bindings[risk],undefined)
  assert.deepEqual((await analysis(risk)).roles,defaults)
  for (const scenario of [...scenarios,risk]) {
    const roles = scenario===risk ? mapped : {}
    const restored = await policy.prepareAnalysisExtensions([service.id,knowledge.id],
      {scenario,roles,required:[service.id],dataRoot})
    assert.deepEqual(restored.selection,[service.id,knowledge.id])
    assert.deepEqual(restored.required,[service.id])
    assert.deepEqual(restored.roles,roles)
    assert.match(restored.prompt,/discussion-marker/)
    assert.equal(policy.analysisMcpServers(restored)[0].name,peer)
  }
  console.log('Analysis isolation, risk defaults, shared and disabled roles, reset and frozen grants passed')
  const live = async () => (await buildLiveSkillContext({dataRoot, targets:[{target_key:'case',domain:skill}]})).targets[0].skills
  await bind('live-verification',{skills:[]})
  assert.deepEqual(await live(),[])
  await bind('live-verification',{skills:[knowledge.key]})
  assert.deepEqual(await live(),[skill])
  console.log('Verification candidate selection passed')

  const agent = ctx.agents.list()[0]
  agent.model.select({provider:'local-unavailable',model:'no-real-requests'})
  let discussion = true
  const captures = []
  ctx.on('pangea/is-discussion',id=>id===agent.id && discussion,{prepend:true})
  ctx.on('system-prompt/assemble',(_assembly,context,next)=>{
    if (context.agent !== agent) return next()
    captures.push([tool,'skill'].map(name=>{
      const def = ctx.tools.get(name,agent)
      return Boolean(def && context.toolStep.declares(def))
    }))
    throw new Error('Fixture stops before sending model requests')
  },{prepend:true})
  const turn = async () => {
    await ctx.sessionController.prompt({sessionId:agent.id,mode:'queue',requestId:randomUUID(),
      content:[{type:'text',text:'fixture'}]},AbortSignal.timeout(12000))
    await agent.whenIdle()
  }
  await bind('assistant',{skills:[],mcp:[]})
  await turn()
  discussion = false
  await turn()
  discussion = true
  await bind('assistant',{skills:[knowledge.key],mcp:[service.key]})
  await turn()
  assert.deepEqual(captures,[[false,false],[true,true],[true,true]])
  console.log('Discussion skill and MCP visibility scoped to the intended session and turn')
} finally { await host.stop() }
