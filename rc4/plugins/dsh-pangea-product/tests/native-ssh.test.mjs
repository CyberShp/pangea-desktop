// Local DSH and stdio discovery only. No SSH connection or tool invocation.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { boot } from '../../../native/boot.mjs'
import { browserCookie } from '../../../native/probe.mjs'
import { ROUTE } from '../native-extensions.js'

const host = await boot({instance:'ssh-'+randomUUID(),acp:true})
try {
  const {ctx} = host
  const {origin} = new URL(host.entry)
  const cookie = await browserCookie(host.entry)
  let revision
  const request = async (input,status=200,caller=origin) => {
    const response = await fetch(origin+ROUTE,{
      method:input?'POST':'GET',headers:{cookie,origin:caller,'content-type':'application/json'},
      body:input && JSON.stringify({revision,...input}),signal:AbortSignal.timeout(8000),
    })
    assert.equal(response.status,status)
    if (status !== 200) return
    const text = await response.text()
    assert.doesNotMatch(text,/PANGEA_SSH|live-verification-mcp|127\.0\.0\.1/)
    const body = JSON.parse(text)
    revision = body.revision
    return body.ssh
  }
  const api = ctx.pangeaAcpPolicy
  const item = {environmentId:'ssh-v2.host.123',environmentUpdatedAt:'2026-11-09T02:03:04.000Z'}
  const empty = {environmentId:'',environmentUpdatedAt:''}
  assert.deepEqual(await request(),empty)
  const select = {action:'select-ssh',...item}
  await request(select,403,'https://denied.invalid')
  await request({...select,command:'disallowed'},409)
  await request({...select,revision:'stale'},409)
  assert.deepEqual(await request(select),item)
  for (const action of ['grant-ssh','revoke-ssh']) await request({action,scope:'analysis',...item},400)
  // The real Companion has no such saved device. No new server may be created.
  assert.deepEqual((await api.prepareAnalysisExtensions()).selection,[])
  let bound,invalid=false
  const mock = ({environmentId,environmentUpdatedAt,isEnabled,scope})=>{
    assert.equal(environmentId,item.environmentId)
    assert.equal(environmentUpdatedAt,item.environmentUpdatedAt)
    assert.ok(isEnabled())
    bound = {isEnabled,scope}
    return {name:'liveverify',transport:'stdio',command:process.execPath,
      args:[invalid?'/untrusted.mjs':fileURLToPath(new URL('live-verification-mcp.mjs',import.meta.resolve('dsh-pangea-companion'))),'--ssh'],
      env:{PANGEA_SSH_URL:'http://127.0.0.1:1',PANGEA_SSH_TOKEN:'1'.repeat(64),PANGEA_SSH_TARGETS:'host'}}
  }
  ctx.on('pangea/ssh-mcp',mock,{prepend:true})
  invalid=true
  assert.deepEqual((await api.prepareAnalysisExtensions()).selection,[])
  invalid=false
  assert.deepEqual((await api.prepareAnalysisExtensions([])).selection,[])
  const handle = await api.prepareAnalysisExtensions()
  assert.equal(handle.selection.length,1)
  assert.equal(bound.scope,'analysis')
  assert.doesNotMatch(JSON.stringify(handle),/PANGEA_SSH|127\.0\.0\.1|ssh-v2/)
  const servers = api.analysisMcpServers(handle,{})
  assert.equal(servers.length,1)
  assert.equal(servers[0].name,'liveverify')
  assert.equal(servers[0].args[1],'--ssh')
  assert.equal(servers[0].env.find(x=>x.name==='PANGEA_SSH_TARGETS').value,'host')
  const prior = bound
  assert.deepEqual(await request({action:'select-ssh',...empty}),empty)
  assert.equal(prior.isEnabled(),false)
  assert.deepEqual(api.analysisMcpServers(handle,{}),[])
  assert.deepEqual(await request(select),item)
  console.log('Selection, stale selectors, command rejection and SSH disconnect passed')

  let discussion = false
  const agent = ctx.agents.list()[0]
  const toolName = 'mcp__liveverify__exec'
  const captures = []
  const leaked = []
  agent.model.select({provider:'local-unavailable',model:'no-real-requests'})
  ctx.on('pangea/is-discussion',id=>id===agent.id && discussion,{prepend:true})
  ctx.on('system-prompt/assemble',(_assembly,context,next)=>{
    if (context.agent !== agent) return next()
    const tool = ctx.tools.get(toolName,agent)
    captures.push(Boolean(tool && context.toolStep.declares(tool)))
    if (ctx.tools.get(toolName) || ctx.tools.get('mcp__liveverify__register_cleanup',agent)) leaked.push(true)
    // Stop before any model request or tool execution.
    throw new Error('local test: stopped after ToolStep.capture')
  },{prepend:true})
  async function turn() {
    await ctx.sessionController.prompt({sessionId:agent.id,mode:'queue',requestId:randomUUID(),
      content:[{type:'text',text:'isolated schema capture'}]},AbortSignal.timeout(12000))
    await agent.whenIdle()
    assert.deepEqual(leaked,[])
    assert.ok(!ctx.tools.get(toolName,agent))
  }
  await turn()
  discussion = true
  await turn()
  assert.deepEqual(captures,[false,true])
  assert.equal(bound.scope,'assistant')
  const other = {...item,environmentId:'ssh-v2.host-array.456'}
  assert.deepEqual(await request({action:'select-ssh',...other}),other)
  assert.equal(bound.isEnabled(),false)
  assert.deepEqual(api.analysisMcpServers(handle,{}),[])
  assert.deepEqual((await api.prepareAnalysisExtensions(handle.selection)).selection,[])
  await request({action:'select-ssh',...empty})
  await turn()
  assert.deepEqual(captures,[false,true,false])
  console.log('Native first-step SSH schema restricted to the discussion, idle unmount and rebind revocation passed')
} finally {
  await host.stop()
}
