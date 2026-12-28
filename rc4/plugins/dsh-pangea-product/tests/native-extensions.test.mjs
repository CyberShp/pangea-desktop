import { boot } from '../../../native/boot.mjs'
import { browserCookie } from '../../../native/probe.mjs'
import { readCatalog, ROUTE } from '../native-extensions.js'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'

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
  const first = await readCatalog(ctx)
  console.log({ initial: first.entries.length, analysisGrants: first.policy.value.analysisGrants.length, instance })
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
  assert.deepEqual((await acp.prepareAnalysisExtensions()).selection, [])
  const grant = id => request({ action: 'grant', id })
  assert.equal(skill.verification, false)
  const verify = action => request({ action, id:skill.id }).then(entries => entries.find(s => s.name === skill.name))
  assert.equal((await verify('allow-live')).verification, true)
  assert.deepEqual((await acp.prepareAnalysisExtensions()).selection, [])
  assert.equal((await verify('deny-live')).verification, false)
  await verify('allow-live')
  await grant(skill.id)
  assert.deepEqual((await acp.prepareAnalysisExtensions([])).selection, [])
  const handle = await acp.prepareAnalysisExtensions()
  assert.deepEqual(handle.selection, [skill.id])
  assert.ok(handle.prompt.includes('p3-marker.md'))
  const disabled = (await request({ action: 'disable', id: skill.id })).find(s => s.name === skill.name)
  assert.equal(disabled.enabled, false)
  assert.equal(await ctx.skills.get(skill.name), undefined)
  const enabled = await request({ action: 'enable', id: disabled.id })
  assert.equal(enabled.find(s => s.name === skill.name).verification, false)
  assert.deepEqual((await acp.prepareAnalysisExtensions(handle.selection)).selection, [])
  console.log('Skill revoked, disabled, re-enabled without inheriting ACP consent')
  await grant(skill.id)
  await request({ ...install, action: 'update', id: skill.id, text: install.text.replace('p3-marker','different') }, origin, 409)
  const updated = await request({ action: 'update', id: skill.id, text: install.text.replace('Native marker', 'Revised marker') })
  assert.notEqual(updated.find(s => s.name === skill.name).id, skill.id)
  assert.equal((await ctx.skills.get(skill.name)).content, 'Revised marker')
  assert.deepEqual((await acp.prepareAnalysisExtensions()).selection, [])
  await request({ action: 'update', id: skill.id, text: install.text }, origin, 409)
  console.log('Skill update loaded changed body, rejected stale and renamed versions, cleared prior approval')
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
  assert.deepEqual(acp.analysisMcpServers(await acp.prepareAnalysisExtensions()), [])
  assert.throws(() => acp.analysisMcpServers({ selection: [mcp.id] }))
  await grant(mcp.id)
  await request({action:'require', id:mcp.id})
  assert.deepEqual((await acp.prepareAnalysisExtensions()).required, [mcp.id])
  await request({action:'optional', id:mcp.id})
  assert.deepEqual((await acp.prepareAnalysisExtensions()).required, [])
  const binding = await acp.prepareAnalysisExtensions()
  assert.deepEqual(acp.analysisMcpServers(binding), [{ name: draft.name, command: draft.command, args: draft.args, env: [] }])
  assert.deepEqual(acp.analysisMcpServers(await acp.prepareAnalysisExtensions([])), [])
  console.log('Connected via DSH Connectors, native tool returned PHASE3_LOCAL_MARKER; grant, forgery and empty recovery checked')
  await ctx.connectors.setServerEnabled(row.id, false, (await snapshot()).revision)
  await waitFor(() => !ctx.tools.get('mcp__localmarker__marker'))
  assert.deepEqual(acp.analysisMcpServers(binding), [])
  await ctx.connectors.setServerEnabled(row.id, true, (await snapshot()).revision)
  await waitFor(() => state()?.state === 'connected')
  const afterRestart = await acp.prepareAnalysisExtensions()
  assert.equal(acp.analysisMcpServers(afterRestart).length, 1)
  const withEnv = { ...draft, env: [{ key: 'MARKER_ONLY', value: 'nondistributable', secret: false }] }
  await ctx.connectors.saveServer(withEnv, (await snapshot()).revision, row.id)
  await waitFor(() => state()?.state === 'connected')
  assert.equal((await request()).find(s => s.name === draft.name).eligible, false)
  assert.deepEqual(acp.analysisMcpServers(binding), [])
  assert.deepEqual(acp.analysisMcpServers(afterRestart), [])
  assert.deepEqual(acp.analysisMcpServers(await acp.prepareAnalysisExtensions(afterRestart.selection)), [])
  await ctx.connectors.removeServer(row.id, (await snapshot()).revision)
  await waitFor(() => !ctx.tools.get('mcp__localmarker__marker'))
  assert.equal((await snapshot()).servers.length, 0)
  console.log('Native MCP disable / re-enable / edit / removal checked. Config change blocks recovery and environment delegation.')
} finally { await host.stop() }
