import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { discussionTarget, resumeCrashedTasks } from '../auto-resume.mjs'

const oldPid = 890001
const entry = 'http://127.0.0.1:4321/?token=test-only'
const gone = () => { throw Object.assign(new Error('absent'), { code: 'ESRCH' }) }
const denied = () => { throw Object.assign(new Error('unknown'), { code: 'EPERM' }) }

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'isolated-crash-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'work'), data_root = join(workspace, 'pangea-data')
  const env = { DSH_HOME: join(root, 'dsh'), PANGEA_WORKSPACE_ROOT: workspace, PANGEA_DATA_ROOT: data_root }
  const dir = join(data_root, 'runs', 'analysis-1')
  const store = join(env.DSH_HOME, 'dsh-pangea-companion', 'tasks-v1.json')
  await mkdir(join(env.DSH_HOME, 'dsh-pangea-companion'), { recursive: true })
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, '.progress.lock'), '')
  const attempt = {
    attempt_id: 'attempt-1', job_id: 'subagent-1', owner_session_id: 'session-1', provider: 'pangea-opencode',
    runtime_instance_id: 'runtime-1', host_process_id: oldPid, job_started_at: 100,
    execution_status: 'running', ended_at: null,
  }
  const task = {
    ...attempt, task_id: 'task-1', run_id: 'analysis-1', workspace, data_root, workflow_version: 'source-first-v1',
    status: 'running', agent_model: 'deepseek/example', attempts: [attempt],
    stop_confirmed_at: null, stop_operation: null, deleted_at: null,
  }
  const tasks = { [task.task_id]: task }
  const owner = { pid: oldPid, instance_id: 'coordinator-1', attempt_id: attempt.attempt_id, active: true, pending_starts: [] }
  const workers = {}, actions = {}
  for (const n of [0, 1, 2]) {
    const key = 'worker-' + n
    const action_id = 'analysis-1:analysis:unit-' + n
    const execution_id = 'attempt-1:' + action_id + ':exec'
    actions[action_id] = { action_id, execution_id, task_id: key, status: n ? 'dispatched' : 'accepted' }
    workers[key] = {
      remoteSessionId: 'remote-' + n, process_id: oldPid + n + 1, providerId: task.provider,
      agentModel: task.agent_model, execution_id, last_prompt_action_id: action_id,
      inflight: !!n, quiescent: !n, blocked: false, scratchDirectory: join(dir, 'worker-scratch', key),
    }
  }
  const graph = {
    run_id: task.run_id, workflow_version: task.workflow_version, model_id: task.agent_model,
    stage: 'analyzing', lifecycle_status: 'running', needs_user: false, actions,
  }
  const bindings = { runId: task.run_id, owner, workers }
  const persist = () => Promise.all([
    writeFile(store, JSON.stringify({ version: 1, tasks })),
    writeFile(join(dir, 'progress.json'), JSON.stringify(graph)),
    writeFile(join(dir, 'acp-workers.json'), JSON.stringify(bindings)),
  ])
  const posts = [], probes = [], calls = []
  const next = { ...task, job_id: 'subagent-2', owner_session_id: 'session-2', attempt_id: 'attempt-2', host_process_id: process.pid }
  const ctx = {
    pangeaAcp: { getProvider: provider => provider === 'pangea-opencode' && {} },
    jobs: { get(job, owner) {
      if (job === next.job_id && owner === next.owner_session_id) return { owner }
      if (job === task.job_id && owner === task.owner_session_id) throw new Error('unknown job ' + job)
      throw new Error('different owner')
    } },
  }
  const input = { ctx, entry, env, previousPid: oldPid }
  const api = { input, dir, store, tasks, task, attempt, graph, owner, workers, bindings, persist,
    next, probes, posts, calls, probe: gone, run: () => resumeCrashedTasks(input) }
  t.mock.method(process, 'kill', (number, signal) => {
    probes.push({ number, signal })
    return api.probe(number)
  })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(String(url))
    if (url === entry) {
      await api.beforeLaunch?.()
      return new Response(null, { status: 303, headers: { 'set-cookie': 'local=fake; HttpOnly', location: './' } })
    }
    posts.push({ url, init, body: JSON.parse(init.body) })
    return api.response ?? Response.json({ task: next })
  })
  return api
}

