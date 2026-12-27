// B01 offline acceptance. Start in a new Node process; no external npm tools required.
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir, mkdtemp, rm, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Socket, Server } from 'node:net'
import { ChildProcess } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url))
const digest = input => createHash('sha256').update(input).digest('hex')
const readJson = async file => JSON.parse(await readFile(file, 'utf8'))
const importFile = file => import(pathToFileURL(file).href)
let stage = 'arguments'

// Restrict this process to the ephemeral listeners it creates itself.
// No configured providers, profile locations or proxy settings are inherited.
function isolate(work) {
  for (const key of Object.keys(process.env)) {
    if (!/^(SystemRoot|WINDIR|COMSPEC|LANG|ELECTRON_RUN_AS_NODE)$/i.test(key)) delete process.env[key]
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TMP', 'TEMP',
    'PANGEA_LOCAL_SKILLS_ROOT', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) process.env[key] = work
  const ports = new Set()
  const listen = Server.prototype.listen
  const connect = Socket.prototype.connect
  Server.prototype.listen = function (...args) {
    assert(args[0] === 0 && args[1] === '127.0.0.1', 'Only a temporary loopback listener is permitted')
    this.once('listening', () => {
      const port = this.address().port
      ports.add(port)
      this.once('close', () => ports.delete(port))
    })
    return listen.apply(this, args)
  }
  Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0]
    assert(first?.host === '127.0.0.1' && !first.path && ports.has(Number(first.port)),
      'External connection refused by self-check')
    return connect.apply(this, args)
  }
  ChildProcess.prototype.spawn = () => { throw new Error('Self-check does not launch processes') }
}

