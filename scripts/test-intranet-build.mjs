// Real, isolated DSH processes and authenticated Companion routes. Only the
// pushed record and CI platform are fixtures. Never borrow the workbench.
import { randomUUID, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, relative, sep } from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { boot } from '../rc4/native/boot.mjs'
import { isolatedEnvironment } from '../rc4/native/isolation.mjs'
import { browserCookie } from '../rc4/native/probe.mjs'

const kit = resolve(import.meta.dirname, '../examples/intranet-build')
const [, , phase, instance] = process.argv
const scope = { run_id: 'analysis-one', task_id: 'injection-A', build_id: 'bundle-one' }
const other = { ...scope, run_id: 'analysis-two', task_id: 'injection-B' }
const scopeRows = [scope, other]
const testInstance = /^build-demo-[a-f0-9-]{36}$/
if (!phase) {
  const name = 'build-demo-' + randomUUID()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'build-jobs-')))
  try {
    process.env.PANGEA_RC4_INSTANCE_ROOT = root
    for (const step of ['skill', 'restart', 'resume-download', 'mcp-restart', 'agent', 'params', 'params-restart']) {
      const child = spawnSync(process.execPath, [import.meta.filename, step, name], { stdio: 'inherit', timeout: 65000 })
      assert.equal(child.status, 0, step)
    }
    console.log('Build integration passed', name)
  } finally { rmSync(root, { recursive:true, force:true, maxRetries:3 }) }
} else {
  assert.match(instance, testInstance)
  const env = isolatedEnvironment(instance, true)
  const base = join(env.PANGEA_DATA_ROOT, '.pangea')
  const mcpState = join(env.HOME, 'demo-mcp')
  if (phase === 'skill') {
    cpSync(join(kit, 'skill/company-build'), join(env.DSH_HOME, 'skills/company-build'), { recursive: true, errorOnExist: true, force: false })
    // Interrupt the first download at a known offset, after real bytes reach
    // disk and before Python returns a receipt. Modify only the fixture copy.
    const fixture = join(env.DSH_HOME, 'skills/company-build/scripts/fetch.py')
    const platform = join(env.DSH_HOME,'skills/company-build/platform.json')
    writeFileSync(platform, JSON.stringify({ main_package: { include:'*.zip', exclude:[] } }))
    const ruleCheck = [
      'import json, pathlib',
      'rule = json.loads(pathlib.Path("platform.json").read_text(encoding="utf-8"))["main_package"]',
      'assert rule == {"include":"*-hitest.zip","exclude":["*logs*"]}',
      '',
    ].join('\n')
    for (const name of ['start','status','artifacts','cancel','fetch']) {
      const path = join(env.DSH_HOME,'skills/company-build/scripts',name+'.py')
      writeFileSync(path, ruleCheck + readFileSync(path,'utf8'))
    }
    writeFileSync(fixture, readFileSync(fixture, 'utf8')
      .replace('end = min(total, offset + 8 * 1024 * 1024)',
        "end = (7 if not offset else 11 if offset == 7 else total) if job['build_id'] == 'bundle-one' else total")
      .replace('os.fsync(dst.fileno())',
        "os.fsync(dst.fileno())\n        if end == 7:\n            import time\n            time.sleep(45)\n        if end == 11: sys.exit('FETCH_NETWORK')"))
    const date = new Date().toISOString()
    const put = (dir, name, value) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, name), JSON.stringify(value), { flag: 'wx' })
    }
    for (const { run_id, task_id } of scopeRows) {
      put(join(base, 'fault-injection', run_id, task_id), 'task.json', {
        run_id, id: task_id, name: '演示打桩 ' + task_id, created_at: date, updated_at: date,
        status: 'pushed', case_keys: ['sample'], cases: [{ case_key: 'sample', title: '演示用例' }],
        repositories: [], verification: [], result_saved: true,
      })
    }
    put(join(base, 'fault-injection-builds', scope.build_id), 'build.json', {
      id: scope.build_id, status: 'pushed', created_at: date, updated_at: date,
      items: scopeRows.map(({run_id, task_id}) => ({run_id, task_id})),
      repositories: [{ repo_id: 'demo', remote_branch: 'qa/demo', commit: '1'.repeat(40), pushed: true }],
    })
  }
  function nextDelivery(buildId, single = false) {
    const b = JSON.parse(readFileSync(join(base, 'fault-injection-builds', 'bundle-one', 'build.json'), 'utf8'))
    b.id = buildId
    b.created_at = b.updated_at = new Date().toISOString()
    if (single) b.items = b.items.slice(0, 1)
    const dest = join(base, 'fault-injection-builds', b.id)
    mkdirSync(dest)
    writeFileSync(join(dest, 'build.json'), JSON.stringify(b), { flag: 'wx' })
  }
  if (phase === 'agent') nextDelivery('bundle-agent', true)
  const edit = { manifest_branch:'qa/release-2', build_variant:'asan', product:'NVMe-TCP', parallelism:2, collect_logs:false }
  if (phase === 'params' || phase === 'params-restart') {
    for (const row of scopeRows) row.build_id = 'bundle-params'
    if (phase === 'params') {
      nextDelivery(scope.build_id)
      // New isolated Skill. Keep the original provider and its receipts intact.
      const name = 'company-build-form'
      const folder = join(env.DSH_HOME,'skills',name)
      cpSync(join(kit, 'skill/company-build'), folder, {recursive:true, errorOnExist:true, force:false})
      const form = JSON.parse(readFileSync(join(kit,'pangea.parameters.example.json'),'utf8'))
      writeFileSync(join(folder,'pangea.json'),JSON.stringify({...form,name}))
      const doc = join(folder,'SKILL.md')
      writeFileSync(doc,readFileSync(doc,'utf8').replace('name: company-build','name: '+name))
    }
  }
  const host = await boot({ instance, acp: true })
  try {
    if (phase === 'mcp-restart' || phase === 'agent') {
      for (const row of scopeRows) row.build_id = 'bundle-two'
    }
    const origin = new URL(host.entry).origin
    const cookie = await browserCookie(host.entry)
    const ctx = host.ctx
    assert.ok(ctx.tools.get('pangea_intranet_build'))
    const api = async (query, selected = scope) => {
      const url = new URL('/api/pangea-companion/fault-injection', origin)
      const args = { data_root: env.PANGEA_DATA_ROOT, ...selected, ...query }
      if (!args.action) url.search = new URLSearchParams(args)
      const res = await fetch(url, { method: args.action ? 'POST' : 'GET',
        headers: { cookie, origin, 'content-type': 'application/json' },
        body: args.action ? JSON.stringify(args) : undefined, signal: AbortSignal.timeout(15000) })
      const data = await res.json()
      assert.equal(res.status, 200, data.error)
      return data
    }
    async function config(kind) {
      for (let n = 0; n < 50; n++) {
        const cfg = await api({ view: 'pipeline-config' })
        const descriptor = cfg.providers.find(row => row.kind === kind)
        if (descriptor) return { descriptor, ...cfg }
        await sleep(150)
      }
      throw new Error('Missing provider ' + kind)
    }
    async function bind(kind) {
      const { descriptor, revision } = await config(kind)
      const tools = Object.fromEntries(['start','status','artifacts','cancel'].map(k => [k, kind === 'mcp' ? 'build_' + k : k]))
      const binding = { provider_id: descriptor.id, tools, poll_seconds: 5, timeout_minutes: 5, allow_agent: false }
      if (kind === 'skill') {
        assert.deepEqual(descriptor.main_package,{include:'string',exclude:'array'})
        binding.main_package = {variant:'hitest',include:['*-hitest.zip'],exclude:['*logs*']}
      }
      assert.ok((await api({ action: 'pipeline-check', binding, revision })).compatible)
      return (await api({ action: 'pipeline-bind', binding, revision })).revision
    }
    const history = async () => (await api({ view: 'pipeline-jobs' })).jobs
    const start = async (revision, request_id = '') => {
      const { job } = await api({ action: 'pipeline-start', request_id, revision })
      assert.equal(job.state, 'queued', job.message)
      assert.ok(job.job_id.startsWith('demo-'))
      return job
    }
    async function waitForPackage(job, expected, selected = scope) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const { packages } = await api({ view:'pipeline-packages' }, selected)
        const matches = packages.filter(p => p.request_id === job.request_id)
        assert.ok(matches.length <= 1, 'Multiple local copies for the same package')
        const [item] = matches
        if (item?.state === 'failed') assert.fail(item.message)
        if (item?.state === expected && (expected !== 'downloading' || item.bytes_written === 7)) {
          assert.equal(item.job_id, job.job_id)
          if (expected === 'downloading') assert.equal(item.path, '')
          if (expected === 'ready') {
            const bytes = readFileSync(item.path)
            assert.equal(item.bytes_written, bytes.length)
            assert.equal(createHash('sha256').update(bytes).digest('hex'), item.package_sha256)
          }
          return item
        }
        await sleep(150)
      }
      assert.fail('Package never reached ' + expected)
    }
    async function restored(kind) {
      const { binding, descriptor } = await config(kind)
      assert.equal(binding.provider_id, descriptor.id)
      for (let i = 0; i < 42; i++) {
        const [job] = await history()
        if (job.state === 'succeeded') {
          assert.equal(job.registered, true)
          for (const selected of scopeRows) {
            const { detail } = await api({ view: 'pipeline' }, selected)
            assert.equal(detail.auto_job_id, job.job_id)
            assert.equal(detail.package_id, job.artifacts[0].package_id)
            const dir = kind === 'mcp' ? mcpState : join(env.DSH_HOME, 'pangea-build-state', 'company-build')
            const bytes = readFileSync(join(dir, job.artifacts[0].artifact_ref))
            assert.equal(detail.package_sha256, createHash('sha256').update(bytes).digest('hex'))
          }
          console.log(kind, 'background recovery, both Runs and actual package digest verified')
          return job
        }
        assert.ok(['running','queued'].includes(job.state), job.message)
        await sleep(500)
      }
      throw new Error('No background recovery for ' + kind)
    }
    if (phase === 'params') {
      const cfg = await config('skill')
      const descriptor = cfg.providers.find(p => p.name === 'company-build-form')
      assert.deepEqual(descriptor.parameters.map(f => f.key), Object.keys(edit))
      const tools = Object.fromEntries(['start','status','artifacts','cancel'].map(k => [k,k]))
      const binding = {provider_id:descriptor.id, tools, poll_seconds:20, timeout_minutes:5, allow_agent:false}
      const saved = await api({ action:'pipeline-bind', binding, revision:cfg.revision })
      assert.equal(saved.binding.parameter_defaults.manifest_branch,'master')
      assert.equal(saved.binding.parameter_defaults.collect_logs,false)
      const {job} = await api({action:'pipeline-start',request_id:'',revision:saved.revision,parameters:edit})
      assert.equal(job.state,'queued',job.message)
      assert.deepEqual(job.parameters,edit)
      await api({action:'pipeline-bind',revision:saved.revision,binding:{...binding,parameter_defaults:{
        manifest_branch:'master',build_variant:'debug',collect_logs:true}}})
      console.log('Submitted custom branch and ASAN, then changed defaults before host restart')
    } else if (phase === 'params-restart') {
      const [original] = await history()
      assert.deepEqual(original.parameters,edit)
      let done = original
      for (let i=0; i<3 && done.state !== 'succeeded'; i++)
        done = (await api({action:'pipeline-refresh',request_id:original.request_id})).job
      assert.equal(done.state,'succeeded',done.message)
      assert.equal(done.variant,'asan')
      assert.equal(done.artifacts[0].file_name,'company-demo-asan.zip')
      assert.equal(done.artifacts[0].reported_variant,'asan')
      await api({action:'pipeline-packages-config',auto_fetch:true,directory:'',fetch_timeout_minutes:30})
      const {packages} = await api({view:'pipeline-packages'})
      assert.deepEqual(packages[0].parameters,edit)
      assert.equal(packages[0].commits[0].branch,'qa/demo')
      if (packages[0].state === 'remote') await api({action:'pipeline-package-fetch',id:packages[0].id})
      const local = await waitForPackage(done,'ready')
      assert.equal(local.variant_source,'platform')
      const {revision,binding} = await config('skill')
      assert.equal(binding.parameter_defaults.build_variant,'debug')
      const retry = await start(revision,original.request_id)
      assert.deepEqual(retry.parameters,edit)
      assert.notEqual(retry.request_id,original.request_id)
      assert.notEqual(retry.job_id,original.job_id)
      const cancelled = await api({ action:'pipeline-cancel', request_id:retry.request_id })
      assert.equal(cancelled.job.state,'cancelled')
      console.log('Frozen parameters, original checkout, platform variant, transfer and rebuild verified')
    } else if (phase === 'skill') {
      await start(await bind('skill'))
      console.log('Skill submitted, stopping host before first poll')
    } else if (phase === 'restart') {
      const job = await restored('skill')
      await waitForPackage(job, 'downloading')
      console.log('Stopping DSH with a seven-byte partial file and no transfer receipt')
    } else if (phase === 'resume-download') {
      const [job] = await history()
      const downloaded = await waitForPackage(job,'ready')
      assert.equal(downloaded.variant,'hitest')
      assert.equal(downloaded.source,'auto')
      const platform = join(env.DSH_HOME,'skills/company-build/platform.json')
      assert.equal(JSON.parse(readFileSync(platform,'utf8')).main_package.include,'*.zip')
      const root = join(env.HOME,'artifacts')
      assert.equal((await api({view:'pipeline-packages'})).settings.root,root)
      const parts = relative(root,downloaded.path).split(sep)
      assert.equal(parts.length,4)
      assert.ok(!parts.includes('..'))
      assert.equal(parts.at(-1),'company-demo.zip')
      assert.equal((await waitForPackage(job,'ready',other)).path,downloaded.path)
      assert.equal((await history()).length,1)
      console.log('Skill resumed the original ZIP, SHA-256 matched and both Runs share one file')
      let saved
      for await (const value of ctx.connectors.watchServers(AbortSignal.timeout(5000))) { saved = value; break }
      await ctx.connectors.saveServer({ name: 'company-ci', transport: 'stdio', command: env.PANGEA_PYTHON,
        args: ['-I', '-B', join(kit, 'mcp/server.py'), '--state-dir', mcpState],
        env: [], cwd: '', headers: [], url: '', auth: 'none', token: '', clientId: '', scope: '' }, saved.revision)
      nextDelivery('bundle-two')
      for (const row of scopeRows) row.build_id = 'bundle-two'
      await start(await bind('mcp'))
      console.log('MCP submitted, stopping host before first poll')
    } else if (phase === 'mcp-restart') {
      const job = await restored('mcp')
      const { revision } = await config('mcp')
      const again = await start(revision, job.request_id)
      const result = await api({ action: 'pipeline-cancel', request_id: again.request_id })
      assert.equal(result.job.state, 'cancelled')
      assert.deepEqual((await history()).map(j => j.state), ['cancelled','succeeded'])
      assert.equal((await api({view:'pipeline'})).detail.auto_job_id, job.job_id)
      console.log('Cancelled new attempt without losing previous package or history')
      const workspace = (await ctx.workspaceController.create({ path: env.PANGEA_WORKSPACE_ROOT })).workspace
      const sessionId = workspace.sessionIds[0]
      assert.ok(sessionId)
      // Synthetic task ownership, actual native tool registry and DSH session.
      writeFileSync(join(env.DSH_HOME, 'dsh-pangea-companion', 'tasks-v1.json'), JSON.stringify({
        version:1, tasks: { demo: { run_id:scope.run_id, workspace:env.PANGEA_WORKSPACE_ROOT,
          data_root:env.PANGEA_DATA_ROOT, conversations:[{ session_id:sessionId, kind:'assistant' }] } }
      }), { flag:'wx' })
    } else {
      const { binding, revision } = await config('mcp')
      const workspace = (await ctx.workspaceController.create({ path: env.PANGEA_WORKSPACE_ROOT })).workspace
      const agent = ctx.agents.get(workspace.sessionIds[0]) ?? (await ctx.agents.resume({ resumeSessionId: workspace.sessionIds[0] })).agent
      assert.ok(agent)
      const execute = async (action, build_id = 'bundle-agent') => (await ctx.tools.execute({
        agent, signal:AbortSignal.timeout(10000), calls:[{ type:'tool-call', id:randomUUID(),
          name:'pangea_intranet_build', arguments:JSON.stringify({ action, build_id }) }],
      })).results[0].result
      assert.ok((await execute('list')).value.builds.some(item => item.build_id === 'bundle-agent'))
      assert.equal((await execute('status')).value.state, 'not_started')
      assert.equal((await execute('start')).isError, true)
      assert.equal((await execute('status')).value.state, 'not_started')
      await api({ action:'pipeline-bind', revision, binding:{...binding,allow_agent:true} })
      assert.equal((await execute('start', scope.build_id)).isError, true)
      assert.ok((await execute('list')).value.builds.some(item => item.build_id === 'bundle-agent'))
      assert.equal((await execute('status')).value.state, 'not_started')
      const first = await execute('start')
      assert.equal(first.value?.state, 'queued', first.error?.message)
      assert.equal((await execute('start')).value.job_id, first.value.job_id)
      assert.equal((await execute('status')).value.job_id, first.value.job_id)
      const single = {...scope, build_id:'bundle-agent'}
      const [queued] = (await api({view:'pipeline-jobs'},single)).jobs
      for (let i=0; i<2; i++) await api({ action:'pipeline-refresh', request_id:queued.request_id }, single)
      assert.equal((await execute('status')).value.registered, true)
      nextDelivery('bundle-skill-agent', true)
      await bind('skill')
      const skill = await config('skill')
      await api({ action:'pipeline-bind', revision:skill.revision, binding:{...skill.binding,allow_agent:true} })
      const skillScope = { ...scope, build_id:'bundle-skill-agent' }
      const newRoot = join(env.HOME, '测试 取包位置')
      await api({action:'pipeline-packages-config',auto_fetch:false,directory:newRoot,fetch_timeout_minutes:17})
      const fromSkill = await execute('start', skillScope.build_id)
      assert.equal(fromSkill.value?.state, 'queued', fromSkill.error?.message)
      const [job] = (await api({view:'pipeline-jobs'},skillScope)).jobs
      for (let i=0; i<2; i++) await api({ action:'pipeline-refresh', request_id:job.request_id }, skillScope)
      assert.equal((await execute('status', skillScope.build_id)).value.registered, true)
      const remote = await waitForPackage(job,'remote',skillScope)
      await api({action:'pipeline-package-fetch',id:remote.id},skillScope)
      const manual = await waitForPackage(job,'ready',skillScope)
      const {settings} = await api({view:'pipeline-packages'},skillScope)
      assert.equal(settings.fetch_timeout_minutes,17)
      assert.equal(settings.root,join(newRoot,'instances','workbench','artifacts'))
      assert.equal(settings.inbox,join(newRoot,'inbox'))
      assert.ok(manual.path.startsWith(settings.root + sep))
      const archive = readFileSync(manual.path)
      await api({action:'pipeline-package-delete',id:manual.id},skillScope)
      await waitForPackage(job,'missing',skillScope)
      writeFileSync(join(settings.inbox,'different-name.bin'),archive)
      await api({action:'pipeline-package-scan'},skillScope)
      const dropped = await waitForPackage(job,'ready',skillScope)
      assert.equal(dropped.source,'manual')
      assert.equal(dropped.path,manual.path)
      assert.equal(dropped.package_sha256,manual.package_sha256)
      assert.equal((await api({view:'pipeline-jobs'},skillScope)).jobs.length,1)
      console.log('Inbox matched a renamed manual package by SHA-256 without another build')
      const old = (await api({view:'pipeline-packages',build_id:'bundle-one'})).packages[0]
      assert.equal(old.state,'ready')
      assert.ok(old.path.startsWith(join(env.HOME,'artifacts') + sep))
      console.log('Manual retrieval into a custom directory preserved the earlier package')
      console.log('Discussion reads available, starts denied when disabled or across Runs, submitted once and tracked through registration')
    }
  } finally { await host.stop() }
}
