import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { startHost } from '../launcher.mjs'
import { isolatedEnvironment, instanceDir } from '../isolation.mjs'
import { browserCookie, readWorkspace } from '../probe.mjs'

const id = () => 'test-' + randomUUID()
const web = '@deepseek-ai/dsh-web-app', base = '@deepseek-ai/dsh-base'
function profile(bundles, patch = '[]') {
  const instance = id()
  const env = isolatedEnvironment(instance)
  const dir=join(env.DSH_HOME,'profiles','web')
  const manifest = {name:'isolated-test', private:true, dependencies:{}, dsh:{profile:{bundles}}}
  writeFileSync(join(dir,'package.json'), JSON.stringify(manifest))
  writeFileSync(join(dir,'cordis.patch.yml'), patch)
  return instance
}

async function createWorkspace(host, path, cookie) {
  const rpcId = randomUUID(), method='workspace/create'
  const response = await fetch(new URL('/api/'+method,host.entry),{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(8000),
    headers:{'Content-Type':'application/json',...cookie?{cookie}:{}},
    body: JSON.stringify({type:'client-request',rpcId,method,payload:{args:{request:{path}}}}),
  })
  if(response.status!==200) return {status:response.status}
  const result = await response.json()
  assert.equal(result.rpcId,rpcId)
  assert.equal(result.result.ok,true)
  return result.result.value
}

test('environment does not inherit secrets or user home, and rejects path escapes',()=>{
  const instance=id()
  const env = isolatedEnvironment(instance)
  assert.notEqual(env.HOME, process.env.HOME)
  assert.equal(env.PANGEA_ACP_RUNTIME_CONFIG,undefined)
  assert.equal(env.DEEPSEEK_API_KEY,undefined)
  assert.equal(env.OPENAI_API_KEY,undefined)
  assert.throws(()=>isolatedEnvironment('../desktop'),/INVALID_INSTANCE/)
  const alias = id()
  symlinkSync(instanceDir(instance),instanceDir(alias))
  assert.throws(()=>isolatedEnvironment(alias),/ISOLATION_PATH/)
})

test('absent template bundle cannot pass readiness',async()=>{
  await assert.rejects(startHost({instance:profile([base])}),/MISSING_BUNDLE/)
})

test('skipped third-party bundle cannot pass readiness',async()=>{
  await assert.rejects(startHost({instance:profile([base,web,'dsh-not-present-in-test'])}),/SKIPPED_BUNDLE/)
})

test('disabled MCP service cannot pass readiness',async()=>{
  await assert.rejects(startHost({instance:profile([base,web],'- id: mcp-manager\n  disabled: true\n')}),/MISSING_SERVICE_mcpManager/)
})

test('disabling authentication is rejected before any entry is handed off',async()=>{
  await assert.rejects(startHost({instance:profile([base,web],'- id: authentication-token\n  disabled: true\n')}),/INVALID_ENTRY/)
})

test('two real DSH processes preserve a workspace, reject bad credentials and enforce one writer', async()=>{
  const instance=id(), work=join(instanceDir(instance),'work')
  const fresh=await startHost({instance})
  let workspaceId
  try{
    assert.equal(fresh.evidence.firstRun,true)
    assert.equal(fresh.evidence.workspaceCount,0)
    assert.equal(fresh.evidence.modelConfigured,false)
    assert.equal(fresh.evidence.deniedStatus,401)
    assert.equal(fresh.evidence.pageStatus,200)
    assert.equal(fresh.evidence.exchangeStatus,302)
    assert.ok(!JSON.stringify(fresh).includes('token='))
    await assert.rejects(startHost({instance}),/INSTANCE_LOCKED/)
    const denied = await createWorkspace(fresh, work)
    assert.equal(denied.status,401)
    const cookie = await browserCookie(fresh.entry)
    const created = await createWorkspace(fresh, work, cookie)
    assert.equal(created.created,true)
    workspaceId=created.workspace.workspaceId
    assert.equal(created.workspace.path,work)
    const repeat = await createWorkspace(fresh,work,cookie)
    assert.equal(repeat.created,false)
    assert.equal(repeat.workspace.workspaceId,workspaceId)
  } finally {
    const result=await fresh.stop()
    assert.equal(result.code,0)
    assert.deepEqual(result.outputBytes,{stdout:0,stderr:0})
  }
  const stored=JSON.parse(readFileSync(join(instanceDir(instance),'dsh','storages','workspace.json'),'utf8'))
  assert.deepEqual(stored.global.workspaceIds,[workspaceId])
  assert.equal(stored.tables.workspaces[workspaceId].path,work)
  const second=await startHost({instance})
  try {
    assert.equal(second.evidence.firstRun,false)
    assert.equal(second.evidence.workspaceCount,1)
    const rows=await readWorkspace(new URL(second.entry).origin, await browserCookie(second.entry))
    assert.equal(rows[0].workspaceId,workspaceId)
    assert.equal(rows[0].path,work)
    assert.deepEqual(rows[0].sessionIds,[])
    const expired=new URL('/connect',second.entry)
    expired.searchParams.set('token',new URL(fresh.entry).searchParams.get('token'))
    const rejection=await fetch(expired,{redirect:'manual'})
    assert.equal(rejection.status,401)
  } finally {assert.equal((await second.stop()).code,0)}
})

test('knowledge belongs to the product instance, including its private ticket directory', async t=>{
  const instance=id()
  const root=instanceDir(instance)
  const keys={PANGEA_KNOWLEDGE_HOME:'/ignored',PANGEA_TEAM_CONNECTION:join(root,'team.json'),
    PANGEA_PRECISION_MODEL:'local/reader',PANGEA_TEAM_SECRET:'unrelated'}
  for (const [key,value] of Object.entries(keys)) {
    const old=process.env[key]
    t.after(()=>{if(old===undefined) delete process.env[key]; else process.env[key]=old})
    process.env[key]=value
  }
  const product=isolatedEnvironment(instance,true)
  assert.equal(product.PANGEA_KNOWLEDGE_HOME,join(root,'knowledge'))
  assert.equal(product.PANGEA_TEAM_CONNECTION,keys.PANGEA_TEAM_CONNECTION)
  assert.equal(product.PANGEA_PRECISION_MODEL,keys.PANGEA_PRECISION_MODEL)
  assert.equal(product.PANGEA_TEAM_SECRET,undefined)
  const plain=isolatedEnvironment(instance,false)
  for(const key in keys) assert.equal(plain[key],undefined)
  const alias=id()
  const other=isolatedEnvironment(alias)
  symlinkSync(root,join(other.HOME,'knowledge'),'junction')
  assert.throws(()=>isolatedEnvironment(alias,true),/ISOLATION_PATH/)
})
