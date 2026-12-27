// Real local mTLS services and isolated command-line clients. Only the test
// writer is paused, immediately after it persists an actual revoke intent.
import assert from 'node:assert/strict'
import {appendFile,cp,mkdtemp,readFile,writeFile,mkdir,rename} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {request} from 'node:https'
import {spawn,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {pilot,load} from '../shared.mjs'
import {certificateLab} from './fixture.mjs'
import {retirementCheck} from '../../Portal/holds.mjs'
const root=await mkdtemp('/private/tmp/kb-interruption-')
const source=join(root,'knowledge'),base=resolve(pilot,'..')
const tests=[]
const mark=name=>{tests.push(name);console.log('OK',name)}
const reserve=async port=>{
  const s=createServer().listen(port,'127.0.0.1')
  await once(s,'listening')
  return s
}
const free=async s=>new Promise(ok=>s.close(ok))
const slots=await Promise.all([reserve(0),reserve(0)])
const [writer,portal]=slots.map(s=>s.address().port)
const origin='https://127.0.0.1:'+portal
await Promise.all(slots.map(free))
await cp(join(pilot,'tour-library'),source,{recursive:true})
const json=async file=>JSON.parse(await readFile(file,'utf8'))
const {id}=await json(join(source,'team.json'))
const lab=await certificateLab(join(root,'secrets'),source,id,['maintainer','reader','contributor','maintainer'])
await lab.configure(writer)
const file=lab.path('service.json')
const config={...lab.service,port:writer,separateReview:true}
await lab.save('service.json',config)
const args=mode=>[join(base,'Continuity/team-service.mjs'),mode,file,origin]
const flags=['--permission','--allow-fs-read='+base,'--allow-fs-read='+root,'--allow-fs-write='+root,'--allow-net']
const opts={env:{HOME:root,PATH:'',TMPDIR:root,TRIAL_DIR:source,POINT:'pending-revocation'},cwd:root}
const command=(mode='check')=>promisify(execFile)(process.execPath,[...flags,...args(mode)],{...opts,timeout:20000})
const check=JSON.parse((await command()).stdout)
assert.equal(check.status,'checked')
assert.equal(check.roles.maintainer,2)
assert.equal(check.separateReview,true)
for(const n of [writer,portal])await free(await reserve(n))
mark('offline-preflight-no-ports')
await lab.save('service.json',{...config,key:'member1.key'})
await assert.rejects(command(),/证书/)
await lab.save('service.json',config)
const busy=await reserve(writer)
try{await assert.rejects(command('serve'),/协作端口已被占用/)}
finally{await free(busy)}
await free(await reserve(portal))
mark('mismatched-key-and-occupied-port')
const {teamConnection}=await (await load())('knowledge-connection')
const manager=teamConnection(lab.path('member0.json'))
const reader=teamConnection(lab.path('member1.json'))
const auth={ca:await readFile(lab.path('authority.crt')),key:await readFile(lab.path('member1.key')),
  cert:await readFile(lab.path('member1.crt'))}
const read=data=>new Promise((yes,no)=>{
 const q=request(origin+'/read',{...auth,method:'POST',agent:false,timeout:8000,headers:{origin,'sec-fetch-site':'same-origin',
   'x-pangea-view':'1','content-type':'application/json'}},res=>{
   let body=''
   res.on('data',s=>body+=s).on('end',()=>{try{yes({code:res.statusCode,...JSON.parse(body)})}catch(e){no(e)}})
 })
 q.on('error',no).on('timeout',()=>q.destroy(Error('timeout')))
 q.end(JSON.stringify(data))
})
let proc,stopped,error=''
const signal=()=>AbortSignal.timeout(25000)
const message=()=>Promise.race([once(proc.stdout,'data',{signal:signal()}).then(([b])=>String(b)),
  stopped.then(()=>{throw Error('service stopped '+error.slice(-256))})])
async function run(interrupt=false){
 proc=spawn(process.execPath,[...flags,...(interrupt?['--import',join(import.meta.dirname,'interrupt.mjs')]:[]),...args('serve')],
  {...opts,stdio:['ignore','pipe','pipe']})
 stopped=once(proc,'exit')
 proc.stderr.on('data',s=>error+=s)
 assert.equal(JSON.parse(await message()).status,'online')
}
async function stop(which){
 if(!proc||proc.exitCode!==null||proc.signalCode!==null)return
 proc.kill(which)
 const [code,reason]=await stopped
 if(which==='SIGKILL')assert.equal(reason,'SIGKILL')
 else assert.equal(code,0)
}
const state=lab.path('state'),journal=join(state,'operations.jsonl')
try{
 await run()
 const list=await read({})
 assert.equal(list.code,200)
 assert.equal(list.state,'list')
 const {index}=await reader.call('catalog',{})
 const online=[]
 for(const {digest} of index.releases)
   if((await read({digest})).state==='current')online.push(digest)
 assert(online.length>=3)
 const [x,y,z]=online
 await assert.rejects(reader.call('revoke',{digest:x,reason:'无权'}))
 await manager.call('revoke',{digest:x,reason:'试用资料到期'})
 assert.equal((await read({digest:x})).state,'retired')
 await stop('SIGTERM')
 mark('both-listeners-role-check-sigterm')
 await run(true)
 const held=message()
 const reply=manager.call('revoke',{digest:y,reason:'试用资料核对'}).then(()=>true,()=>false)
 assert.match(await held,/HOLD pending-revocation/)
 for(const known of [true,false]){
   const view=await read({digest:y,known})
   assert.equal(view.state,'holding')
   assert(!view.body&&!view.latest&&!view.guide)
 }
 assert.equal((await read({})).total,list.total-2)
 assert.equal((await read({digest:z})).state,'current')
 await stop('SIGKILL')
 assert.equal(await reply,false)
 await assert.rejects(read({digest:y}))
 await assert.rejects(command('serve'),/停用申请/)
 const events=(await readFile(journal,'utf8')).trim().split('\n').map(s=>JSON.parse(s))
 const pending=events.at(-1)
 assert.equal(pending.state,'requested')
 assert.equal(pending.target,y)
 assert.equal((await json(join(source,'catalog.json'))).revoked.some(x=>x.digest===y),false)
 assert.equal(events.filter(x=>x.target===y).length,1)
 mark('real-pending-intent-sigkill-no-auto-restore')
 // Negative journal tests on a separate synthetic copy. Never append outcomes
 // to the captured service audit log.
 const copy=join(root,'synthetic')
 await mkdir(copy)
 const dest=join(copy,'operations.jsonl')
 const poll=retirementCheck(copy)
 assert.equal((await poll()).size,0)
 const add=(event,state)=>appendFile(dest,JSON.stringify({...event,state})+'\n')
 await add(pending,'requested')
 const other={...pending,id:randomUUID()}
 await add(other,'requested')
 assert((await poll()).has(y))
 await add(pending,'refused')
 assert((await poll()).has(y))
 await add(other,'refused')
 assert(!(await poll()).has(y))
 const e={...pending,id:randomUUID()}
 await add(e,'requested')
 await add(e,'completed')
 assert((await poll()).has(y))
 await appendFile(dest,'{"cut":')
 await assert.rejects(poll())
 await assert.rejects(poll())
 await rename(dest,dest+'.old')
 await assert.rejects(poll())
 await writeFile(dest,'')
 await assert.rejects(poll())
 mark('overlap-refusal-truncation-deletion-replacement')
 const bad={...pending,id:randomUUID()}
 await add(pending,'requested')
 await add(bad,'refused')
 await assert.rejects(retirementCheck(copy)())
 mark('wrong-response-cannot-unlock')
}finally{
 await stop('SIGKILL')
 manager.close()
 reader.close()
}
console.log(JSON.stringify({status:'passed',tests}))

