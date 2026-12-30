// Real rc.5 Host, local HTTP, native sessions and Jobs, isolated Python Graph.
// Only the ACP peer is deterministic. No external model, device or credentials.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { boot } from '../boot.mjs'
import { browserCookie, readWorkspace } from '../probe.mjs'
import { installDir, isolatedEnvironment } from '../isolation.mjs'

const phase = process.argv[2] ?? 'restart'
const instance = process.argv[3] ?? 'biztest-' + Date.now()
assert.match(instance, /^biztest-[0-9]+$/)
assert.ok(['restart','resume','complete','native'].includes(phase))
const env = isolatedEnvironment(instance, true)
const cwd = env.PANGEA_WORKSPACE_ROOT
const directory = env.TMPDIR
const provider = 'pangea-opencode'
const model = 'fixture/graph'
const peer = join(installDir, 'node_modules', 'dsh-pangea-companion', 'tests', 'fixtures', 'recovery-acp-peer.mjs')
const config = {
  holdAsset: true, appRoot: installDir, directory, model, cwd, failure:phase === 'complete' ? 'peer-after-finish' : 'pause-after-save', auditPath: join(directory, 'audit.jsonl'),
  cleanupPath: join(directory, 'cleanup'), injectedPath: join(directory, 'injected'),
}
const configPath = join(directory, 'peer.json')
const receipt = join(directory,'checkpoint.json')
const readJson = async path => JSON.parse(await readFile(path,'utf8'))
const auditEvents = async () => (await readFile(config.auditPath,'utf8')).trim().split('\n').map(line=>JSON.parse(line))
if (phase !== 'resume') await writeFile(configPath, JSON.stringify(config), {flag:'wx'})
process.env.PANGEA_ACP_RUNTIME_CONFIG = JSON.stringify({
  version:1, providers:{
    'pangea-nga': {available:false}, 'pangea-codeagent': {available:false},
    [provider]: { available:true, command:process.execPath, args:[peer,configPath] },
  },
})
const evidence = {
  instance, phase, provider, model, controlledPeer:true,
  realModel:false, realDevices:false, graph:'PANGEA Python',
}
const host = await boot({acp:true,instance})
try {
  evidence.host = 'DSH '+host.evidence.dsh
  const {ctx} = host
  const {origin} = new URL(host.entry)
  const cookie = await browserCookie(host.entry)
  const steps = []
  async function request(route, body, query={}, expected=200) {
    const url = new URL('/api/pangea-' + route, origin)
    url.search = new URLSearchParams({cwd,...query})
    const response = await fetch(url,{
      method:body ? 'POST' : 'GET', signal:AbortSignal.timeout(120000),
      headers:{cookie, origin, 'sec-fetch-site':'same-origin', 'content-type':'application/json'},
      body:body ? JSON.stringify(body) : undefined, redirect:'manual',
    })
    const text = await response.text()
    const step = body?.action ?? query.view ?? route
    if (response.status !== expected) throw Error(step + ' ' + response.status + ' ' + text.slice(0,500))
    if (!steps.includes(step)) steps.push(step)
    return JSON.parse(text)
  }
  const work = (body,query,expected) => request('companion/workbench',body,query,expected)
  const home = () => work(null,{view:'home'})
  if (phase === 'native') {
    await exerciseNativeAgent(ctx)
  } else {
    await exerciseAcp()
  }
  async function exerciseAcp() {
    let task_id, chat_id
    if (phase !== 'resume') {
      const source = join(env.PANGEA_DATA_ROOT,'repositories','sample','src')
      await mkdir(source,{recursive:true})
      await writeFile(join(source,'tls.c'),'int tls_connect(int enabled) { return enabled ? 0 : -1; }\n')
      assert.equal((await home()).tasks.total,0)
      await request('asset-catalog/state')
      await request('asset-catalog/state',null,{execution_options:'1'})
      if (phase === 'complete') {
        const data_root = env.PANGEA_DATA_ROOT
        const injection = await request('companion/fault-injection',null,{view:'overview',data_root})
        assert.deepEqual(injection.tasks,[])
        const start = await request('companion/live-verification',{
          action:'start',cwd,data_root,mode:'direct_risk',environment_id:'nonexistent-fixture',
          targets:[{target_key:'offline',title:'offline',kind:'risk'}],
        },{},404)
        assert.match(start.error,/未找到目标环境/)
        assert.equal(ctx.pangeaAcp.status().active,0)
        evidence.liveVerification = {missingEnvironment:404, workerCount:ctx.pangeaAcp.status().active}
        const asset = (body,query) => request('asset-catalog/state',body,query)
        const imported = await asset({
          action:'import',file_name:'offline.md',asset_type:'design',batch:true,provider_id:provider,agent_model:model,
          file_data:Buffer.from('# 离线样本\n连接返回成功。').toString('base64'),
        })
        const asset_id = imported.imported_asset_id
        assert.ok(asset_id)
        let active, started
        for (let i=0; i<80; i++) {
          await delay(200)
          active = (await asset(null,{jobs_only:'1',asset_id})).jobs[asset_id]
          if (['failed','interrupted','needs_attention'].includes(active?.status)) throw Error(JSON.stringify(active).slice(0,900))
          started = (await auditEvents().catch(()=>[])).some(item=>item.event==='asset_started')
          if (started) break
        }
        assert.ok(started, JSON.stringify(active).slice(0,900))
        assert.equal(ctx.pangeaAcp.status().active,1)
        const stopped = await asset({action:'stop',asset_id})
        assert.equal(stopped.stopped,true)
        const saved = (await asset(null,{jobs_only:'1',asset_id})).jobs[asset_id]
        assert.equal(saved.status,'stopped')
        evidence.asset = {asset_id,started,status:saved.status,session_id:saved.session_id}
        assert.ok(saved.session_id)
        assert.equal(ctx.pangeaAcp.status().active,0)
      }
      const probe = await request('companion/acp-settings',{action:'models',provider_id:provider,cwd})
      assert.equal(probe.current_model,model)
      const input = {
        repository:'sample', target:'TLS recovery fixture', source_scope:['src'], analysis_profile:'behavior-test-v2',
        scenario:'module-analysis', mode:'speed', provider_id:provider, agent_model:model,agent_catalog_id:probe.catalog_id,
      }
      const {task} = await work({action:'task-create',input})
      task_id = task.task_id
      assert.equal(task.agent_model,model)
      const chat = await work({action:'task-conversation-create',task_id,title:'隔离会话'})
      chat_id = chat.session_id
      assert.ok(chat_id)
    } else {
      const saved = await readJson(receipt)
      ;({task_id,chat_id} = saved)
      const previous = await work(null,{run_id:saved.run_id,task_id})
      const persisted = previous.tasks.items.find(t=>t.task_id===task_id)
      assert.equal(persisted.run_id,saved.run_id)
      assert.equal(persisted.can_resume,true,persisted.resume_blocked_reason)
      assert.ok(persisted.conversations.some(item=>item.session_id===chat_id))
    }
    const rows = await readWorkspace(origin,cookie)
    assert.ok(rows.find(item=>item.path===cwd)?.sessionIds.includes(chat_id))
    const launch = await work({action:'task-start',task_id,resume:phase==='resume'})
    const {job_id,owner_session_id,run_id} = launch.task
    assert.ok(run_id && job_id && owner_session_id)
    const job = ctx.jobs.get(job_id,owner_session_id)
    assert.equal(job.owner,owner_session_id)
    assert.throws(()=>ctx.jobs.get(job_id,chat_id))
    Object.assign(evidence,{task_id,chat_id,job_id,owner_session_id,run_id,steps,otherSessionReadBlocked:true})
    const runDir = join(env.PANGEA_DATA_ROOT,'runs',run_id)
    const bindings = () => readJson(join(runDir,'acp-workers.json'))
    if (phase === 'restart') {
      let checkpoint
      for (let i=0; i<900; i++) {
        checkpoint = (await auditEvents()).find(item=>item.event==='checkpoint')
        if (checkpoint) break
        await delay(200)
      }
      assert.ok(checkpoint,'analysis revision was not saved')
      let stop = await work({action:'stop',task_id,run_id})
      for (let i=0; i<10 && !stop.stop_confirmed && stop.stopping; i++) {
        await delay(200)
        stop = await work({action:'stop',task_id,run_id})
      }
      assert.equal(stop.stop_confirmed,true,stop.error)
      const paused = await bindings()
      assert.equal(paused.owner.active,false)
      assert.equal(Object.keys(paused.workers).length,2)
      assert.ok(Object.values(paused.workers).some(item=>item.remoteSessionId===checkpoint.sessionId))
      await writeFile(receipt, JSON.stringify({task_id,chat_id,job_id,run_id,owner_session_id,checkpoint,workers:paused.workers}))
      Object.assign(evidence,{stopConfirmed:true,savedRevision:checkpoint.revision,remoteSessionId:checkpoint.sessionId})
    } else {
      const finished = await ctx.jobs.wait(job_id,180000,owner_session_id)
      assert.equal(finished.status,'completed',finished.detail)
      let detail
      for (let i=0; i<50; i++) {
        detail = (await home()).tasks.items.find(item=>item.task_id===task_id)
        if (detail?.status === 'completed') break
        await delay(200)
      }
      assert.equal(detail.status,'completed',detail.needs_user_reason)
      const reports = await work(null,{run_id,task_id})
      assert.equal(reports.run.lifecycle_status,'complete')
      assert.equal(reports.run.report_available,true)
      assert.equal(reports.run.reports.markdown,join(runDir,'report.md'))
      for (const file of ['report.md','report.html']) assert.match(await readFile(join(runDir,file),'utf8'),/固定恢复 fixture/)
      const graph = await readJson(join(runDir,'progress.json'))
      const bound = await bindings()
      assert.equal(bound.owner.active,false)
      const actions = Object.values(graph.actions)
      assert.equal(actions.length,2)
      assert.ok(actions.every(item=>item.status==='accepted' && bound.workers[item.task_id]))
      const audit = await auditEvents()
      for (const event of ['result_saved','work_finished']) {
        assert.deepEqual(audit.filter(e=>e.event===event).map(e=>e.taskType),['source_first_plan','source_first_analysis'])
      }
      if (phase==='resume') {
        const saved = await readJson(receipt)
        assert.equal(saved.run_id,run_id)
        assert.notEqual(saved.job_id,job_id)
        assert.deepEqual(audit.filter(e=>e.event==='load_session').map(e=>e.sessionId),[saved.checkpoint.sessionId])
        Object.assign(evidence,{priorJob:saved.job_id,loadedOriginalSession:saved.checkpoint.sessionId})
        for (const [id,worker] of Object.entries(saved.workers)) assert.equal(bound.workers[id].remoteSessionId,worker.remoteSessionId)
      } else {
        assert.equal(audit.filter(e=>e.event==='checkpoint').length,1)
        evidence.peerDisconnectedAfterFinish = true
        assert.equal(audit.filter(e=>e.event==='load_session').length,0)
      }
      if (phase === 'complete') {
        const data_root = env.PANGEA_DATA_ROOT
        const fi = (body,expected=200) => request('companion/fault-injection',body && {...body,cwd,data_root,run_id},{data_root,run_id},expected)
        const defaults = (await fi()).defaults
        assert.ok(defaults.repositories.some(r=>r.repo_id==='sample'))
        const blocked = await fi({action:'preview-baseline'},400)
        assert.match(blocked.error,/Git|普通目录/)
        const rejected = await fi({action:'generate',case_keys:['unbound-case']},400)
        assert.match(rejected.error,/用例不存在/)
        evidence.injection = {missingGitBaseline:400,unboundCase:400}
        const batch = await ctx.tools.execute({
          agent:ctx.agents.get(owner_session_id),signal:AbortSignal.timeout(20000),
          calls:[
            {type:'tool-call',id:'pangea-run',name:'pangea_status',arguments:JSON.stringify({run_id,data_root})},
            {type:'tool-call',id:'pangea-assets',name:'pangea_assets_list',arguments:JSON.stringify({data_root})},
          ],
        })
        assert.equal(batch.results.length,2)
        for (const {callId,result} of batch.results) {
          assert.ok(!result.isError,callId+': '+JSON.stringify(result).slice(0,600))
          if (callId==='pangea-run') assert.equal(result.value.current.run_id,run_id)
          if (callId==='pangea-assets') assert.equal(result.value.assets.length,1)
          steps.push(callId)
        }
      }
      const persisted = await readJson(join(env.DSH_HOME,'dsh-pangea-companion','tasks-v1.json'))
      assert.equal(persisted.tasks[task_id].status,'completed')
      assert.equal(persisted.tasks[task_id].run_id,run_id)
      assert.equal(persisted.tasks[task_id].job_id,job_id)
      assert.equal(ctx.pangeaAcp.status().active,0)
      Object.assign(evidence,{
        status:detail.status,quality:graph.quality_status,
        actions:actions.map(item=>({actionId:item.action_id,taskId:item.task_id,status:item.status})),
        revisions:audit.filter(item=>item.event==='result_saved').map(item=>({actionId:item.actionId,revision:item.revision})),
        reports:reports.run.reports,activeWorkers:ctx.pangeaAcp.status().active,
      })
    }
  }
} finally {
  if (phase !== 'restart') await writeFile(config.cleanupPath,'1')
  await host.stop()
}
const evidenceDir = join(env.PANGEA_RC4_INSTANCE_ROOT === join(installDir,'.instances') ? installDir : env.PANGEA_RC4_INSTANCE_ROOT, 'evidence')
await mkdir(evidenceDir,{recursive:true})
await writeFile(join(evidenceDir,'business-' + phase + '.json'),JSON.stringify(evidence,null,2)+'\n')
console.log(JSON.stringify({instance,phase,task_id:evidence.task_id,run_id:evidence.run_id,status:evidence.status ?? 'stopped'}))
if (phase==='restart') {
  execFileSync(process.execPath,[import.meta.filename,'resume',instance],{stdio:'inherit',cwd:installDir,timeout:360000})
}