test('two active workers resume in one exact task-start with a new owned Job, no workspace GET or retry', async t => {
  const f = await fixture(t)
  await f.persist()
  const [receipt, concurrent] = await Promise.all([f.run(), f.run()])
  assert.deepEqual(receipt, {
    resumed: [{ task_id: 'task-1', run_id: 'analysis-1', job_id: 'subagent-2', previous_job_id: 'subagent-1' }], skipped: [],
  })
  assert.deepEqual(concurrent, receipt)
  assert.equal(f.calls.length, 2)
  assert.equal(f.posts.length, 1)
  const [{ url, init, body }] = f.posts
  assert.equal(url.pathname, '/api/pangea-companion/workbench')
  assert.equal(url.searchParams.get('cwd'), f.task.workspace)
  assert.equal(url.searchParams.get('data_root'), f.task.data_root)
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'manual')
  assert.equal(body.resume, true)
  assert.equal(body.action, 'task-start')
  assert.equal(body.task_id, f.task.task_id)
  assert.equal(body.provider_id, f.task.provider)
  for (const key of ['attempt_id', 'job_id', 'run_id', 'owner_session_id', 'host_process_id', 'job_started_at', 'runtime_instance_id', 'provider', 'agent_model']) {
    assert.equal(body.resume_after_crash[key], f.task[key])
  }
  assert.ok(f.probes.every(p => p.signal === 0))
  for (const { process_id } of Object.values(f.workers)) {
    assert.ok(f.probes.some(p => p.number === process_id))
    assert.ok(f.probes.some(p => p.number === -process_id))
  }
})

test('EPERM and a surviving process group are retried, never treated as absence', async t => {
  const f = await fixture(t)
  await f.persist()
  let probes = 0
  f.probe = number => {
    if (number !== -f.workers['worker-2'].process_id) return gone()
    if (++probes === 1) return denied()
    if (probes === 2) return true
    return gone()
  }
  assert.equal((await f.run()).resumed.length, 1)
  assert.ok(probes >= 4)
})

test('shutdown while the old group remains alive never launches', async t => {
  const f = await fixture(t)
  await f.persist()
  const controller = new AbortController()
  f.input.signal = controller.signal
  f.probe = number => {
    if (number !== -f.workers['worker-1'].process_id) return gone()
    controller.abort()
    return denied()
  }
  assert.equal((await f.run()).skipped[0].reason, 'CANCELLED')
  assert.deepEqual(f.calls, [])
})

