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
  await ctx.connectors.saveServer({ name:peer, transport:'stdio', command:process.execPath,
    args:[join(import.meta.dirname,'marker-mcp.mjs')], env:[], cwd:'', headers:[], url:'',
    auth:'none', token:'', clientId:'', scope:'' }, (await originRows()).revision)
  const tool = 'mcp__' + peer + '__marker'
  for (let i = 0; i < 70 && !ctx.tools.get(tool); i++) await sleep(100)
  const skill = 'discussion-marker'
  await request({action:'install',text:'---\nname: '+skill+'\ndescription: test\n---\nRead marker'},200,'skills')
  const {entries} = await request()
  const service = entries.find(row => row.name === peer)
  const knowledge = entries.find(row => row.name === skill)
  assert.ok(service.assistant && service.eligible && knowledge.assistant && knowledge.live)
  const policy = ctx.pangeaAcpPolicy
  const analysis = scenario => policy.prepareAnalysisExtensions(undefined,{scenario, dataRoot})
  const empty = {skills:[],mcp:[],required:[]}
  const risk = 'risk-analysis'
  await bind(risk,{...empty, dts:service.key},400)
  await bind(risk,{...empty, required:[service.key]},400)
  await bind(risk,{...empty, skills:[service.key]},409)
  await bind(risk,{skills:[knowledge.key],mcp:[service.key],required:[service.key],dts:service.key,codehub:service.key})
  const frozen = await analysis(risk)
  assert.deepEqual(frozen.selection,[service.id,knowledge.id])
  assert.match(frozen.prompt,/DTS 读单使用 MCP "flowsmarker"/)
  assert.deepEqual(frozen.required,[service.id])
  for (const scenario of ['module-analysis','branch-analysis','coverage-analysis']) {
    assert.deepEqual((await analysis(scenario)).selection,[service.id])
    await bind(scenario,{...empty,skills:[knowledge.key]},400)
    await bind(scenario,{mcp:[service.key],required:[service.key]})
    assert.deepEqual((await analysis(scenario)).required,[service.id])
    await bind(scenario,empty)
    assert.deepEqual((await analysis(scenario)).selection,[])
  }
  // Emulate a profile saved before the three workflows stopped accepting Skills.
  const moduleFlow = 'module-analysis'
  const profile = () => ctx.settings.describe().find(row => row.ns === POLICY)
  const priorKeys = [knowledge.key, 'removed-skill']
  const priorLabels = priorKeys.map(key => ({key,label:'legacy'}))
  const flowBindings = profile().value.flowBindings.map(row => row.flow === moduleFlow
    ? {...row,skills:priorKeys,labels:priorLabels} : row)
  await ctx.settings.update(POLICY,{flowBindings},profile().revision)
  const previous = await request()
  assert.deepEqual(previous.bindings[moduleFlow],empty)
  assert.equal(previous.labels['removed-skill'],undefined)
  const stored = () => profile().value.flowBindings.find(row => row.flow === moduleFlow)
  await bind(moduleFlow,{...empty,mcp:[service.key],required:[service.key]})
  assert.deepEqual(stored().skills,priorKeys)
  assert.deepEqual((await analysis(moduleFlow)).selection,[service.id])
  const reset = await bind(moduleFlow,null)
  assert.equal(reset.bindings[moduleFlow],undefined)
  assert.deepEqual(stored().labels,priorLabels)
  assert.deepEqual((await analysis(moduleFlow)).required,[])
  assert.deepEqual((await analysis(moduleFlow)).selection,[service.id])
  await bind(moduleFlow,empty)
  assert.deepEqual((await analysis(moduleFlow)).selection,[])
  assert.deepEqual(stored().skills,priorKeys)
  console.log('MCP-only bindings reject new Skills and preserve dormant choices through edit and reset')
  await bind(risk,empty)
  const restored = await policy.prepareAnalysisExtensions(frozen.selection,{scenario:risk,roles:frozen.roles,required:frozen.required})
  assert.equal(policy.analysisMcpServers(restored)[0].name,peer)
  assert.deepEqual(restored.roles,frozen.roles)
  assert.deepEqual((await analysis(risk)).selection,[])
  const live = async () => (await buildLiveSkillContext({dataRoot, targets:[{target_key:'case',domain:skill}]})).targets[0].skills
  await bind('live-verification',{skills:[]})
  assert.deepEqual(await live(),[])
  await bind('live-verification',{skills:[knowledge.key]})
  assert.deepEqual(await live(),[skill])
  console.log('Analysis settings, required service and role snapshots, verification candidate selection passed')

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
