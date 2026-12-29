import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply, POLICY, ROUTE } from '../native-extensions.js'
import { fingerprint } from '../analysis-extensions.js'

function fixture(t) {
  const inherited = { name:'bundled', state:'on', inherited:true, id:'host-row' }
  const failed = { name:'broken', state:'failed', inherited:false, id:'user-row' }
  const list = { available:true, revision:'profile-A', servers:[inherited, failed] }
  const settings = { ns:POLICY, revision:5, value:{requiredMcp:[], sshId:'device-1'} }
  const removed = []
  const connectors = {
    async *watchServers() { yield list },
    async removeServer(id, revision) {
      removed.push([id, revision])
      list.servers = list.servers.filter(row => row.id !== id)
      list.revision = 'profile-B'
    },
  }
  const guard = { refreshForDispatch:async () => {}, reserved:() => false }
  const origin = 'http://localhost'
  let handler
  const ctx = {
    webServer: { register: route => { handler = route.handler }, getOrigin:() => origin },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose) },
    settings: { configure() {}, describe:() => [settings], update:async (ns, patch, revision) => {
      assert.equal(ns, POLICY)
      assert.equal(revision, settings.revision)
      settings.value = {...settings.value, ...patch}
      settings.revision++
    } },
    get: key => key === 'connectors' ? connectors : undefined,
    mcpManager: { list:() => [{name:'liveverify',status:{state:'connected'}}] },
  }
  apply(ctx, guard)
  async function request(input, expected=200) {
    const req = Readable.from(input ? [Buffer.from(JSON.stringify({revision:settings.revision,...input}))] : [])
    Object.assign(req, { url:ROUTE+'?view=mcp', method:input ? 'POST':'GET', headers:{origin,'content-type':'application/json'} })
    let result
    const res = { setHeader() {}, statusCode:200, end(text) {
      assert.doesNotMatch(text, /user-row|private-message|profile-A|profile-B/)
      result = JSON.parse(text)
    } }
    await handler(req,res)
    assert.equal(res.statusCode, expected, JSON.stringify(result))
    return result
  }
  return { ctx, settings, connectors, list, guard, removed, request,
    entry: async () => (await request()).entries.find(row => row.name === failed.name) }
}

test('MCP list deletes failed and unreadable custom rows only, with the native revision checked twice', async t => {
  const { request, list, removed, guard, entry } = fixture(t)
  const action = 'delete-mcp'
  const rows = (await request()).entries
  assert.deepEqual(rows.filter(row => row.deletable).map(row => row.name), ['broken'])
  const {id} = await entry()
  for (const invalid of [undefined, 'liveverify', 'host-row', 'user-row', fingerprint(['mcp-opaque','host-row',list.revision])]) {
    await request({ action, id:invalid }, 409)
  }
  await request({ action, id, revision:4 }, 409)
  await request({ action, id, connectorRevision:'previous' }, 409)
  guard.reserved = name => name === 'broken'
  assert.match((await request({action,id},409)).error, /解除绑定/)
  guard.reserved = () => false
  list.revision = 'changed'
  await request({ action, id }, 409)
  assert.deepEqual(removed, [])
  const after = await request({ action, id:(await entry()).id })
  assert.deepEqual(removed, [['user-row','changed']])
  assert.deepEqual(after.entries.map(row => row.name), ['bundled','liveverify'])
})

test('MCP deletion retains policy on rejection and retries only a conflicting policy patch, not removal', async t => {
  const { ctx, settings, connectors, removed, request, entry } = fixture(t)
  const {id} = await entry()
  const input = {action:'delete-mcp',id}
  settings.value.requiredMcp = ['keep',id]
  const remove = connectors.removeServer
  connectors.removeServer = async () => { throw Error('private-message') }
  await request(input, 502)
  assert.deepEqual(settings.value.requiredMcp,['keep',id])
  connectors.removeServer = async (...args) => { await remove(...args); throw Error('private-message') }
  const update = ctx.settings.update
  ctx.settings.update = async () => {
    settings.revision++
    settings.value.requiredMcp.push('new')
    ctx.settings.update = update
    throw Object.assign(Error('private-message'), {code:'SETTINGS_CONFLICT'})
  }
  assert.match((await request(input, 502)).error, /凭据/)
  assert.deepEqual(removed,[['user-row','profile-A']])
  assert.deepEqual(settings.value, {requiredMcp:['keep','new'], sshId:'device-1'})
})
