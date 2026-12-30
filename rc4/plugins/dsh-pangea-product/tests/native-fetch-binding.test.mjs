// Exercise the actual settings and package APIs with two independent Python
// packages, then switch CI to a local stdio peer. All artifacts are fixtures.
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { boot } from '../../../native/boot.mjs'
import { browserCookie } from '../../../native/probe.mjs'

const examples = resolve(import.meta.dirname, '../../../../examples/intranet-build')
const root = await realpath(await mkdtemp(join(tmpdir(), 'native-fetch-')))
const home = join(root, 'test', 'dsh')
const artifacts = join(home, 'pangea-build-state', 'company-build')
const { FaultInjectionService } = await import(new URL('./fault-injection.js', import.meta.resolve('dsh-pangea-companion')))
const cwd = process.cwd()
process.env.PANGEA_RC4_INSTANCE_ROOT = root
let host, service
try {
  await mkdir(artifacts, { recursive: true })
  for (const name of ['company-build', 'company-fetch']) {
    await cp(join(examples, 'skill', name), join(home, 'skills', name), {
      recursive: true, filter: path => name !== 'company-build' || !path.endsWith('fetch.py'),
    })
  }
  await writeFile(join(home, 'skills/company-fetch/platform.json'), JSON.stringify({ artifact_directory: artifacts }))
  host = await boot({ instance: 'test', acp: true })
  const { ctx } = host
  const { origin } = new URL(host.entry)
  const cookie = await browserCookie(host.entry)
  const data = process.env.PANGEA_DATA_ROOT
  const api = async (query, expected = 200) => {
    const url = new URL('/api/pangea-companion/fault-injection', origin)
    const body = { data_root: data, cwd: process.env.PANGEA_WORKSPACE_ROOT, ...query }
    if (query.view) url.search = new URLSearchParams(body)
    const reply = await fetch(url, {
      headers: { origin, cookie, 'content-type': 'application/json' },
      ...(!query.view && { method: 'POST', body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15000),
    })
    const result = await reply.json()
    assert.equal(reply.status, expected, result.error)
    return result
  }
  const config = () => api({ view: 'pipeline-config' })
  const initial = await config()
  assert.equal(initial.fetch_binding.mode, 'follow')
  assert.ok(!initial.providers.some(p => p.name === 'company-fetch'))
  const fetcher = initial.fetch_providers.find(p => p.name === 'company-fetch')
  assert.ok(fetcher?.fetch_only)
  const select = async (mode) => api({ action: 'pipeline-fetch-bind', revision: (await config()).revision,
    fetch_binding: { mode, ...(mode === 'skill' && { provider_id: fetcher.id }) } })
  await select('skill')
  service = new FaultInjectionService()
  const exercise = async (name) => {
    const { revision, providers } = await config()
    const provider = providers.find(p => p.name === name)
    assert.ok(provider && !provider.fetch)
    const binding = { provider_id: provider.id, poll_seconds: 60, timeout_minutes: 5, allow_agent: false,
      tools: Object.fromEntries(provider.tools.map(k => [k.replace(/^build_/, ''), k])) }
    const saved = await api({ action: 'pipeline-bind', revision, binding })
    assert.equal(saved.fetch_binding.provider_id, fetcher.id)
    const item = { run_id: 'run', task_id: name }
    const scope = { ...item, build_id: 'build-' + name }
    const build = { id: scope.build_id, status: 'pushed', created_at: new Date().toISOString(), items: [item],
      repositories: [{ repo_id: 'demo', remote_branch: 'qa/demo', confirmed_tip: 'a'.repeat(40), pushed: true, commit: 'a'.repeat(40) }] }
    await service.saveBuild(await service.buildDirectory(data, build.id), build)
    await service.save(await service.directory(data, item.run_id, name), { id: name, run_id: item.run_id, case_keys: [], status: 'pushed', verification: [] })
    const { job } = await api({ ...scope, action: 'pipeline-start', revision: saved.revision, request_id: '' })
    assert.equal(job.state, 'queued', job.message)
    for (const state of ['running', 'succeeded']) {
      const result = await api({ ...scope, action: 'pipeline-refresh', request_id: job.request_id })
      assert.equal(result.job.state, state, result.job.message)
    }
    const query = () => api({ view: 'pipeline-packages', build_id: build.id })
    let snapshot = await query()
    for (let i = 0; i < 100 && ['queued','downloading','verifying'].includes(snapshot.packages[0]?.state); i++) {
      await sleep(80)
      snapshot = await query()
    }
    const [row] = snapshot.packages
    assert.equal(snapshot.settings.fetch_provider, fetcher.name)
    assert.equal(row?.state, 'ready', row?.message)
    assert.equal(row.provider, provider.name)
    assert.equal(row.request_id, job.request_id)
    assert.deepEqual(await readFile(row.path), await readFile(join(artifacts, row.artifact_ref)))
    return row
  }
  const first = await exercise('company-build')
  const draft = { name: 'build_demo', transport: 'stdio', command: process.env.PANGEA_PYTHON,
    args: ['-I', '-B', join(examples, 'mcp/server.py'), '--state-dir', artifacts],
    env: [], cwd: '', headers: [], url: '', auth: 'none', token: '', clientId: '', scope: '' }
  for await (const snapshot of ctx.connectors.watchServers(AbortSignal.timeout(5000))) {
    await ctx.connectors.saveServer(draft, snapshot.revision)
    break
  }
  for (let i = 0; i < 80 && !ctx.tools.get('mcp__build_demo__build_start'); i++) await sleep(100)
  const second = await exercise(draft.name)
  await select('manual')
  const manual = await api({ view: 'pipeline-packages' })
  assert.equal(manual.settings.can_fetch, false)
  assert.equal(manual.packages.length, 2)
  assert.ok(manual.packages.every(row => !row.can_fetch && row.state === 'ready'))
  assert.equal(manual.packages.find(row => row.id === first.id).path, first.path)
  await api({ action: 'pipeline-package-fetch', id: second.id }, 409)
  await select('follow')
  assert.equal((await api({ view: 'pipeline-packages' })).settings.can_fetch, false)
  console.log('Independent fetch through build-only Skill and MCP, manual mode and fallback passed')
} finally {
  await service?.dispose()
  await host?.stop()
  process.chdir(cwd)
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
