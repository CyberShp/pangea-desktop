// Full DSH profile with an actual stdio MCP peer, the native filesystem Skill
// provider and Python. No internal network, account or live build is used.
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { boot } from '../../../native/boot.mjs'
import { browserCookie } from '../../../native/probe.mjs'
import { ROUTE } from '../native-extensions.js'

const examples = resolve(import.meta.dirname, '../../../../examples/intranet-build')
const root = await realpath(await mkdtemp(join(tmpdir(), 'native-build-')))
process.env.PANGEA_RC4_INSTANCE_ROOT = root
const skill = join(root, 'test', 'dsh', 'skills', 'company-build')
const previousCwd = process.cwd()
let host
try {
  await mkdir(skill, { recursive: true })
  await cp(join(examples, 'skill/company-build'), skill, { recursive: true })
  host = await boot({ instance: 'test', acp: true })
  const { ctx } = host
  const origin = new URL(host.entry).origin
  const cookie = await browserCookie(host.entry)
  const config = async change => {
    const url = new URL('/api/pangea-companion/fault-injection', origin)
    const scope = { data_root: process.env.PANGEA_DATA_ROOT, cwd: process.env.PANGEA_WORKSPACE_ROOT }
    if (!change) url.search = new URLSearchParams({ ...scope, view: 'pipeline-config' })
    const response = await fetch(url, {
      headers: { cookie, origin, 'content-type': 'application/json' },
      ...(change && { method: 'POST', body: JSON.stringify({ ...scope, ...change }) }),
      signal: AbortSignal.timeout(10000),
    })
    const value = await response.json()
    assert.equal(response.status, 200, value.error)
    return value
  }
  const providers = async () => (await config()).providers
  let binding
  const bind = async provider => {
    const current = await config()
    const target = provider ? {
      provider_id: provider.id, poll_seconds: 60, timeout_minutes: 120, allow_agent: false,
      tools: Object.fromEntries(provider.tools.map(key => [key.replace(/^build_/, ''), key])),
    } : null
    const request = { revision: current.revision, binding: target }
    if (target) assert.ok((await config({ ...request, action: 'pipeline-check' })).compatible)
    binding = (await config({ ...request, action: 'pipeline-bind' })).binding
  }
  const invoke = (action, input, more) => ctx.serial('pangea/build-invoke', {
    action, tool: binding.tools[action], provider_id: binding.provider_id, input, ...more,
  })
  const input = { version: 1, build_id: 'BUILD-001', request_id: 'request1',
    repositories: [{ repo_id: 'demo', branch: 'personal/test', commit: '1'.repeat(40) }] }
  async function exercise(provider) {
    assert.match(provider.id, /^[a-f0-9]{64}$/)
    await bind(provider)
    await assert.rejects(invoke('start', input, { agent: true }))
    await assert.rejects(invoke('start', input, { tool: binding.tools.cancel }))
    await assert.rejects(invoke('start', { ...input, oversized: 'x'.repeat(256 * 1024) }))
    await assert.rejects(invoke('start', input, { provider_id: '0'.repeat(64) }))
    await assert.rejects(invoke('start', { ...input, parameters: {} }), { code: 'INVALID_BUILD_PARAMETERS' })
    await assert.rejects(invoke('start', { ...input, build_variant: 'debug' }), { code: 'INVALID_BUILD_PARAMETERS' })
    const { state, ...ids } = await invoke('start', input)
    assert.equal(state, 'queued')
    assert.equal((await invoke('start', input)).job_id, ids.job_id)
    await assert.rejects(invoke('start', { ...input, build_id:'BUILD-CONFLICT' }), { code: 'REQUEST_CONFLICT' })
    assert.equal((await invoke('status', ids)).state, 'running')
    if (provider.kind === 'skill') {
      const path = join(skill, 'SKILL.md')
      const text = await readFile(path, 'utf8')
      await writeFile(path, text.replace('自动化构建演示', '自动化构建说明（修订）'))
      assert.equal((await providers()).find(p => p.name === provider.name)?.id, provider.id)
    }
    assert.equal((await invoke('status', ids)).state, 'succeeded')
    const reply = await invoke('artifacts', ids)
    assert.deepEqual(reply.repositories, input.repositories)
    assert.match(reply.artifacts[0].package_sha256, /^[0-9a-f]{64}$/)
    const second = await invoke('start', { ...input, request_id: 'request2' })
    delete second.state
    assert.equal((await invoke('cancel', second)).state, 'cancelled')
  }

  const userSkill = (await providers()).find(item => item.kind === 'skill' && item.name === 'company-build')
  assert.deepEqual(userSkill?.tools, ['start', 'status', 'artifacts', 'cancel'])
  await exercise(userSkill)
  const skillUrl = origin + ROUTE + '?view=skills'
  const skillCatalog = await (await fetch(skillUrl, {headers:{cookie}})).json()
  const bound = skillCatalog.entries.find(row => row.name === userSkill.name)
  assert.equal(bound.removable, true)
  for (const action of ['disable','delete']) {
    const response = await fetch(skillUrl, {
      method:'POST', headers:{cookie,origin,'content-type':'application/json'},
      body:JSON.stringify({action, id:bound.id, revision:skillCatalog.revision}),
    })
    assert.equal(response.status,409)
    assert.match((await response.json()).error,/解除绑定/)
  }
  assert.equal((await config()).binding.provider_id,userSkill.id)
  const helper = join(skill, 'scripts', 'backend.py')
  const body = await readFile(helper)
  await writeFile(helper, Buffer.concat([body, Buffer.from('\n# changed\n')]))
  assert.notEqual((await providers()).find(item => item.kind === 'skill')?.id, userSkill.id)
  await assert.rejects(invoke('start', input))
  await writeFile(helper, body)
  const manifest = join(skill, 'pangea.json')
  const doc = JSON.parse(await readFile(manifest, 'utf8'))
  await writeFile(manifest, JSON.stringify({ ...doc, actions: { ...doc.actions, start: 'scripts/../start.py' } }))
  assert.equal((await providers()).some(item => item.kind === 'skill'), false)
  await writeFile(manifest, JSON.stringify(doc))
  if (process.platform !== 'win32') {
    const link = join(skill, 'scripts', 'linked.py')
    await symlink(helper, link)
    assert.equal((await providers()).some(item => item.kind === 'skill'), false)
    await rm(link)
  }
  const entry = join(skill, 'scripts/start.py')
  const useScript = async script => {
    await writeFile(entry, script)
    const provider = (await providers()).find(item => item.kind === 'skill')
    assert.ok(provider)
    await bind(provider)
  }
  await useScript([
    'import json, os, sys',
    'from backend import ACTIONS',
    'assert ACTIONS[0] == "start" and sys.flags.isolated',
    'assert not set(os.environ).intersection(("PYTHONPATH", "PANGEA_AGENT_ROOT", "DSH_HOME", "PANGEA_DATA_ROOT"))',
    'assert os.path.isdir(os.environ["PANGEA_BUILD_STATE_DIR"])',
    'print(json.dumps({"echo": json.load(sys.stdin)["echo"]}, ensure_ascii=False))',
  ].join('\n'))
  assert.deepEqual(await invoke('start', { echo: '隔离验证' }), { echo: '隔离验证' })
  await useScript('import time; time.sleep(20)')
  const start = Date.now()
  await assert.rejects(invoke('start', input, { signal: AbortSignal.timeout(500) }))
  assert.ok(Date.now() - start < 5000)
  await useScript('import sys; print("PRIVATE_DIAGNOSTIC" * 32768, file=sys.stderr); print("{}")')
  await assert.rejects(invoke('start', input), error => !error.message.includes('PRIVATE_DIAGNOSTIC'))
  console.log('DSH local Skill passed lifecycle, stale dependency, path, isolation, deadline and size checks')

  const snapshot = async () => {
    for await (const row of ctx.connectors.watchServers(AbortSignal.timeout(5000))) return row
  }
  const draft = { name: 'build_demo', transport: 'stdio', command: process.env.PANGEA_PYTHON,
    args: ['-I', '-B', join(examples, 'mcp/server.py'), '--state-dir', join(root, 'demo-state')],
    env: [], cwd: '', headers: [], url: '', auth: 'none', token: '', clientId: '', scope: '' }
  await ctx.connectors.saveServer(draft, (await snapshot()).revision)
  for (let i = 0; i < 80 && !ctx.tools.get('mcp__build_demo__build_start'); i++) await sleep(100)
  const all = await providers()
  const peer = all.find(item => item.kind === 'mcp' && item.name === draft.name)
  assert.deepEqual(peer?.tools, ['build_artifacts', 'build_cancel', 'build_start', 'build_status'])
  assert.doesNotMatch(JSON.stringify(all), /server\.py|state-dir|SKILL\.md|scripts|command|headers/)
  const acp = ctx.pangeaAcpPolicy
  const serversUrl = origin + ROUTE + '?view=mcp'
  const beforeBinding = await (await fetch(serversUrl, {headers:{cookie}})).json()
  const serviceId = beforeBinding.entries.find(row => row.kind === 'mcp' && row.name === draft.name).id
  const restore = () => acp.prepareAnalysisExtensions([serviceId])
  const handle = await restore()
  assert.equal(acp.analysisMcpServers(handle).length, 1)
  const agent = ctx.agents.list()[0]
  const direct = 'mcp__build_demo__build_start'
  assert.ok(ctx.tools.get(direct, agent))
  await exercise(peer)
  assert.equal(ctx.tools.get(direct, agent), undefined)
  assert.ok(ctx.tools.get(direct))
  const catalog = await (await fetch(serversUrl, {headers:{cookie}})).json()
  const boundRow = catalog.entries.find(row => row.kind === 'mcp' && row.name === draft.name)
  assert.equal(boundRow.deletable, true)
  const rejected = await fetch(serversUrl, {
    method:'POST', headers:{cookie,origin,'content-type':'application/json'},
    body:JSON.stringify({action:'delete-mcp', id:boundRow.id, revision:catalog.revision}),
  })
  assert.equal(rejected.status,409)
  assert.match((await rejected.json()).error,/解除绑定/)
  assert.equal((await config()).binding.provider_id,peer.id)
  assert.ok(ctx.tools.get(direct))
  assert.ok(ctx.tools.get('pangea_status', agent))
  const other = { ...draft, name: 'independent', command: process.execPath, args: [join(import.meta.dirname, 'marker-mcp.mjs')] }
  await ctx.connectors.saveServer(other, (await snapshot()).revision)
  const marker = 'mcp__independent__marker'
  for (let i = 0; i < 80 && !ctx.tools.get(marker, agent); i++) await sleep(100)
  assert.ok(ctx.tools.get(marker, agent))
  const unrelated = await ctx.tools.execute({ calls: [{ id: 'call-independent', name: marker,
    arguments: '{}' }], signal: AbortSignal.timeout(5000) })
  assert.equal(unrelated.results[0].result.value.content[0].text, 'PHASE3_LOCAL_MARKER')
  const extras = await snapshot()
  await ctx.connectors.removeServer(extras.servers.find(row => row.name === other.name).id, extras.revision)
  assert.deepEqual(acp.analysisMcpServers(handle), [])
  assert.deepEqual(acp.analysisMcpServers(await restore()), [])
  const execute = () => ctx.tools.execute({ calls: [{ id: 'call-1', name: 'mcp__build_demo__build_start',
    arguments: JSON.stringify(input) }], signal: AbortSignal.timeout(5000) })
  const denied = (await execute()).results[0].result
  assert.equal(denied.isError, true)
  assert.match(denied.error.message, /构建入口/)
  const call = { provider_id: peer.id, action: 'start', tool: 'build_start', input }
  await bind(undefined)
  assert.ok(ctx.tools.get(direct, agent))
  await assert.rejects(ctx.serial('pangea/build-invoke', call))
  assert.equal((await execute()).results[0].result.value.structuredContent.state, 'queued')
  assert.equal(acp.analysisMcpServers(await restore()).length, 1)
  await bind(peer)
  const before = await snapshot()
  const changed = { ...draft, env: [{ key: 'DEMO_VALUE', value: 'PRIVATE_SETTING', secret: false }] }
  await ctx.connectors.saveServer(changed, before.revision, before.servers[0].id)
  for (let i = 0; i < 80 && !ctx.tools.get('mcp__build_demo__build_start'); i++) await sleep(100)
  const replacement = (await providers()).find(item => item.kind === 'mcp')
  assert.ok(replacement && replacement.id !== peer.id)
  assert.doesNotMatch(JSON.stringify(replacement), /PRIVATE_SETTING|DEMO_VALUE/)
  await assert.rejects(invoke('start', input))
  await bind(replacement)
  assert.equal((await invoke('start', input)).state, 'queued')
  const current = await snapshot()
  await ctx.connectors.removeServer(current.servers[0].id, current.revision)
  await assert.rejects(invoke('start', input))
  console.log('DSH MCP passed lifecycle, ordinary dispatch guard, ACP restriction, revocation and removal')
} finally {
  await host?.stop()
  process.chdir(previousCwd)
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
