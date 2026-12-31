// A fresh process per pass, as in the Electron launcher. Processes communicate
// only through the isolated profile and files written by DSH itself.
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { boot } from '../../../native/boot.mjs'
import { browserCookie } from '../../../native/probe.mjs'
import { POLICY, ROUTE } from '../native-extensions.js'

const [, , phase, instance] = process.argv
if (!phase) {
  const name = 'ext-restart-' + randomUUID()
  for (const step of ['create', 'recover', 'removed']) {
    const child = spawnSync(process.execPath, [import.meta.filename, step, name], { stdio: 'inherit', timeout: 35000 })
    assert.equal(child.status, 0, step)
  }
  console.log('Fresh processes restored only the risk mapping and respected removal', name)
} else {
  assert.match(instance, /^ext-restart-[a-f0-9-]{36}$/)
  const host = await boot({ instance, acp: true })
  try {
    const ctx = host.ctx
    const origin = new URL(host.entry).origin
    const cookie = await browserCookie(host.entry)
    let revision
    async function request(input, view = '') {
      const response = await fetch(origin + ROUTE + view, {
        method: input ? 'POST' : 'GET', headers: { cookie, origin, 'content-type': 'application/json' },
        body: input ? JSON.stringify({ revision, ...input }) : undefined,
        signal: AbortSignal.timeout(9000)
      })
      assert.equal(response.status, 200)
      const payload = await response.json()
      revision = payload.revision
      return payload
    }
    const snapshot = async () => {
      for await (const row of ctx.connectors.watchServers(AbortSignal.timeout(5000))) return row
    }
    const name = 'restartmarker'
    const skillName = 'restart-skill'
    const tool = () => ctx.tools.get('mcp__restartmarker__marker')
    if (phase === 'create') {
      await ctx.connectors.saveServer({ name, transport: 'stdio', command: process.execPath,
        args: [import.meta.dirname + '/marker-mcp.mjs'], env: [], cwd: '', headers: [], url: '',
        auth: 'none', token: '', clientId: '', scope: '' }, (await snapshot()).revision)
      await request()
      await request({ action: 'install', text: '---\nname: restart-skill\ndescription: test\n---\nRESTART_MARKER' })
    }
    const policy = ctx.pangeaAcpPolicy
    const risk = 'risk-analysis'
    const riskRun = () => policy.prepareAnalysisExtensions(undefined,{scenario:risk})
    const readBindings = () => request(undefined,'?view=bindings')
    const mapRisk = binding => request({action:'bind-flow',flow:risk,binding},'?view=bindings')
    if (phase === 'removed') {
      assert.deepEqual((await snapshot()).servers, [])
      assert.deepEqual(ctx.settings.describe().find(s => s.ns === POLICY).value.requiredMcp, [])
      const stale = (await readBindings()).bindings[risk]
      assert.ok(stale.dts)
      assert.equal(stale.codehub,'')
      const skipped = await riskRun()
      assert.deepEqual(skipped.selection,[])
      assert.deepEqual(skipped.required,[])
      assert.deepEqual(skipped.roles,{})
      await assert.rejects(policy.prepareAnalysisExtensions([stale.dts],{scenario:risk,required:[stale.dts]}), /必需/)
      assert.equal((await mapRisk(null)).bindings[risk],undefined)
      assert.equal(tool(), undefined)
      assert.equal(await ctx.skills.get(skillName), undefined)
      assert.deepEqual((await policy.prepareAnalysisExtensions()).selection, [])
    } else {
      for (let i = 0; i < 60 && !tool(); i++) await sleep(100)
      assert.equal((await tool().execute({}, { signal: AbortSignal.timeout(3000) })).content[0].text, 'PHASE3_LOCAL_MARKER')
      assert.equal((await ctx.skills.get(skillName)).content, 'RESTART_MARKER')
      const current = await readBindings()
      const entries = current.entries.filter(s => [skillName, name].includes(s.name))
      assert.equal(entries.length, 2)
      const {key,id} = entries.find(row => row.name === name)
      const skill = entries.find(row => row.name === skillName)
      const mapping = {dts:key,codehub:''}
      if (phase === 'create') {
        assert.deepEqual((await riskRun()).selection,[])
        await mapRisk(mapping)
      } else {
        assert.deepEqual(current.bindings[risk],mapping)
      }
      const scoped = await riskRun()
      assert.deepEqual(scoped.selection,[id])
      assert.deepEqual(scoped.required,[])
      assert.deepEqual(scoped.roles,{dts:id})
      assert.equal(policy.analysisMcpServers(scoped)[0].name,name)
      assert.deepEqual((await policy.prepareAnalysisExtensions()).selection,[])
      assert.deepEqual((await policy.prepareAnalysisExtensions(undefined,{scenario:'branch-analysis'})).selection,[])
      const restored = await policy.prepareAnalysisExtensions([id,skill.id],{scenario:'branch-analysis',required:[id]})
      assert.deepEqual(restored.selection,[id,skill.id])
      assert.deepEqual(restored.required,[id])
      if (phase === 'recover') {
        await request({ action: 'disable', id: skill.id })
        await request({ action: 'delete-mcp', id })
        assert.deepEqual(policy.analysisMcpServers(scoped), [])
        assert.throws(() => policy.analysisMcpServers(restored), /必需/)
      }
    }
    console.log(phase, 'verified')
  } finally { await host.stop() }
}
