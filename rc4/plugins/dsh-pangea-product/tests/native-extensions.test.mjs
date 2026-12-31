import { boot } from '../../../native/boot.mjs'
import { browserCookie } from '../../../native/probe.mjs'
import { POLICY, ROUTE } from '../native-extensions.js'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'

const { buildLiveSkillContext } = await import(new URL('./live-skill-context.js', import.meta.resolve('dsh-pangea-companion')))
const verification = () => buildLiveSkillContext({
  dataRoot: process.env.PANGEA_DATA_ROOT, targets: [{ target_key: 'sample', domain: 'p3-marker' }],
})
const instance = 'ext-' + randomUUID()
const host = await boot({ instance, acp: true })
try {
  const ctx = host.ctx
  const { origin } = new URL(host.entry)
  const cookie = await browserCookie(host.entry)
  const request = async (input, caller = origin, expected = 200) => {
    const res = await fetch(origin + ROUTE, {
      method: input ? 'POST' : 'GET', headers: { cookie, origin: caller, 'content-type': 'application/json' },
      body: input ? JSON.stringify({ revision, ...input }) : undefined,
      signal: AbortSignal.timeout(10000)
    })
    const json = res.headers.get('content-type')?.startsWith('application/json') ? await res.json() : await res.text()
    assert.equal(res.status, expected, JSON.stringify(json))
    if (json.revision !== undefined) revision = json.revision
    return json.entries
  }
  let revision
  const locations = await (await fetch(origin + ROUTE + '?view=skills', { headers: {cookie} })).json()
  assert.equal(locations.locations.personal, process.env.PANGEA_LOCAL_SKILLS_ROOT)
  assert.equal(locations.locations.project, process.env.PANGEA_DATA_ROOT)
  await request()
  await request({ action: 'install' }, 'https://foreign.invalid', 403)
  await request({ action: 'install', text: '---\nname: ../escape\ndescription: none\n---\nabc' }, origin, 400)
  const install = { action: 'install', text: '---\nname: p3-marker\ndescription: test\n---\nNative marker' }
  const skill = (await request(install)).find(s => s.name === 'p3-marker')
  assert.equal(skill?.eligible, true)
  assert.equal((await ctx.skills.get(skill.name)).content, 'Native marker')
  await request(install, origin, 409)
  console.log('Skill installed, read via ctx.skills, duplicate and cross-origin rejected')
  const acp = ctx.pangeaAcpPolicy
  assert.ok(!('authorized' in skill) && !('verification' in skill))
  for (const action of ['grant','revoke','allow-live','deny-live']) {
    await request({ action, id: skill.id }, origin, 400)
  }
  assert.deepEqual((await acp.prepareAnalysisExtensions([])).selection, [])
  assert.deepEqual((await acp.prepareAnalysisExtensions()).selection, [])
  const handle = await acp.prepareAnalysisExtensions([skill.id])
  assert.deepEqual(handle.selection, [skill.id])
  assert.ok(handle.prompt.includes('p3-marker.md'))
  assert.match((await verification()).prompt, /Native marker/)
  const disabled = (await request({ action: 'disable', id: skill.id })).find(s => s.name === skill.name)
  assert.equal(disabled.enabled, false)
  assert.equal(await ctx.skills.get(skill.name), undefined)
  assert.deepEqual((await acp.prepareAnalysisExtensions(handle.selection)).selection, [])
  assert.deepEqual((await verification()).targets[0].skills, [])
  const enabled = await request({ action: 'enable', id: disabled.id })
  assert.equal(enabled.find(s => s.name === skill.name).eligible, true)
  assert.deepEqual((await acp.prepareAnalysisExtensions(handle.selection)).selection, [skill.id])
  assert.match((await verification()).prompt, /Native marker/)
  console.log('Skill disable and re-enable reflected in analysis')
  await request({ ...install, action: 'update', id: skill.id, text: install.text.replace('p3-marker','different') }, origin, 409)
  const updated = await request({ action: 'update', id: skill.id, text: install.text.replace('Native marker', 'Revised marker') })
  assert.match((await verification()).prompt, /Revised marker/)
  assert.notEqual(updated.find(s => s.name === skill.name).id, skill.id)
  assert.equal((await ctx.skills.get(skill.name)).content, 'Revised marker')
  const updatedId = updated.find(s => s.name === skill.name).id
  assert.deepEqual((await acp.prepareAnalysisExtensions([updatedId])).selection, [updatedId])
  assert.deepEqual((await acp.prepareAnalysisExtensions(handle.selection)).selection, [])
  await request({ action: 'update', id: skill.id, text: install.text }, origin, 409)
  console.log('Skill update loaded changed body, rejected stale and renamed versions, preserved the original Run snapshot')
  const snapshot = async () => {
    for await (const row of ctx.connectors.watchServers(AbortSignal.timeout(4500))) return row
  }
  const state = () => ctx.mcpManager.list().find(s => s.name === 'localmarker')?.status
  const waitFor = async predicate => {
    for (let i = 0; i < 80; i++) {
      if (predicate()) return
      await sleep(100)
    }
    throw new Error('MCP state ' + state()?.state)
  }
  const draft = { name: 'localmarker', transport: 'stdio', command: process.execPath,
    args: [import.meta.dirname + '/marker-mcp.mjs'], env: [], cwd: '', headers: [], url: '',
    auth: 'none', token: '', clientId: '', scope: '' }
  await ctx.connectors.saveServer(draft, (await snapshot()).revision)
  await waitFor(() => state()?.state === 'connected')
  const row = (await snapshot()).servers.find(s => s.name === draft.name)
  const tool = ctx.tools.get('mcp__localmarker__marker')
  assert.equal((await tool.execute({}, { signal: AbortSignal.timeout(3000) })).content[0].text, 'PHASE3_LOCAL_MARKER')
  const probe = await ctx.mcpManager.probe(draft.name, { signal: AbortSignal.timeout(4000) })
  assert.deepEqual(probe.toolNames, ['marker'])
  assert.equal(probe.closeConfirmed, true)
  const listed = await request()
  assert(!JSON.stringify(listed).includes('marker-mcp.mjs'))
  const mcp = listed.find(s => s.name === draft.name)
  assert.equal(mcp.eligible, true)
  assert.equal(mcp.deletable, true)
  assert.ok(!('connector' in mcp))
  assert.deepEqual(acp.analysisMcpServers(await acp.prepareAnalysisExtensions()), [])
  assert.throws(() => acp.analysisMcpServers({ selection: [mcp.id] }))
  for (const action of ['require','optional']) await request({action, id:mcp.id}, origin, 400)
  assert.deepEqual(ctx.settings.describe().find(s => s.ns === POLICY).value.requiredMcp, [])
  const binding = await acp.prepareAnalysisExtensions([mcp.id])
  assert.deepEqual(acp.analysisMcpServers(binding), [{ name: draft.name, command: draft.command, args: draft.args, env: [] }])
  assert.deepEqual(acp.analysisMcpServers(await acp.prepareAnalysisExtensions([])), [])
  console.log('Connected via DSH Connectors, native tool returned PHASE3_LOCAL_MARKER; historical selection, forgery and empty recovery checked')
  await ctx.connectors.setServerEnabled(row.id, false, (await snapshot()).revision)
  await waitFor(() => !ctx.tools.get('mcp__localmarker__marker'))
  assert.deepEqual(acp.analysisMcpServers(binding), [])
  await ctx.connectors.setServerEnabled(row.id, true, (await snapshot()).revision)
  await waitFor(() => state()?.state === 'connected')
  const afterRestart = await acp.prepareAnalysisExtensions(binding.selection)
  assert.equal(acp.analysisMcpServers(afterRestart).length, 1)
  const withEnv = { ...draft, env: [{ key: 'MARKER_ONLY', value: 'nondistributable', secret: false }] }
  await ctx.connectors.saveServer(withEnv, (await snapshot()).revision, row.id)
  await waitFor(() => state()?.state === 'connected')
  const localOnly = (await request()).find(s => s.name === draft.name)
  assert.equal(localOnly.eligible, false)
  assert.equal(localOnly.deletable, true)
  assert.doesNotMatch(JSON.stringify(localOnly), /nondistributable|MARKER_ONLY|mcp-server-localmarker/)
  await request({action:'delete-mcp', id:mcp.id}, origin, 409)
  await request({action:'delete-mcp', id:localOnly.id, connectorRevision:'stale'}, origin, 409)
  assert.deepEqual(acp.analysisMcpServers(binding), [])
  assert.deepEqual(acp.analysisMcpServers(afterRestart), [])
  assert.deepEqual(acp.analysisMcpServers(await acp.prepareAnalysisExtensions(afterRestart.selection)), [])
  await request({action:'delete-mcp', id:localOnly.id, connectorRevision:(await snapshot()).revision})
  await waitFor(() => !ctx.tools.get('mcp__localmarker__marker'))
  assert.equal((await snapshot()).servers.length, 0)
  await ctx.connectors.saveServer(draft, (await snapshot()).revision)
  await waitFor(() => state()?.state === 'connected')
  const restored = (await request()).find(s => s.name === draft.name)
  const legacy = ctx.settings.describe().find(s => s.ns === POLICY)
  await ctx.settings.update(POLICY, {requiredMcp:[restored.id]}, legacy.revision)
  const requiredBinding = await acp.prepareAnalysisExtensions([restored.id], {required:[restored.id]})
  const config = await snapshot()
  await ctx.connectors.setServerEnabled(config.servers[0].id, false, config.revision)
  await waitFor(() => !ctx.tools.get('mcp__localmarker__marker'))
  const off = (await request()).find(s => s.name === draft.name)
  assert.equal(off.deletable, true)
  assert.ok(!('required' in off))
  assert.equal(off.enabled, false)
  assert.ok(!(await request({action:'delete-mcp', id:off.id})).some(s => s.name === draft.name))
  assert.equal((await snapshot()).servers.length, 0)
  assert.deepEqual(ctx.settings.describe().find(s => s.ns === POLICY).value.requiredMcp, [])
  assert.throws(() => acp.analysisMcpServers(requiredBinding), /必需/)
  await request({action:'delete-mcp', id:off.id}, origin, 409)
  console.log('Native MCP disable / re-enable / edit / removal checked, including stale edits, local-only and required disabled services.')
} finally { await host.stop() }