for (const [name, change] of Object.entries({
  'live old host': f => { f.probe = number => number === oldPid || gone() },
  'unknown old host': f => { f.probe = denied },
  'untrusted entry': f => { f.input.entry = 'https://example.invalid/' },
  'other workspace': f => { f.task.workspace += '-foreign' },
  'other data directory': f => { f.task.data_root += '-foreign' },
  'path traversal': f => { f.task.run_id = '../outside' },
  'stale running flag': f => { f.task.status = 'completed' },
  'deleted task': f => { f.task.deleted_at = 1 },
  'stop in progress': f => { f.task.stop_operation = { status: 'waiting' } },
  'prior user stop': f => { f.task.stop_confirmed_at = 1 },
  'already interrupted': f => { f.task.execution_status = 'interrupted' },
  'host mismatch': f => { f.task.host_process_id++ },
  'stale attempt': f => { f.attempt.job_id = 'older-job' },
  'stale runtime': f => { f.attempt.runtime_instance_id = 'old-runtime' },
  'stale owner': f => { f.owner.attempt_id = 'attempt-stale' },
  'stale coordinator': f => { f.owner.pid++ },
  'pending ACP start': f => { f.owner.pending_starts.push('unknown') },
  'invalid model': f => { f.graph.model_id = 'other/model' },
  'unregistered provider': f => { f.input.ctx.pangeaAcp.getProvider = () => null },
  'other worker model': f => { f.workers['worker-1'].agentModel = 'other/model' },
  'missing session': f => { delete f.workers['worker-2'].remoteSessionId },
  'duplicate session': f => { f.workers['worker-2'].remoteSessionId = 'remote-1' },
  'unconfirmed tree': f => { f.workers['worker-2'].requires_process_tree_confirmation = true },
  'unbound action': f => { delete f.workers['worker-2'] },
  'paused action': f => { Object.values(f.graph.actions)[1].status = 'paused' },
  'user attention': f => { f.graph.needs_user = true },
  'partial delivery': f => { f.graph.partial_delivery = true },
  'stopped run': f => { f.graph.lifecycle_status = 'stopped' },
  'completed run': f => { f.graph.lifecycle_status = 'complete' },
  'complete report marker': f => writeFile(join(f.dir, 'report-complete.json'), '{}'),
  'ambiguous Run': f => { f.tasks['task-2'] = { ...f.task, task_id: 'task-2' } },
  'live Job': f => { f.input.ctx.jobs.get = () => ({ status: 'running' }) },
  'Job ownership error': f => { f.input.ctx.jobs.get = () => { throw new Error('private diagnostic') } },
  'unverified missing Job': f => { f.input.ctx.jobs.get = () => null },
})) {
  test('no network or launch for ' + name, async t => {
    const f = await fixture(t)
    await change(f)
    await f.persist()
    const receipt = await f.run()
    assert.equal(receipt.resumed.length, 0)
    assert.ok(receipt.skipped.length)
    assert.doesNotMatch(JSON.stringify(receipt), /private diagnostic|test-only|deepseek|remote-|isolated-crash/)
    assert.deepEqual(f.calls, [])
  })
}

test('redirected task store is refused', async t => {
  const f = await fixture(t)
  const target = join(f.dir, 'foreign.json')
  await writeFile(target, '{}')
  await symlink(target, f.store)
  assert.equal((await f.run()).skipped[0].reason, 'UNSAFE_PATH')
  assert.deepEqual(f.calls, [])
})

test('a stop requested during authentication cancels startup before POST', async t => {
  const f = await fixture(t)
  await f.persist()
  f.beforeLaunch = () => { f.task.stop_operation = { status: 'running' }; return f.persist() }
  assert.equal((await f.run()).skipped[0].reason, 'NOT_RUNNING')
  assert.equal(f.posts.length, 0)
})

test('a duplicate run appearing during authentication cancels the original launch', async t => {
  const f=await fixture(t)
  await f.persist()
  f.beforeLaunch=()=>{
    f.tasks.other={...f.task,task_id:'other'}
    return f.persist()
  }
  assert.equal((await f.run()).skipped[0].reason,'AMBIGUOUS_BINDING')
  assert.equal(f.posts.length,0)
})

test('no second launch after a lost response or a manual stop during repeated recovery', async t => {
  const f=await fixture(t)
  f.input.previousPid=oldPid+10
  f.input.predecessors=[{pid:oldPid}]
  await f.persist()
  f.response={ status:200, async json() { throw Error('response lost') } }
  const [a,b]=await Promise.all([f.run(),f.run()])
  assert.deepEqual(a,b)
  assert.equal(a.skipped[0].reason,'RECOVERY_UNVERIFIED')
  assert.equal(f.posts.length,1)
  assert.equal(f.posts[0].body.resume_after_crash.host_process_id,oldPid)
  f.task.stop_confirmed_at=101
  f.input.ctx={...f.input.ctx}
  await f.persist()
  assert.equal((await f.run()).skipped[0].reason,'NOT_RUNNING')
  assert.equal(f.posts.length,1)
})

