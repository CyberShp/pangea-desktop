// Run against the full trial bundle. Uses only disposable localhost identities.
import {once} from 'node:events'
import {promisify} from 'node:util'
import {execFile,spawn} from 'node:child_process'
import {request,Agent} from 'node:https'
import {createServer} from 'node:net'
import {createHash,randomUUID} from 'node:crypto'
import {copyFile,symlink,lstat,readFile,writeFile,mkdtemp,mkdir,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
process.umask(0o077)
const [kit,output]=process.argv.slice(2)
assert(kit&&output,'node initial-100.mjs <full trial folder> <new report.json>')
const pkg=await realpath(kit)
const base=join(pkg,'试用目录')
const {certificateLab}=await import(pathToFileURL(join(base,'Continuity/tests/fixture.mjs')))
const exec=promisify(execFile)
const root=await mkdtemp(join(await realpath(tmpdir()),'joint-team-'))
const path=(...a)=>join(root,...a)
const json=async file=>JSON.parse(await readFile(file,'utf8'))
const cliEnv={HOME:root,LOCALAPPDATA:root,PATH:'',TMPDIR:root,LANG:'en_US.UTF-8'}
const flags=[]
const run=async (name,...args)=>(await exec(process.execPath,[...flags,join(base,name+'.mjs'),...args],
  {cwd:root,env:cliEnv,timeout:45000})).stdout
const parsed=async (...args)=>JSON.parse(await run(...args))
const report={started:new Date().toISOString(),node:process.version,
  payload:createHash('sha256').update(await readFile(join(base,'Pilot/payload.json'))).digest('hex'),steps:[]}
const mark=(event,result)=>{report.steps.push({event,result,at:new Date().toISOString()});console.log(event,JSON.stringify(result))}
const reserve=async()=>{const s=createServer().listen(0,'127.0.0.1');await once(s,'listening');return s}
const free=s=>new Promise(ok=>s.close(ok))
const locks=await Promise.all([reserve(),reserve()])
const [writer,portal]=locks.map(s=>s.address().port)
const origin='https://127.0.0.1:'+portal,adminOrigin='https://127.0.0.1:'+writer
const workspace=path('百人班组 演练')
const source=join(workspace,'runtime/library'),tls=path('local'),config=join(workspace,'runtime/service.json')
const roles=Array.from({length:100},(_,i)=>i<5?'maintainer':i<25?'contributor':'reader')
const ids=roles.map((_,i)=>i)
const admin=(verb,...args)=>parsed('Pilot/admin',verb,config,...args)
const roll=(verb,...args)=>parsed('Continuity/rollout',verb,config,...args)
const check=(...more)=>parsed('Continuity/team-service','check',config,origin,...more)
const live=join(workspace,'runtime/group-01'),round=path('round.json'),incoming=path('incoming')
let server,exit
const publicAgent=new Agent({keepAlive:true,maxSockets:1,maxCachedSessions:0})
async function start(...more){
  server=spawn(process.execPath,[...flags,join(base,'Continuity/team-service.mjs'),'serve',config,origin,...more],
    {cwd:root,env:cliEnv,stdio:['ignore','pipe','pipe']})
  let errors=''
  server.stderr.on('data',chunk=>errors+=String(chunk))
  exit=once(server,'exit')
  const [bytes]=await Promise.race([once(server.stdout,'data',{signal:AbortSignal.timeout(15000)}),
    exit.then(()=>{throw Error('launcher stopped '+errors.slice(-500))})])
  assert.equal(JSON.parse(String(bytes)).status,'online')
}
async function stop(){
  if(server&&server.exitCode===null&&server.signalCode===null){
    server.kill('SIGTERM')
    const [code]=await exit
    assert.equal(code,0)
  }
}
const many=async (action,all=ids)=>Promise.all(all.map(action))
const seat=i=>path('desk-'+i)
const file=i=>join(seat(i),'connection.json')
try{
  await run('Pilot/team','verify')
  const lab=await certificateLab(tls,source,randomUUID(),roles)
  const other=await certificateLab(path('other'),source,randomUUID(),['reader'])
  const defaults={schema:'pangea.setup/1',ref:randomUUID(),display:'百人演练',seats:100,host:'127.0.0.1',listen:'127.0.0.1',collaboration:writer,reading:portal}
  const prepare=async where=>exec(process.execPath,[join(pkg,'开组助手/prepare.mjs'),join(where,'plan.json')],
    {cwd:root,env:{...cliEnv,PATH:process.env.PATH},timeout:90000})
  async function populate(where,settings=defaults,list=ids){
    await mkdir(where)
    const certs=join(where,'public'),keys=join(where,'tls')
    await mkdir(certs)
    await mkdir(keys)
    const table=['member,role,cert',...list.map(i=>'member'+i+','+roles[i]+',member'+i+'.crt')]
    await writeFile(join(where,'staff.csv'),'\ufeff'+table.join('\r\n')+'\r\n')
    await writeFile(join(where,'plan.json'),JSON.stringify(settings))
    for(const [name,f] of Object.entries({'service.pem':'service.crt','client-ca.pem':'authority.crt','server-ca.pem':'authority.crt','service.key':'service.key'}))
      await copyFile(lab.path(f),join(keys,name))
    for(const i of list)await copyFile(lab.path('member'+i+'.crt'),join(certs,'member'+i+'.crt'))
  }
  const denied=[]
  async function refuse(label,overrides,expected,mutate){
    const folder=path('拒绝 '+label)
    const plan={...defaults,seats:4,...overrides}
    await populate(folder,plan,[0,1,5,25])
    if(mutate)await mutate(folder)
    await assert.rejects(prepare(folder),err=>{
      assert.match(err.stderr,expected)
      assert.doesNotMatch(err.stderr,/PRIVATE KEY|BEGIN CERTIFICATE|secret-example/)
      return err.code===1
    })
    await assert.rejects(lstat(join(folder,'runtime')),e=>e.code==='ENOENT')
    denied.push(label)
  }
  await refuse('extra-secret',{secret:'secret-example'},/不要添加/)
  await refuse('wildcard',{listen:'0.0.0.0'},/IPv4/)
  await refuse('mixed-port',{reading:writer},/不同的端口/)
  await refuse('wrong-target',{host:'other.example.invalid'},/证书不匹配/)
  await refuse('url-injection',{host:'127.0.0.1/?id=bad'},/域名/)
  await refuse('wrong-seats',{seats:5},/名册 4 人/)
  await refuse('duplicate',{},/同一张证书/,p=>copyFile(lab.path('member0.crt'),join(p,'public/member25.crt')))
  await refuse('private',{},/不能混入私钥/,p=>copyFile(lab.path('member1.key'),join(p,'public/member1.crt')))
  await refuse('foreign-member',{},/证书用途/,p=>copyFile(other.path('member0.crt'),join(p,'public/member1.crt')))
  await refuse('foreign-service',{},/证书用途/,p=>copyFile(other.path('authority.crt'),join(p,'tls/server-ca.pem')))
  await refuse('wrong-key',{},/私钥与证书/,p=>copyFile(lab.path('member0.key'),join(p,'tls/service.key')))
  await refuse('symbolic',{},/普通文件/,async p=>{
    const dest=join(p,'public/member1.crt')
    await rm(dest)
    await symlink(lab.path('member1.crt'),dest)
  })
  mark('rejected-before-creation',denied)
  await populate(workspace)
  async function issue(target,list){
    const csv=target+'.csv'
    const data=['member,role,cert',...list.map(i=>['member'+i,roles[i],'member'+i+'.crt'].map(x=>'"'+x+'"').join(','))]
    await writeFile(csv,'\ufeff'+data.join('\r\n')+'\r\n')
    return admin('batch',adminOrigin,csv,tls,target)
  }
  const prepared=process.argv[4]==='--browser'
    ? await (await import('./initial-ui.mjs')).wizard({pkg,defaults,workspace,dir:process.argv[5],prepare})
    : await prepare(workspace)
  const issued=JSON.parse(prepared.stdout)
  assert.equal(issued.online,false)
  assert(issued.localOnly)
  assert.equal(issued.expiring,100)
  assert.equal(issued.rehearsal,false)
  assert.deepEqual(issued.roles,{maintainer:5,contributor:20,reader:75})
  assert.deepEqual(await json(join(workspace,'runtime/prepared.json')),issued)
  assert(!/member\d|PRIVATE|CERTIFICATE|\.key|127\.0/.test(prepared.stdout))
  const initial=await readFile(config)
  await assert.rejects(prepare(workspace),e=>e.code===1&&e.stderr.includes('runtime 已存在'))
  assert.deepEqual(initial,await readFile(config))
  mark('prepared-offline-both-ports-reserved',{summary:issued,duplicatePreparationRejected:true})
  assert.equal(issued.issued,100)
  assert.equal((await admin('plan',live)).changes.length,0)
  const ready=await check()
  assert.equal(ready.status,'checked')
  assert.equal(ready.separateReview,true)
  assert.equal(ready.roles.maintainer,5)
  mark('empty-library-csv-preflight',issued.roles)
  await Promise.all(locks.map(free))
  await start()
  const mod=name=>import(pathToFileURL(join(base,'Pilot/app/node_modules/dsh-pangea-companion/src/'+name+'.js')))
  const {TeamKnowledge}=await mod('team-knowledge')
  const {teamConnection}=await mod('knowledge-connection')
  const ca=await readFile(lab.path('authority.crt'))
  const options=await many(async i=>({ca,key:await readFile(lab.path('member'+i+'.key')),cert:await readFile(lab.path('member'+i+'.crt'))}))
  const read=(i,input={},keep=false)=>new Promise((ok,no)=>{
    const q=request(origin+'/read',{...options[i],method:'POST',agent:keep?publicAgent:false,timeout:20000,
      headers:{origin,'sec-fetch-site':'same-origin','x-pangea-view':'1','content-type':'application/json'}},res=>{
      let body=''
      res.on('data',s=>body+=s).on('end',()=>{try{ok({code:res.statusCode,data:JSON.parse(body),same:q.reusedSocket})}catch(err){no(err)}})
    })
    q.on('error',no).on('timeout',()=>q.destroy(Error('timeout')))
    q.end(JSON.stringify(input))
  })
  for(let n=0;n<100;n+=12)await many(async i=>{
    const result=await parsed('Pilot/enroll',join(live,'profiles','account-member'+i),lab.path('member'+i+'.key'),seat(i))
    assert.equal(result.member,'member'+i)
    assert.equal(result.role,roles[i])
    assert.equal(result.ok,true)
  },ids.slice(n,n+12))
  const hubs=ids.map(i=>new TeamKnowledge({connection:file(i),home:path('workspace-'+i)}))
  const clients=ids.map(i=>teamConnection(file(i)))
  mark('installed-personal-profiles',hubs.length)
  const shared='先确认资料适用的范围，再联系当班维护者。'
  async function publish(i,title,body){
    const d=await hubs[i].save({articleId:randomUUID(),category:'特性知识',title,body,topic:'团队上手'})
    const proposalId=await hubs[i].submit({draftId:d.id,etag:d.etag})
    const {etag}=(await hubs[1].overview()).proposals.find(x=>x.id===proposalId)
    const review={proposalId,etag,decision:'publish'}
    if(i===0)await assert.rejects(hubs[0].review(review),/另一位维护者/)
    assert(!(JSON.stringify((await read(89)).data)).includes(title))
    return hubs[1].review(review)
  }
  const guide=await publish(0,'团队上手说明',shared)
  const spare=await publish(7,'问题反馈入口','请联系本组负责人。')
  await assert.rejects(clients[98].call('revoke',{digest:guide.digest,reason:'无权停用'}))
  assert.equal((await read(98,{digest:guide.digest})).data.body,shared)
  mark('separate-review-hidden-drafts-reader-revoke-denied',true)
  await stop()
  await mkdir(incoming)
  await roll('create',guide.digest,round)
  const roundId=(await json(round)).id
  await start(round)
  const at=performance.now()
  const [syncs,views]=await Promise.all([
    many(async i=>{const r=await hubs[i].sync();assert.equal(r.sequence,2);return r.sequence}),
    many(async i=>{
      const result=await read(i,{q:'当班维护者',full:true})
      assert.equal(result.code,200)
      assert.equal(result.data.total,1)
      assert.equal(result.data.rows[0].digest,guide.digest)
      const entry=await read(i,{digest:guide.digest})
      assert.equal(entry.data.body,shared)
      assert.equal(entry.data.checkIn,roundId)
      const item=await read(i,{digest:guide.digest,receipt:roundId})
      assert.equal(item.code,200)
      assert.equal(item.data.receipt.digest,guide.digest)
      await writeFile(join(incoming,i+'.json'),JSON.stringify(item.data.receipt))
      return item.data.receipt.seat
    })
  ])
  assert.equal(new Set(views).size,100)
  mark('simultaneous-writer-sync-and-reader-search-open-receipt',{synchronized:syncs.length,opened:views.length,elapsedMs:Math.round(performance.now()-at)})
  const received=await roll('collect',round,incoming,path('collection'))
  assert.equal(received.expected,100)
  assert.equal(received.opened,100)
  assert.equal(received.attention,0)
  mark('collector',{expected:received.expected,opened:received.opened,attention:received.attention})
  if(process.argv[4]==='--busy'){
    const {activeShift}=await import('./mixed-day.mjs')
    await activeShift({read,hubs,ids,guide,spare,shared,mark})
  }
  const change=path('batch-02')
  await issue(change,ids.slice(0,-1))
  const plan=await admin('plan',change)
  assert.equal(plan.changes.length,1)
  assert.equal(plan.changes[0].member,'member99')
  const before=await read(99,{digest:guide.digest},true)
  assert.equal(before.data.body,shared)
  await admin('apply',change,plan.oldDigest,plan.newDigest)
  const blocked=await read(99,{digest:guide.digest},true)
  assert(blocked.same)
  assert.equal(blocked.code,403)
  assert(!JSON.stringify(blocked.data).includes(shared))
  await assert.rejects(clients[99].call('catalog',{}))
  assert.equal((await read(98,{digest:guide.digest,receipt:roundId})).code,409)
  await assert.rejects(roll('collect',round,incoming,path('stale')),/名册或团队已变化/)
  await assert.rejects(admin('apply',change,plan.oldDigest,plan.newDigest))
  mark('offboard-live-on-both-ports',{reusedSocket:blocked.same,status:blocked.code,oldBatchRejected:true,stalePlanRejected:true})
  await hubs[1].revoke({digest:guide.digest,reason:'演练期结束'})
  const checks=await many(async i=>{
    const first=await read(i,{digest:guide.digest})
    assert.equal(first.data.state,'retired')
    assert(!JSON.stringify(first.data).includes(shared))
    const q=await read(i,{q:'当班维护者',full:true})
    assert.equal(q.data.total,0)
    assert.equal((await read(i,{digest:spare.digest})).data.state,'current')
    return 1
  },ids.slice(0,-1))
  mark('retirement-other-article-still-available',{withheld:checks.length,otherAvailable:checks.length})
  await stop()
  assert.equal((await check()).status,'checked')
  await start()
  assert.equal((await read(0,{digest:guide.digest})).data.state,'retired')
  assert.equal((await read(99,{digest:spare.digest})).code,403)
  assert.equal((await read(74,{digest:spare.digest})).data.state,'current')
  mark('restart-preserves-revocations',true)
  await stop()
  await writeFile(resolve(output),JSON.stringify({...report,completed:new Date().toISOString()},null,2)+'\n',{flag:'wx'})
}finally{
  publicAgent.destroy()
  await stop()
  await Promise.all(locks.filter(x=>x.listening).map(free))
  await rm(root,{recursive:true,force:true})
}