// Verify the registered native tools and real subagent controller independently
// of the external ACP transport. This adapter has no network implementation.
async function exerciseNativeAgent(ctx) {
  const { LlmAdapter } = await import('@deepseek-ai/dsh-llm')
  const route = {provider:'pangea-in-memory-test',model:'offline'}
  const agentEvents = []
  const childEnds = new EventEmitter()
  const probes = []
  let activeAction, run, probeError
  class LocalModel extends LlmAdapter {
    async listModels(provider) { return [{provider,id:route.model,name:'Offline'}] }
    async *stream(options) {
      const tools = options.tools?.map(tool=>tool.name) ?? []
      const activation = agentEvents.at(-1)
      if (activation?.kind === 'start' && activeAction && !probes.some(p=>p.childId===activation.id)) {
        try {
          const child = ctx.agents.get(activation.id)
          assert.ok(child)
          assert.ok(tools.includes('pangea_task_open'))
          assert.ok(tools.every(name=>name.startsWith('pangea_') && !['pangea_run_create','pangea_action_dispatch','pangea_action_settle'].includes(name)),JSON.stringify(tools))
          // This lookup and guard must both fail before the no-argument
          // negative dispatch check. No CUA operation or code is supplied.
          assert.equal(ctx.tools.get('cua_run_code',child),undefined)
          assert.ok(ctx.tools.checkGuards({agent:child,name:'cua_run_code',arguments:{}}))
          const rejected = await ctx.tools.execute({agent:child,signal:AbortSignal.timeout(5000),
            calls:[{type:'tool-call',id:'blocked',name:'cua_run_code',arguments:'{}'}]})
          const denied = rejected.results[0].result
          assert.equal(denied.isError,true)
          assert.equal(denied.error.info.code,'UNKNOWN_TOOL')
          const args = {data_root:env.PANGEA_DATA_ROOT,run_id:run.run_id,action_id:activeAction.action_id,task_id:child.id}
          await tool('pangea_task_open',args,child)
          const saved = activeAction.stage === 'unit_planning'
            ? await tool('pangea_plan_write',{...args,expected_revision:0,unit:{
                title:'样本函数',purpose:'受控派发验证',owned_files:[{repo_id:'sample',path:'src/sample.c'}],
              }},child)
            : await tool('pangea_result_write',{...args,expected_revision:0,records:[
                {kind:'note',body:'固定受控样本函数返回 0。',evidence:['sample:src/sample.c:1']},
              ]},child)
          await tool('pangea_work_finish',{...args,revision:saved.revision},child)
          probes.push({childId:child.id,stage:activeAction.stage,modelTools:tools,cuaError:denied.error.info.code})
        } catch(error) {
          probeError = error
          throw error
        }
      }
      const text = '本地受控回复'
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  ctx.llm.registerAdapter([route.provider],new LocalModel())
  const source = join(env.PANGEA_DATA_ROOT,'repositories','sample','src')
  await mkdir(source,{recursive:true})
  await writeFile(join(source,'sample.c'),'int sample(void) { return 0; }\n')
  const {sessionId} = await ctx.sessionController.create({cwd})
  await ctx.sessionController.selectModel({sessionId,...route})
  const parent = ctx.agents.get(sessionId)
  await ctx.sessionController.prompt({sessionId,mode:'queue',requestId:randomUUID(),
    content:[{type:'text',text:'离线问答'}]},AbortSignal.timeout(12000))
  await parent.whenIdle()
  const history = await ctx.sessionController.page({address:{kind:'session',sessionId},maxMessages:12},AbortSignal.timeout(12000))
  const messages = history.records.flatMap(({event}) => {
    if (event.type === 'user/message' && event.data.source.kind === 'user') return [event.data.content]
    if (event.type === 'assistant/message') return [event.data.message.content]
    return []
  })
  assert.deepEqual(messages.map(parts=>parts.filter(part=>part.type==='text').map(part=>part.text).join('')),
    ['离线问答','本地受控回复'])
  ctx.on('subagent/start',info=>{agentEvents.push({kind:'start',...info})})
  ctx.on('subagent/end',info=>{
    agentEvents.push({kind:'end',...info})
    childEnds.emit(info.id)
  })
  const tool = async (name,args,agent=parent) => {
    const batch = await ctx.tools.execute({agent,signal:AbortSignal.timeout(90000),
      calls:[{type:'tool-call',id:'test-'+name,name,arguments:JSON.stringify(args)}]})
    const result = batch.results[0].result
    assert.ok(!result.isError,name + ' ' + (result.error?.message ?? '').slice(0,500))
    return result.value
  }
  run = await tool('pangea_run_create',{repository:'sample',target:'受控派发',source_scope:['src']})
  const graphPath = join(env.PANGEA_DATA_ROOT,'runs',run.run_id,'progress.json')
  let next = run
  for (const stage of ['unit_planning','unit_analysis']) {
    activeAction = next.actions?.[0] ?? next.agent_actions?.[0] ?? next.action
    assert.equal(activeAction?.stage,stage,JSON.stringify(Object.keys(next)))
    const dispatch = await tool('pangea_action_dispatch',{action_id:activeAction.action_id})
    const childId = dispatch.subagent_id
    assert.ok(childId && dispatch.bound)
    if (!agentEvents.some(item=>item.id===childId && item.kind==='end')) {
      await once(childEnds,childId,{signal:AbortSignal.timeout(120000)})
    }
    if (probeError) throw probeError
    const events = agentEvents.filter(item=>item.id===childId)
    assert.deepEqual(events.map(item=>item.kind),['start','end'])
    assert.equal(events[0].parentSessionId,sessionId)
    assert.equal(events[1].stopReason,'completed')
    assert.equal(events[0].runId,events[1].runId)
    // Do not wait for a progress file or an idle parent before calling
    // settle. The Host must serialize this call against the Graph write.
    next = await tool('pangea_action_settle',{data_root:env.PANGEA_DATA_ROOT,run_id:run.run_id,action_id:activeAction.action_id})
    const progress=await readJson(graphPath)
    const saved=Object.values(progress.actions).find(item=>item.action_id===activeAction.action_id)
    assert.equal(saved?.task_id,childId)
    assert.ok(saved.execution_finished_at_ms)
    assert.equal(saved.status,'accepted')
    await parent.whenIdle()
  }
  assert.equal(probes.length,2)
  const graph=await readJson(graphPath)
  assert.equal(graph.lifecycle_status,'complete')
  assert.equal(ctx.pangeaAcp.status().active,0)
  Object.assign(evidence,{...route,controlledPeer:false,historyRead:true,sessionId,probes,
    run_id:run.run_id,executionFinished:true,status:graph.lifecycle_status,quality:graph.quality_status})
}