test('a live or reused PID in an interrupted handoff disables automatic replay', async t => {
  const f=await fixture(t)
  await f.persist()
  for (const pid of [oldPid,process.pid,oldPid+10]) {
    f.input.ctx={...f.input.ctx}
    f.input.predecessors=[{pid}]
    f.probe=n=>n===oldPid+10 ? true : gone()
    assert.equal((await f.run()).skipped[0].reason,'PREVIOUS_HOST_UNVERIFIED')
  }
  assert.equal(f.calls.length,0)
})

test('two tasks owned by successive crashed hosts resume once each, using their exact previous attempts', async t => {
  const f=await fixture(t)
  const other=await fixture(t)
  const older=oldPid+10
  f.input.predecessors=[{pid:older}]
  const task=other.task
  Object.assign(task,{task_id:'task-2',run_id:'analysis-2',workspace:f.task.workspace,data_root:f.task.data_root,
    host_process_id:older,attempt_id:'attempt-x',job_id:'subagent-x',owner_session_id:'owner-x'})
  Object.assign(other.attempt,{host_process_id:older,attempt_id:task.attempt_id,job_id:task.job_id,owner_session_id:task.owner_session_id})
  Object.assign(other.owner,{pid:older,attempt_id:task.attempt_id})
  const dir=join(task.data_root,'runs',task.run_id)
  await mkdir(dir)
  await writeFile(join(dir,'.progress.lock'),'')
  const transform=record=>JSON.stringify(record).replaceAll('analysis-1:', 'analysis-2:').replaceAll('attempt-1:', 'attempt-x:')
  for(const [index,worker] of Object.values(other.workers).entries()) {
    worker.process_id=older+index+1
    worker.remoteSessionId='other-'+index
    worker.scratchDirectory=join(dir,'worker-scratch','worker-'+index)
  }
  await writeFile(join(dir,'progress.json'),transform({...other.graph,run_id:task.run_id}))
  await writeFile(join(dir,'acp-workers.json'),transform({...other.bindings,runId:task.run_id}))
  f.tasks[task.task_id]=task
  await f.persist()
  const posts=[]
  const approved=new Set()
  f.input.ctx.jobs.get=(job,owner)=>{
    if (approved.has(job)) return {owner}
    throw Error('unknown job '+job)
  }
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if (url===entry) return new Response(null,{status:303,headers:{'set-cookie':'local=fake; HttpOnly',location:'./'}})
    const request=JSON.parse(init.body)
    const prior=f.tasks[request.task_id]
    posts.push(request.resume_after_crash)
    const job_id='new-'+prior.task_id
    approved.add(job_id)
    return Response.json({task:{...prior,attempt_id:'next-'+prior.task_id,host_process_id:process.pid,job_id,owner_session_id:'new-owner'}})
  })
  const [a,b]=await Promise.all([f.run(),f.run()])
  assert.deepEqual(a,b)
  assert.deepEqual(a.skipped,[])
  assert.equal(a.resumed.length,2)
  assert.deepEqual(posts.map(p=>[p.run_id,p.host_process_id,p.attempt_id]),
    [['analysis-1',oldPid,'attempt-1'],['analysis-2',older,'attempt-x']])
})

test('a rejected launch stays single-shot and does not disclose the response', async t => {
  const f = await fixture(t)
  await f.persist()
  f.response = Response.json({ error: 'private diagnostic' }, { status: 400 })
  const receipt = await f.run()
  assert.deepEqual(receipt, { resumed: [], skipped: [{ task_id: 'task-1', reason: 'RESUME_REJECTED' }] })
  assert.deepEqual(await f.run(), receipt)
  assert.equal(f.posts.length, 1)
})

