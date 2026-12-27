// Real CLI and mTLS. Kill only the service started in the throwaway lab.
import {execFile,spawn} from 'node:child_process'
import {once} from 'node:events'
import {join,resolve} from 'node:path'
import {promisify} from 'node:util'
import {appendFile,copyFile,cp,lstat,mkdir,mkdtemp,readFile,readdir,symlink,writeFile} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {certificateLab} from './fixture.mjs'
import {pilot,load,sha} from '../shared.mjs'
import assert from 'node:assert/strict'
const run=promisify(execFile),base=resolve(pilot,'..')
const root=await mkdtemp('/private/tmp/kb-interruption-')
const lib=await load()
const {TeamKnowledge}=await lib('team-knowledge')
const lab=await certificateLab(join(root,'credentials'),'',randomUUID(),['maintainer','contributor','reader'])
const flags=['--permission','--allow-net','--allow-fs-read='+base,'--allow-fs-read='+root,'--allow-fs-write='+root]
const command=(script,...args)=>run(process.execPath,[...flags,script,...args],{
  env:{HOME:root,PATH:'',TMPDIR:root},cwd:root,timeout:30000}).then(r=>JSON.parse(r.stdout))
const team=(...args)=>command(join(pilot,'team.mjs'),...args)
const recover=(...args)=>command(join(base,'Continuity/recovery.mjs'),...args)
const trace=async dir=>{
 const items=[]
 for(const key of (await readdir(dir,{recursive:true})).sort()){
  const path=join(dir,key),st=await lstat(path,{bigint:true})
  assert(!st.isSymbolicLink())
  items.push([key,st.mtimeNs.toString(),st.isFile()?sha(await readFile(path)):'dir'])
 }
 return sha(JSON.stringify(items))
}
const rows=[]
async function drill(action,point,expected){
 const area=join(root,action+'-'+point)
 const source=join(area,'team'),state=join(area,'state'),quarantine=join(area,'case')
 const cfg=lab.path('service.json')
 const keys=[],list=[]
 await mkdir(source,{recursive:true})
 const {id:teamId}=await team('init',source,'协作恢复实验')
 let port=0,job,stop,notified
 const start=async(mode='',directory=source,logs=state)=>{
  await lab.save('service.json',{...lab.service,teamId,source:directory,state:logs,port,separateReview:true})
  const extra=mode?['--import',join(import.meta.dirname,'interrupt.mjs')]:[]
  const p=spawn(process.execPath,[...flags,...extra,join(pilot,'team.mjs'),'serve',cfg],{
   stdio:['ignore','pipe','pipe'],env:{TRIAL_DIR:source,POINT:mode,HOME:area,TMPDIR:area,PATH:''},cwd:area})
  job=p
  let err=''
  job.stderr.on('data',d=>err+=d)
  stop=once(p,'exit')
  const [raw]=await Promise.race([once(p.stdout,'data',{signal:AbortSignal.timeout(15000)}),
   stop.then(()=>{throw Error('unexpected exit '+err.slice(-300))})])
  if(mode)notified=once(p.stdout,'data',{signal:AbortSignal.timeout(15000)}).catch(()=>[null])
  const opened=JSON.parse(raw)
  if(port)assert.equal(opened.port,port)
  port=opened.port
 }
 const halt=async(sig='SIGTERM')=>{
  if(!job)return
  if(job.exitCode===null&&job.signalCode===null)job.kill(sig)
  const [code,signal]=await stop
  job=null
  if(sig==='SIGKILL')assert.equal(signal,'SIGKILL')
  else assert.equal(code,0)
 }
 try{
  await start()
  for(const [k,{member,role}] of lab.members.entries()){
   const file=member+'.json'
   await lab.save(file,{schema:1,teamId,origin:'https://127.0.0.1:'+port,member,role,ca:'authority.crt',cert:member+'.crt',key:member+'.key'})
   keys.push(lab.path(file))
   list.push(new TeamKnowledge({connection:keys[k],home:join(area,'person'+k)}))
  }
  const [reviewer,author,reader]=list
  const save=async title=>{
   const item=await author.save({topic:'服务交接',title,articleId:randomUUID(),body:'核对手工反馈 '+title})
   return {draftId:item.id,etag:item.etag}
  }
  const submit=async input=>author.submit(input)
  const handle=async(id,decision='publish')=>{
    const item=(await reviewer.overview()).proposals.find(r=>r.id===id)
    assert.ok(item)
    return reviewer.review({proposalId:id,etag:item.etag,decision,reason:'需要补充前置条件'})
  }
  const original=await handle(await submit(await save('现有指南')))
  const retired=await handle(await submit(await save('废止指南')))
  await reviewer.revoke({digest:retired.digest,reason:'已经过期'})
  await handle(await submit(await save('退回稿件')),'reject')
  await submit(await save('保留等待'))
  assert.equal((await reader.content(original.digest,true)).body,'核对手工反馈 现有指南')
  const item=await save('变更时中断')
  const id=action==='submit'||action==='revoke'?null:await submit(item)
  await halt()
  await start(point)
  const pending=(action==='submit'?submit(item):action==='revoke'?reviewer.revoke({digest:original.digest,reason:'新停用'}):
   handle(id,action)).then(()=>false,()=>true)
  const [msg]=await notified
  assert.equal(String(msg).trim(),'HOLD '+point)
  await halt('SIGKILL')
  assert(await pending,'client should not have a success receipt')
  const before=await trace(area)
  const plan=await recover('plan',cfg)
  const unfinished=plan.activeLog.unanswered
  assert.equal(unfinished.length,point==='after-log'?0:1)
  assert.equal(plan.locked,point!=='after-log')
  if(unfinished.length)assert.equal(unfinished[0].visible,expected)
  const report={action,point,sourceLock:plan.locked,expected,signal:'SIGKILL',lostReply:true,
    noticed:unfinished[0]?.visible||'acknowledged-in-log',unreferenced:plan.orphans,temp:plan.tempFiles}
  await assert.rejects(recover('copy',cfg,'0'.repeat(64),quarantine))
  await assert.rejects(recover('copy',cfg,plan.planDigest,join(source,'subdirectory')))
  if(action==='revoke'&&expected==='absent'){
    await assert.rejects(recover('copy',cfg,plan.planDigest,quarantine),e=>e.stderr.includes('停用'))
    assert.equal(await trace(area),before)
    report.held=true
  }else{
    const checkpoint=await Promise.all([trace(source),trace(state)])
    const copied=await recover('copy',cfg,plan.planDigest,quarantine)
    assert.equal(copied.mode,'quarantine-only')
    await assert.rejects(recover('copy',cfg,plan.planDigest,quarantine))
    assert.deepEqual(await Promise.all([trace(source),trace(state)]),checkpoint)
    const path=join(area,'fresh')
    const restored=await team('restore',join(quarantine,'snapshot'),path,copied.checksum)
    assert.equal(restored.checksum,copied.checksum)
    assert.equal(restored.returned,action==='reject'&&expected==='rejected'?2:1)
    assert.equal(restored.revoked,action==='revoke'?2:1)
    assert.equal(restored.releases,action==='publish'&&expected==='published'?3:2)
    assert.equal(restored.pending,expected==='pending'||action==='submit'&&expected==='acknowledged'?2:1)
    // Resume the exact member identities against the same port, with a new copy.
    await start('',path,join(area,'next'))
    await assert.rejects(reader.content(retired.digest,true))
    if(action==='revoke')await assert.rejects(reader.content(original.digest,true))
    else assert.equal((await reader.content(original.digest,true)).body,'核对手工反馈 现有指南')
    if(action==='submit'){
      const first=await submit(item)
      assert.equal(await submit(item),first)
      assert.equal((await team('check',path)).pending,2)
    }
    if(expected==='published'||expected==='rejected'){
      const receipt=(await author.overview()).contributions.find(row=>row.id===id||row.draftId===item.draftId)
      assert.equal(receipt?.status,expected)
    }
    const after=await handle(await submit(await save('恢复后投稿')))
    assert.equal((await reader.content(after.digest,true)).body,'核对手工反馈 恢复后投稿')
    await halt()
    assert.deepEqual(await Promise.all([trace(source),trace(state)]),checkpoint)
    report.intact=true
    report.resumed=true
  }
  rows.push(report)
  console.log(JSON.stringify(report))
 }finally{
  list.forEach(h=>h.disconnect())
  if(job)await halt()
 }
}
for(const row of [
 ['submit','before-inbox','absent'],['submit','after-inbox','pending'],['submit','after-log','acknowledged'],
 ['reject','before-inbox','pending'],['reject','after-inbox','rejected'],
 ['publish','before-catalog','pending'],['publish','after-catalog','published'],
 ['revoke','before-catalog','absent'],['revoke','after-catalog','revoked']
])await drill(...row)
console.log(JSON.stringify({status:'passed',total:rows.length,resumed:rows.filter(x=>x.resumed).length,held:rows.filter(x=>x.held).length}))
