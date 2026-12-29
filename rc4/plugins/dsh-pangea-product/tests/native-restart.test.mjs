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
  console.log('Fresh processes restored MCP / Skill availability and respected removal', name)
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
      return payload.entries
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
    if (phase === 'removed') {
      assert.deepEqual((await snapshot()).servers, [])
      assert.deepEqual(ctx.settings.describe().find(s => s.ns === POLICY).value.requiredMcp, [])
      await assert.rejects(policy.prepareAnalysisExtensions(undefined,{scenario:'branch-analysis'}), /必需.*restartmarker/)
      await request()
      await request({action:'bind-flow',flow:'branch-analysis',binding:null},'?view=bindings')
      assert.equal(tool(), undefined)
      assert.equal(await ctx.skills.get(skillName), undefined)
      assert.deepEqual((await policy.prepareAnalysisExtensions()).selection, [])
    } else {
      for (let i = 0; i < 60 && !tool(); i++) await sleep(100)
      assert.equal((await tool().execute({}, { signal: AbortSignal.timeout(3000) })).content[0].text, 'PHASE3_LOCAL_MARKER')
      assert.equal((await ctx.skills.get(skillName)).content, 'RESTART_MARKER')
      const entries = (await request()).filter(s => [skillName, name].includes(s.name))
      assert.equal(entries.length, 2)
      const scenario = 'branch-analysis'
      if (phase === 'create') {
        const current = await request(undefined,'?view=bindings')
        const service = current.find(row => row.name === name)
        await request({action:'bind-flow',flow:scenario,
          binding:{skills:[], mcp:[service.key], required:[service.key]}},'?view=bindings')
      }
      // A new process must load the persisted override. Unconfigured
      // analysis scenarios continue to inherit the previous defaults.
      const scoped = await policy.prepareAnalysisExtensions(undefined,{scenario})
      assert.deepEqual(scoped.selection, [entries.find(row => row.name === name).id])
      assert.deepEqual(scoped.required, scoped.selection)
      const handle = await policy.prepareAnalysisExtensions()
      assert.equal(handle.selection.length, 2)
      assert.equal(policy.analysisMcpServers(handle)[0].name, name)
      if (phase === 'recover') {
        await request({ action: 'disable', id: entries.find(s => s.name === skillName).id })
        const { id } = entries.find(s => s.name === name)
        await request({ action: 'require', id })
        assert.deepEqual((await policy.prepareAnalysisExtensions()).required, [id])
        await request({ action: 'delete-mcp', id })
        assert.deepEqual(policy.analysisMcpServers(handle), [])
      }
    }
    console.log(phase, 'verified')
  } finally { await host.stop() }
}