test('companion validates the old attempt in the real store and a concurrent user stop wins before launch', async t => {
  const { workbenchRouteHandler } = await import('dsh-pangea-companion')
  const { createTaskStore } = await import('../../plugins/dsh-pangea-companion/src/task-store.js')
  const { Readable } = await import('node:stream')
  const f = await fixture(t)
  await mkdir(join(f.task.workspace, '.agents', 'pangea'), { recursive: true })
  await writeFile(join(f.task.workspace, '.agents', 'pangea', 'dsh.md'), '')
  f.tasks['task-2'] = { ...f.task, task_id: 'task-2', run_id: 'analysis-2', job_id: 'subagent-other' }
  await f.persist()
  const tasks = createTaskStore({ storePath: f.store })
  const logs = []
  const launchLogs = { async append(taskId, event) {
    logs.push(event.stage)
    if (event.stage === 'acp_job_reconcile') {
      await tasks.recordStopProgress(taskId, {
        operation_id: 'stop-1', run_id: f.task.run_id, attempt_id: f.task.attempt_id, status: 'waiting',
      }, { begin: true })
      await tasks.markStopping(taskId, null, { force: true })
    }
  } }
  async function request(expected) {
    const req = Readable.from([JSON.stringify({
      action: 'task-start', resume: true, task_id: f.task.task_id, resume_after_crash: expected,
    })])
    req.method = 'POST'
    req.headers = { 'sec-fetch-site': 'same-origin' }
    req.url = '/api/pangea-companion/workbench?' + new URLSearchParams({ cwd: f.task.workspace, data_root: f.task.data_root })
    const res = { writeHead(status) { this.status = status }, end(value) { this.body = JSON.parse(value) } }
    await workbenchRouteHandler(req, res, {}, tasks, new Set(), launchLogs, f.input.ctx)
    assert.equal(res.status, 400)
    return res.body.error
  }
  assert.match(await request({ ...f.task, attempt_id: 'different-attempt' }), /原执行身份或状态已变化/)
  assert.equal((await tasks.get('task-1')).execution_status, 'running')
  assert.deepEqual(logs, [])
  assert.match(await request(f.task), /原执行身份或状态已变化/)
  assert.deepEqual(logs, ['acp_job_reconcile'])
  const stopped = await tasks.get('task-1')
  assert.equal(stopped.execution_status, 'stopping')
  assert.equal(stopped.stop_operation.operation_id, 'stop-1')
  assert.equal(stopped.attempts.length, 1)
  assert.equal(stopped.attempts[0].execution_status, 'interrupted')
  assert.equal((await tasks.get('task-2')).execution_status, 'running')
})

test('a detached CLI still committing after ACP exits delays recovery', async t => {
  const f=await fixture(t)
  await f.persist()
  const { open } = await import('node:fs/promises')
  const { default:koffi } = await import('koffi')
  const flock = koffi.load(null).func('int flock(int fd, int operation)')
  const file = await open(join(f.dir,'.progress.lock'),'r+')
  try {
    assert.equal(flock(file.fd,6),0)
    const result = f.run()
    await new Promise(resolve=>setTimeout(resolve,100))
    assert.equal(f.calls.length,0)
    await file.close()
    assert.equal((await result).resumed.length,1)
    assert.equal(f.posts.length,1)
  } finally { await file.close() }
})

test('foreground follows only a unique surviving discussion in its original workspace', () => {
  const chat = {kind:'assistant',session_id:'session-talk'}
  const other = {kind:'assistant',session_id:'session-talk-2'}
  const task = {task_id:'task-1',workspace:'/work',conversations:[chat,{kind:'analysis',session_id:'old-job'}]}
  const next = {...task,conversations:[...task.conversations,{kind:'analysis',session_id:'new-job'}]}
  const workspace = {workspaceId:'ws',path:'/work',sessionIds:['session-talk','new-job']}
  assert.deepEqual(discussionTarget(task,next,[workspace]),{sessionId:'session-talk',taskId:'task-1',workspaceId:'ws'})
  for (const rows of [[],[{...workspace,path:'/other'}],[workspace,workspace],[{...workspace,sessionIds:['new-job']}]]) {
    assert.equal(discussionTarget(task,next,rows),undefined)
  }
  for (const change of [{conversations:[other]}, {conversations:[chat,other]}, {owner_session_id:chat.session_id},
      {task_id:'task-2'}, {conversations:[]}]) {
    assert.equal(discussionTarget(task,{...next,...change},[workspace]),undefined)
  }
})
