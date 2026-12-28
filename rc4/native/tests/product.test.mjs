import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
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
  let sessionId, draftId
  const knowledge='/api/pangea-companion/knowledge'
  const draft={action:'save',topic:'回读测试',title:'工作区切换',body:'重新启动后检查这份本机草稿。'}
  const path = '/api/pangea-companion/repositories'
  try {
    const {work,control,request,rpc,origin,cookie,args}=await connect(host)
    assert.equal(work.path,join(home,'work'))
    assert.equal(work.sessionIds.length,1)
    assert.equal((await request(path+args,null,{})).status,401)
    assert.equal((await request(path+args,null,{cookie,origin:'https://example.invalid'})).status,403)
    assert.equal((await control('status',undefined,{origin})).status,403)
    assert.equal((await request(knowledge,null,{})).status,401)
    assert.equal((await request(knowledge,draft,{cookie,origin:'https://example.invalid'})).status,403)
    const overview=await (await request(knowledge+'?compact=1')).json()
    assert.equal(overview.status,'ok',overview.error)
    assert.deepEqual(overview.drafts,[])
    const saved=await (await request(knowledge,draft)).json()
    assert.equal(saved.status,'ok',saved.error)
    draftId=saved.data.id
    assert.ok(draftId)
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
    const denied=await request(knowledge,draft)
    assert.ok(denied.status===400 || denied.status===503)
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
    const reopenedKnowledge=await (await request(knowledge)).json()
    assert.equal(reopenedKnowledge.status,'ok',reopenedKnowledge.error)
    assert.equal(reopenedKnowledge.drafts.length,1)
    assert.equal(reopenedKnowledge.drafts[0].id,draftId)
    assert.equal(reopenedKnowledge.drafts[0].title,draft.title)
    proof.knowledge={saved:true,frozenWrite: true,reopened:true}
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

test('precision grants directly selected external inputs and rejects redirected paths or scripts outside the project', async()=>{
  const { selectPrecisionInputs } = await import('../../../src/main/runtime/precision-selection.ts')
  const { isolatedEnvironment } = await import('../isolation.mjs')
  const { symlink, readdir } = await import('node:fs/promises')
  const {HOME, PANGEA_KNOWLEDGE_HOME:home, PANGEA_WORKSPACE_ROOT:work} = isolatedEnvironment('select-'+randomUUID(),true)
  const project=join(HOME,'external','automation')
  const scripts=join(project,'scripts')
  await mkdir(scripts,{recursive:true})
  const topo=join(HOME,'topo.data')
  await writeFile(topo,'{}')
  const select=(...paths)=>async ()=>paths.shift()
  const out=join(HOME,'outside')
  await mkdir(out)
  await writeFile(join(out,'external.json'),'{}')
  await symlink(out,join(work,'link'),'junction')
  await assert.rejects(selectPrecisionInputs(home,select(project,scripts,topo,join(work,'link','external.json'))),/链接/)
  await assert.rejects(selectPrecisionInputs(home,select(project,out,topo)),/脚本目录/)
  await symlink(out,join(project,'escape'),'junction')
  await assert.rejects(selectPrecisionInputs(home,select(project,join(project,'escape'),topo)),/链接/)
  assert.equal(await selectPrecisionInputs(home,select(project,scripts,topo),async()=>null),null)
  assert.deepEqual(await readdir(join(home,'tickets')),[])
  const choice=await selectPrecisionInputs(home,select(project,scripts,topo),async()=>false)
  assert.equal(choice.project,'automation')
  const ticket=JSON.parse(await readFile(join(home,'tickets',choice.ticket+'.json'),'utf8'))
  assert.equal(ticket.project,project)
  assert.equal(ticket.scripts,'scripts')
  assert.equal(ticket.topo,topo)
  assert.equal(ticket.trustedComparison,false)
  const reference=join(out,'external.json')
  const withRef=await selectPrecisionInputs(home,select(project,scripts,topo,reference),async()=>assert.fail('reference must not run scripts'))
  assert.equal(withRef.validation,'external.json')
  assert.equal(withRef.trustedComparison,false)
})

test('desktop Git profile reaches the real repository API without changing the workbench HOME', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pangea-git-http-'))
  const previous = process.env.PANGEA_RC4_INSTANCE_ROOT
  process.env.PANGEA_RC4_INSTANCE_ROOT = join(root,'instances')
  t.after(async () => {
    if (previous === undefined) delete process.env.PANGEA_RC4_INSTANCE_ROOT
    else process.env.PANGEA_RC4_INSTANCE_ROOT = previous
    await rm(root,{recursive:true,force:true})
  })
  const home = join(root,'用户 home'), seed = join(root,'seed')
  await mkdir(home)
  await mkdir(seed)
  const projectGitProfile = {
    HOME:home, USERPROFILE:home, PATH:process.env.PATH, GIT_CONFIG_NOSYSTEM:'1',
    GIT_SSH_COMMAND:'false', SSH_AUTH_SOCK:'fixture-socket',
  }
  const git = (...args) => execFileSync('git',args,{
    cwd:seed, encoding:'utf8', windowsHide:true,
    env:{...process.env, ...projectGitProfile, GIT_CONFIG_GLOBAL:''},
  }).trim()
  git('init','-q','-b','main')
  await writeFile(join(seed,'app.c'),'int test;\n')
  git('add','app.c')
  git('-c','user.name=Test','-c','user.email=test@example.test','commit','-q','-m','seed')
  const url = 'ssh://git@127.0.0.1:1/fixture.git'
  const config = `[url "${seed.replaceAll('\\','/')}"]\n  insteadOf = ${url}\n`
  await writeFile(join(home,'.gitconfig'),config)
  const host = await startHost({instance:'workbench',acp:true,projectGitProfile})
  try {
    const {request,work,args} = await connect(host)
    assert.equal(work.path,join(instanceDir('workbench'),'work'))
    assert.doesNotMatch(JSON.stringify(host.evidence), /fixture-socket/)
    const repositories = '/api/pangea-companion/repositories'+args
    const branches = await (await request(repositories,{action:'remote-branches',git_url:url})).json()
    assert.equal(branches.status,'ok',branches.error)
    assert.equal(branches.branches[0].name,'main')
    const result = await (await request(repositories,{action:'import',git_url:url,repository_name:'fixture',base_ref:'main'})).json()
    assert.equal(result.status,'ok',result.error)
    assert.equal(result.repository.source.commit,git('rev-parse','HEAD'))
    assert.equal(await readFile(join(home,'.gitconfig'),'utf8'),config)
  } finally { await host.stop() }
})
