// Actual Desktop registration, binding API, ACP stdio worker and transfer guard.
import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { boot } from '../../../native/boot.mjs'
import { browserCookie } from '../../../native/probe.mjs'
import { ROUTE } from '../native-extensions.js'

const root = await realpath(await mkdtemp(join(tmpdir(),'native-agent-build-')))
const initial = process.cwd()
process.env.PANGEA_RC4_INSTANCE_ROOT = root
delete process.env.PANGEA_LOCAL_SKILLS_ROOT
process.env.PANGEA_ACP_RUNTIME_CONFIG = JSON.stringify({ version:1,providers:{
  'pangea-nga':{command:process.execPath,args:[join(import.meta.dirname,'build-agent-peer.mjs'),root]},
  'pangea-codeagent':{available:false}, 'pangea-opencode':{available:false},
}})
const b64 = value => Buffer.from(value).toString('base64')
const doc = name => '---\nname: '+name+'\ndescription: demo\n---\noffline-marker'
let host
try {
  host = await boot({instance:'test',acp:true})
  const { ctx } = host
  const { origin } = new URL(host.entry)
  const cookie = await browserCookie(host.entry)
  const api = async (path, input, status = 200) => {
    const response = await fetch(origin + path, {
      headers:{origin,cookie,'content-type':'application/json'},
      ...(input && {method:'POST',body:JSON.stringify(input)}),signal:AbortSignal.timeout(15000),
    })
    const value = await response.json()
    assert.equal(response.status,status,value.error)
    return value
  }
  const skills = ROUTE + '?view=skills'
  const scope = {cwd:process.env.PANGEA_WORKSPACE_ROOT,data_root:process.env.PANGEA_DATA_ROOT}
  const url = '/api/pangea-companion/fault-injection'
  const config = () => api(url + '?' + new URLSearchParams({...scope,view:'pipeline-config'}))
  const single = await api(skills,{revision:(await api(skills)).revision,action:'install',text:doc('download-plain')})
  const catalog = await api(skills,{revision:single.revision,action:'install-package',files:[
    {path:'plain-ci/SKILL.md',data:b64(doc('plain-ci'))},
    {path:'plain-ci/data/marker.txt',data:b64('fixture')},
  ]})
  const ci = catalog.entries.find(s => s.name === 'plain-ci')
  const first = await config()
  assert.doesNotMatch(JSON.stringify(first),/offline-marker|marker\.txt|PRIVATE_|\.mjs/)
  const build = first.providers.find(p=>p.name==='plain-ci')
  const fetcher = first.fetch_providers.find(p=>p.name==='download-plain')
  for (const p of [build,fetcher]) {
    assert.equal(p?.execution,'agent',JSON.stringify(first))
    assert.deepEqual(p.agents,[{id:'pangea-nga',label:'NGA'}])
  }
  const execution = {agent_provider:'pangea-nga',execution:'agent'}
  const binding = {provider_id:build.id,agent_provider:'pangea-nga',allow_agent:false,poll_seconds:60,timeout_minutes:15,
    tools:Object.fromEntries(build.tools.map(k=>[k,k]))}
  const bind = async value => api(url,{...scope,action:'pipeline-bind',revision:(await config()).revision,binding:value})
  await api(url,{...scope,action:'pipeline-check',revision:first.revision,binding:{...binding,agent_provider:'pangea-other'}},409)
  assert.equal((await bind(binding)).binding.execution,'agent')
  await api(skills,{action:'disable',id:ci.id,revision:catalog.revision},409)
  const invoke = (action,input,more) => ctx.serial('pangea/build-invoke',{
    ...execution,provider_id:build.id,action,tool:action,input,...more,
  })
  const manifest = {version:1,build_id:'b1',request_id:'req1',repositories:[{repo_id:'r',branch:'topic',commit:'1'.repeat(40)}]}
  await assert.rejects(invoke('start',manifest,{agent:true}),{code:'BUILD_BINDING_MISMATCH'})
  await assert.rejects(invoke('start',manifest,{agent_provider:'pangea-other'}),{code:'BUILD_BINDING_MISMATCH'})
  await assert.rejects(access(join(root,'calls')))
  const ids = {build_id:'b1',request_id:'req1',job_id:'ci-1'}
  assert.deepEqual(await invoke('start',manifest),{...ids,state:'queued'})
  assert.equal((await invoke('status',ids)).state,'succeeded')
  const receipt = await invoke('artifacts',ids)
  assert.deepEqual(receipt.repositories,manifest.repositories)
  const transfer = { ...execution, provider_id:fetcher.id,build_provider_id:build.id,
    input:{...ids,...receipt.artifacts[0],offset:4},target:join(root,'artifact.part') }
  await writeFile(transfer.target,'demo')
  await assert.rejects(ctx.serial('pangea/build-fetch',transfer),{code:'FETCH_BINDING'})
  await api(url,{...scope,action:'pipeline-fetch-bind',revision:(await config()).revision,
    fetch_binding:{mode:'skill',provider_id:fetcher.id,agent_provider:'pangea-nga'}})
  assert.equal((await ctx.serial('pangea/build-fetch',transfer)).complete,true)
  assert.equal(await readFile(transfer.target,'utf8'),'demo-binary')
  await bind({...binding,allow_agent:true})
  assert.equal((await invoke('start',{...manifest,request_id:'req2'},{agent:true})).state,'queued')
  assert.equal((await invoke('cancel',{...ids,request_id:'req2'})).state,'cancelled')
  for (const job_id of ['bad','mismatch']) await assert.rejects(invoke('status',{...ids,job_id}),
    e=>e.code === 'BUILD_AGENT_RECEIPT' && !e.message.includes('PRIVATE_'))
  const calls = async () => (await readFile(join(root,'calls'),'utf8')).trim().split('\n').map(line=>JSON.parse(line))
  const stopped = assert.rejects(invoke('status',{...ids,job_id:'hang'}),{code:'BUILD_BINDING_MISMATCH'})
  for (let i=0; i<300 && (await calls()).length<9; i++) await sleep(25)
  assert.equal((await calls()).length,9)
  await bind(null)
  await stopped
  for (const call of await calls()) await assert.rejects(access(call.cwd))
  console.log('Ordinary folder and Markdown Skills passed real ACP wiring, grants, transfer, invalid responses and revocation')
} finally {
  await host?.stop()
  process.chdir(initial)
  await rm(root,{recursive:true,force:true,maxRetries:3})
}