async function verify(runtime, work) {
  const modules = path.join(runtime, 'resources', 'app', 'node_modules')
  const plugin = path.join(modules, 'dsh-pangea-companion')
  const src = path.join(plugin, 'src')
  const vendor = path.join(plugin, 'vendor', 'pangea-verify')
  const provider = path.join(modules, '@deepseek-ai', 'dsh-subagent-acp')
  const versions = {}
  for (const [dir, name] of [[plugin, 'dsh-pangea-companion'], [vendor, 'pangea-verify'], [provider, '@deepseek-ai/dsh-subagent-acp']]) {
    stage = 'package ' + name
    const meta = await readJson(path.join(dir, 'package.json'))
    assert.equal(meta.name, name)
    versions[name] = meta.version
  }
  stage = 'companion import'
  const entry = await importFile(path.join(src, 'index.js'))
  const { LiveVerificationService, createLiveVerificationRunner } = await importFile(path.join(src, 'live-verification.js'))
  assert.equal(entry.LiveVerificationService, LiveVerificationService)
  const { createCaseSemantics } = await importFile(path.join(src, 'live-case-semantics.js'))
  const { planCase } = await importFile(path.join(src, 'live-case-plan.js'))
  stage = 'vendor gateway import'
  const bridge = await importFile(path.join(src, 'pangea-verify-bridge.js'))
  const pv = await importFile(path.join(vendor, 'src', 'index.js'))
  const loaded = await bridge.loadPangeaVerify()
  assert.equal(await realpath(loaded.root), await realpath(vendor))
  assert.equal(loaded.mod, pv)
  assert.equal(typeof pv.startGatewaySession, 'function')
  assert.equal(typeof pv.SshTransport.prototype.exec, 'function')
  stage = 'ACP import'
  const acpPath = path.join(provider, 'lib', 'index.js')
  const acp = await importFile(acpPath)
  assert.equal(typeof acp.apply, 'function')
  assert(acp.Config)
  const acpSource = await readFile(acpPath, 'utf8')
  assert(acpSource.includes('verificationEffort') && acpSource.includes('pangeaVerificationMcp'),
    'ACP lacks the verification effort or MCP adapter')
  stage = 'fixtures'
  const samples = await readJson(path.join(fixtures, 'sample.json'))
  const workbook = await readFile(path.join(fixtures, 'lights.xlsx'))
  assert.equal(digest(JSON.stringify(samples)), 'dfd28ff6da4e96c1123699ffddcb3311f539713ce4c3b41901153c876d8e1f6b')
  assert.equal(digest(workbook), 'd99d8b4a451a34cb2a3a9ad7946a330e2f53b8e5befca9c918cb4cef9d268bc4')
  const skill = '---\nname: LumenMeter\ndescription: 灯具状态查询\n---\nlumina read NAME 只读，返回状态。\n'
  const env = { id: 'local-lights', name: '模拟灯具', host: { ip: '192.0.2.20', username: 'fixture' }, firmware_version: '5.3' }
  const approved = { skillDigest: digest(skill), domain: 'LumenMeter', environmentId: env.id, host: env.host.ip,
    target: 'host', port: 22, user: env.host.username, version: env.firmware_version, objectScope: ['Beacon1', 'Beacon2'] }
  const snapshot = '---PANGEA_SNAP_BEGIN---\nSSH_CONN:192.0.2.12 55555 192.0.2.20 22\nSSH_DEV:mgmt0\nADDR:mgmt0 inet 192.0.2.20/24\n---PANGEA_SNAP_END---\n'
  const getReply = stdout => ({ success:true, exit_code:0, stdout, stderr:'', duration_ms:0 })
  const loopbackHits = []
  const api = createServer((req, res) => {
    const row = samples.find(s => '/cases/' + s.case.target_key === req.url)?.case
    if (req.method !== 'GET' || !row) return res.writeHead(404).end()
    loopbackHits.push(row.target_key)
    res.writeHead(200, { 'Content-Type':'application/json;charset=utf-8', 'Cache-Control':'no-store' })
    res.end(JSON.stringify({ cases:[row], count:1 }))
  })
  const sources = ['analysis', 'import', 'paste', 'api']
  const plans = {}
  const trial = async (kind, sample, dir, cacheRoot) => {
    const { case:row, object } = sample
    assert.equal(planCase(row).first_read.status, 'review', 'Fixture should always need the semantic model')
    const key = row.target_key
    await mkdir(path.join(dir, '.agents/pangea'), { recursive:true })
    await writeFile(path.join(dir, '.agents/pangea/dsh.md'), '# Offline local QA')
    await mkdir(path.join(dir, 'skills', row.domain), { recursive:true })
    await writeFile(path.join(dir, 'skills', row.domain, 'SKILL.md'), skill)
    const settings = { dataRoot:dir, cwd:dir, environment_id:env.id, provider_id:'sim', agent_model:'scripted' }
    const batch = { source:{ kind, id:key } }
    if (kind === 'analysis') {
      settings.run_id = batch.source.id = 'fixture-run-' + key
      batch.cases = [{ ...row, case_key:key, source_run_id:settings.run_id, kind:'case', case_hash:digest(JSON.stringify(row)) }]
    } else if (kind === 'import') {
      batch.workbook = workbook
      settings.sheet = key
    } else if (kind === 'paste') {
      batch.text = ['用例编号：' + key, '标题：' + row.title, '业务域：' + row.domain, '步骤：' + row.steps[0],
        '预期：' + row.expected_results[0], '清理：' + row.cleanup[0]].join('\n')
    } else {
      settings.fetchCases = async ({ id, signal }) => {
        assert.equal(id, key)
        const res = await fetch('http://127.0.0.1:' + api.address().port + '/cases/' + encodeURIComponent(id),
          { signal:signal || AbortSignal.timeout(3000), redirect:'error' })
        assert.equal(res.status, 200)
        const result = await res.json()
        return result
      }
    }
    const countBefore = loopbackHits.length
    const calls = []
    let observed, inferCount = 0
    let preflights = 0
    const caseSemantics = () => createCaseSemantics({ cacheRoot, identity:'fixture-v1', infer:async ({ prompt, signal }) => {
      signal.throwIfAborted()
      inferCount++
      assert.equal(inferCount, 1)
      assert(prompt.includes(row.steps[0]))
      assert(!prompt.includes('lumina read'))
      return JSON.stringify({ decision:'read', object, fields:['状态'], evidence:row.steps[0] })
    } })
    let disposed = 0
    const command = 'lumina read ' + object
    // Use the installed gateway, replacing only the network-facing SSH method.
    const ssh = { createSession() { throw new Error('Unexpected compatibility gateway') } }
    pv.SshTransport.prototype.exec = async (node, cmd) => {
      assert.equal(node, 'host')
      if (cmd.startsWith('echo PANGEA_PREFLIGHT_OK')) { preflights++; return getReply('PANGEA_PREFLIGHT_OK\n' + snapshot) }
      if (cmd.startsWith('echo PANGEA_NETWORK_CHECK')) return getReply('PANGEA_NETWORK_CHECK\n' + snapshot)
      calls.push(cmd)
      assert.deepEqual(calls, [command])
      return getReply(JSON.stringify({ id:object, 状态:observed }))
    }
    const mockRuntime = { agents:{ get:()=>({ session:{ header:{ cwd:dir } } }) }, subagents:{
      async start(provider, spec) {
        assert.equal(provider, 'sim')
        assert.equal(spec.agentOptions.model, 'scripted')
        assert.equal(spec.pangeaVerificationMcp.name, 'liveverify')
        assert.deepEqual(calls, [command])
        const receipt = JSON.parse(spec.prompt[0].text.split('\n')[1])
        assert.equal(receipt.command, command)
        assert.equal(receipt.target_key, key)
        assert.equal(receipt.step, 1)
        assert.equal(receipt.exit_code, 0)
        const actual = JSON.parse(receipt.stdout)
        assert.deepEqual(actual, { id:object, 状态:observed })
        const behavior = actual.id + ' 状态为' + actual.状态
        const result = { schema_version:'live-case-result-v1', summary:'模拟灯具回执', items:[{
          target_key:key, observed_behavior:behavior, cleanup_verified:true,
          business_outcome:'状态为' + actual.状态 === row.expected_results[0] ? 'met':'not_met',
          steps:[{ step_index:1, observation:behavior, evidence_command_ids:[receipt.command_id] }]
        }] }
        await writeFile(path.join(spec.scratchDirectory, 'result.json'), JSON.stringify(result))
        return { id:'fixture-worker', result:Promise.resolve({ stopReason:'completed', protocolStopReason:'end_turn', output:[] }),
          async dispose() { disposed++ } }
      }
    } }
    const runWorker = createLiveVerificationRunner(mockRuntime, {
      resolveModel: async (_, { model })=>model, createSession:async ()=>'fixture-parent'
    })
    const newService = () => new LiveVerificationService({ caseSemantics:caseSemantics(), environments:{ get:async id=>id === env.id ? env:null },
      readGrants:[approved], ssh, runWorker })
    const initial = newService()
    let prepared
    try {
      prepared = await initial.prepareCases(batch, settings)
      assert.equal(prepared.semantic[0].route, 'model')
      assert.equal(prepared.semantic[0].status, 'miss')
      assert.equal(initial.busy(), false)
      assert.deepEqual(initial.getLocks(), {})
      assert.equal(inferCount, 1)
      assert.equal(preflights, 0)
      assert.deepEqual(calls, [])
      assert.equal(disposed, 0)
      assert.deepEqual(prepared.cases[0].first_read, {status:'candidate',step:1,object,fields:['状态']})
    } finally { await initial.dispose() }
    const runs = []
    for (const state of ['正常', '故障']) {
      observed = state
      const outcome = observed === '正常' ? 'met' : 'not_met'
      stage = kind + ' ' + key + ' ' + outcome
      const service = newService()
      calls.length = 0
      try {
        const rec = await service.startCases(batch, settings)
        await Promise.all([...service.active.values()].map(item=>item.done))
        const { task, transcript } = await service.get(dir, rec.id)
        assert.equal(task.status, 'completed', JSON.stringify({ kind, error:task.error, first:task.first_observation, calls }))
        assert.deepEqual(loopbackHits.slice(countBefore), kind === 'api' ? Array(runs.length+2).fill(key) : [])
        assert.equal(preflights, runs.length+1)
        assert.equal(inferCount, 1)
        assert.equal(task.case_parse.semantic.route, 'model')
        assert.equal(task.case_parse.semantic.status, 'hit')
        assert.equal(task.case_parse.semantic.inference_ms, 0)
        assert.equal(task.case_source.revision, prepared.source.revision)
        assert.equal(task.case_source.kind, kind)
        assert.equal(task.run_id, settings.run_id || null)
        assert.equal(task.case_parse.count, 1)
        assert.equal(task.case_parse.candidates, 1)
        assert.equal(task.case_parse.sheet, settings.sheet)
        assert.equal(task.cleanup.status, 'ok')
        assert.equal(task.gate_phase, 'probe_readonly')
        assert.equal(service.busy(), false)
        assert.deepEqual(service.getLocks(), {})
        assert.equal(disposed, runs.length+1)
        assert.equal(task.first_observation.status, 'applied')
        assert.equal(task.first_observation.skill_digest, approved.skillDigest)
        assert.equal(task.first_observation.target_key, key)
        assert.deepEqual(calls, [command])
        const reads = transcript.filter(t=>t.phase === 'worker' && t.kind === 'exec')
        assert.equal(reads.length, 1)
        assert.equal(reads[0].command, command)
        assert.deepEqual(JSON.parse(reads[0].stdout), {id:object,状态:observed})
        assert.equal(reads[0].command_id, task.first_observation.command_id)
        assert.equal(reads[0].target, 'host')
        assert.equal(reads[0].gate_phase, 'probe_readonly')
        assert.equal(reads[0].success, true)
        assert.equal(task.case_results[0].business_outcome, outcome)
        assert.deepEqual(task.case_results[0].steps[0].evidence_command_ids, [reads[0].command_id])
        const saved = await readJson(path.join(dir, '.pangea/live-verification', rec.id, 'case-plan.json'))
        assert.deepEqual(saved.source, task.case_source)
        assert.equal(saved.cases.length, 1)
        const { source_run_id, case_hash, ...plan } = saved.cases[0]
        assert.equal(source_run_id, settings.run_id)
        assert(case_hash)
        assert.equal(plan.target_key, key)
        assert.equal(plan.domain, row.domain)
        assert.equal(plan.title, row.title)
        assert.deepEqual(plan.cleanup, row.cleanup)
        assert.deepEqual(plan.steps, [{step_index:1, action:row.steps[0], kind:'read', objects:[object], fields:['状态'], evidence_range:[0,row.steps[0].length]}])
        assert.deepEqual(plan.expected_results, row.expected_results)
        assert.deepEqual(plan.first_read, { status:'candidate', step:1, object, fields:['状态'] })
        plans[key] ??= plan
        assert.deepEqual(plan, plans[key])
        const offsets = task.execution_metrics.offsets_ms
        assert(offsets.first_request <= offsets.first_receipt && offsets.first_receipt <= offsets.worker_start)
        runs.push({task_id:rec.id, receipt:reads[0].stdout, revision:task.case_source.revision})
      } finally { await service.dispose() }
    }
    assert.notEqual(runs[0].task_id, runs[1].task_id)
    assert.notEqual(runs[0].receipt, runs[1].receipt)
    assert.equal(runs[0].revision, runs[1].revision)
    return runs
  }
  const originalExec = pv.SshTransport.prototype.exec
  const runs = []
  stage = 'local API'
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  try {
    for (const sample of samples) for (const kind of sources) {
      stage = kind + ' ' + sample.case.target_key
      const dir = await mkdtemp(path.join(work, 'project-'))
      runs.push(...await trial(kind, sample, dir, path.join(work, 'semantic-cache')))
    }
    assert.equal(loopbackHits.length, 6)
    assert.equal(new Set(runs.map(r => r.task_id)).size, 16)
  } finally {
    pv.SshTransport.prototype.exec = originalExec
    const closed = once(api, 'close')
    api.close()
    api.closeAllConnections()
    await closed
  }
  return { status:'PASS', node:process.version, platform:process.platform, arch:process.arch,
    versions, gateway:'vendor/probe_readonly', sources, api_loopback_requests:loopbackHits.length,
    prewarms:runs.length / 2, cache_hits:runs.length, verified_first_reads:runs.length,
    state_changes:runs.length / 2, simulated:['semantic model', 'execution model', 'SSH transport'] }
}

async function main() {
  assert(process.argv.length === 3 && process.argv[2], 'Usage: node self-check.mjs "<win-unpacked>"')
  const original = process.cwd()
  const runtime = await realpath(process.argv[2])
  stage = 'temporary directory'
  const temp = await realpath(os.tmpdir())
  const relative = path.relative(runtime, temp)
  assert(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative),
    'Choose a system temporary directory outside win-unpacked')
  const work = await mkdtemp(path.join(temp, 'lv-'))
  try {
    isolate(work)
    process.chdir(work)
    return await verify(runtime, work)
  } finally {
    try {
      process.chdir(original)
      await rm(work, { recursive:true, force:true, maxRetries:5, retryDelay:150 })
    } catch (error) {
      stage = 'temporary directory cleanup'
      throw error
    }
  }
}

try {
  const report = await main()
  console.log(JSON.stringify(report, null, 2))
} catch (error) {
  console.error(JSON.stringify({ status:'FAIL', stage, code:error.code, message:error.message.split('\n')[0] }))
  process.exitCode = 1
}
