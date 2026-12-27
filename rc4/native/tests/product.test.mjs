import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { startHost } from '../launcher.mjs'
import { browserCookie, readWorkspace } from '../probe.mjs'
import { instanceDir, installDir } from '../isolation.mjs'

async function connect(host) {
  const cookie = await browserCookie(host.entry)
  const origin = new URL(host.entry).origin
  const [work] = await readWorkspace(origin, cookie)
  const request = (path, payload, headers = {cookie,origin}) => fetch(new URL(path,origin), {
    redirect:'manual', signal:AbortSignal.timeout(20000),
    headers:{'content-type':'application/json', ...headers},
    method:payload ? 'POST' : 'GET', body:payload ? JSON.stringify(payload) : undefined,
  })
  const control=(action,token,extra={})=>request('/api/pangea-product/update-admission',
    {action,token}, {cookie,'x-pangea-desktop-update':'1',...extra})
  const rpc=(method,requestBody)=>request('/api/'+method, {
    type:'client-request',rpcId:randomUUID(),method,payload:{args:{request:requestBody}},
  },{cookie})
  const args='?'+new URLSearchParams({cwd:work.path,session_id:work.sessionIds[0]})
  return {request,control,rpc,work,origin,cookie,args}
}

test('real Remote and HTTP work stop at the upgrade gate, resume after release and persist across restart', async()=>{
  const instance = 'gate-'+randomUUID()
  const home = instanceDir(instance)
  const host = await startHost({instance,acp:true})
  const proof = {instance}
  let sessionId
  const path = '/api/pangea-companion/repositories'
  try {
    const {work,control,request,rpc,origin,cookie,args}=await connect(host)
    assert.equal(work.path,join(home,'work'))
    assert.equal(work.sessionIds.length,1)
    assert.equal((await request(path+args,null,{})).status,401)
    assert.equal((await request(path+args,null,{cookie,origin:'https://example.invalid'})).status,403)
    assert.equal((await control('status',undefined,{origin})).status,403)
    const before=await (await request(path+args)).json()
    assert.equal(before.onboarding_required,true)
    const source = join(work.path,'source')
    await mkdir(source)
    await writeFile(join(source,'main.py'),'print(42)\n',{flag:'wx'})
    const payload = {action:'import',source_path:source,repository_name:'test-project'}
    const token = randomUUID()
    const freeze = await control('freeze',token)
    assert.equal((await freeze.json()).frozen,true)
    assert.equal((await control('release',randomUUID())).status,400)
    const blocked=await request(path+args,payload)
    assert.equal(blocked.status,503)
    assert.equal((await blocked.json()).code,'PANGEA_UPDATE_FROZEN')
    const reply=await rpc('session/create',{workspaceId:work.workspaceId})
    assert.equal((await reply.json()).result.ok,false)
    assert.deepEqual((await readWorkspace(origin,cookie))[0].sessionIds,work.sessionIds)
    assert.equal((await control('release',token)).status,200)
    assert.equal((await (await request(path+args)).json()).repositories.length,0)
    const loaded=await (await request(path+args,payload)).json()
    assert.equal(loaded.status,'ok',loaded.error)
    const created=await (await rpc('session/create',{workspaceId:work.workspaceId})).json()
    assert.equal(created.result.ok,true)
    sessionId=created.result.value.sessionId
    assert.ok(sessionId && !work.sessionIds.includes(sessionId))
    proof.gate={unauthenticated:401,crossOrigin:403,wrongOwner:400,frozenImport:503,frozenSessionRejected:true,released:true}
  } finally {
    proof.firstExit=await host.stop()
  }
  const second=await startHost({instance,acp:true})
  try {
    const {request,args,work}=await connect(second)
    assert.ok(work.sessionIds.includes(sessionId))
    assert.equal(work.sessionIds.length,2)
    const restored=await (await request(path+args)).json()
    assert.equal(restored.initialized,true)
    assert.equal(restored.repositories.length,1)
    assert.equal(restored.repositories[0].repository_id,'test-project')
    const target=join(work.path,'pangea-data','repositories','test-project','main.py')
    assert.equal(await readFile(target,'utf8'),'print(42)\n')
    const view=await (await request('/api/pangea-companion/workbench'+args)).json()
    assert.equal(view.compatibility.compatible,true)
    assert.equal(view.data_root,join(work.path,'pangea-data'))
    proof.afterRestart={sessions:work.sessionIds.length,sessionPreserved:true,importReadback:true,compatibility:view.compatibility}
  } finally { proof.secondExit=await second.stop() }
  await mkdir(join(installDir,'evidence'),{recursive:true})
  await writeFile(join(installDir,'evidence','product.json'),JSON.stringify(proof,null,2)+'\n')
})
