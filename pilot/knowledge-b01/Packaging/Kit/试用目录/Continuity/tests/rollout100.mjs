// Public installation and command-line tools only, followed by real clicks in separate browser profiles.
import {cp,copyFile,readdir,rename} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href)
import {execFile,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {writeFile,mkdir,mkdtemp,readFile} from 'node:fs/promises'
import {join,dirname,resolve} from 'node:path'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {certificateLab} from './fixture.mjs'
process.umask(0o077)
const run=promisify(execFile),base=resolve(import.meta.dirname,"../..")
const [label]=process.argv.slice(2)
assert(/^[a-z0-9-]+$/.test(label))
const tmp=await mkdtemp('/private/tmp/pangea-cohort-')
const pkg=join(tmp,'Pilot'),source=join(tmp,'library'),screens=join(tmp,'screens')
await mkdir(screens)
console.log(tmp,screens)
for(const dir of ['Pilot','Continuity'])await cp(join(base,dir),join(tmp,dir),{recursive:true})
const report={status:'started',tmp,screens,payload:createHash('sha256').update(await readFile(join(pkg,'payload.json'))).digest('hex'),
 browser:'',issued:0,enrolled:[],opened:[],receipts:[],events:[],errors:[]}
const record=async event=>{
  report.events.push({at:new Date().toISOString(),event})
  console.log(event)
  await writeFile(join(tmp,'results.json'),JSON.stringify(report,null,2))
}
const roles=Array.from({length:100},(_,i)=>i<5?'maintainer':i<25?'contributor':'reader')
const profile=id=>join(tmp,'people','desk '+id)
const env=id=>({HOME:profile(id),LOCALAPPDATA:profile(id),TMPDIR:tmp,PATH:'',LANG:'en_US.UTF-8'})
const flags=['--permission','--allow-net','--allow-fs-read='+tmp,'--allow-fs-write='+tmp]
const cmd=(id,script,...args)=>run(process.execPath,[...flags,join(pkg,script+'.mjs'),...args],{env:env(id),cwd:tmp,timeout:90000}).then(r=>JSON.parse(r.stdout))
const team=(...args)=>cmd(100,'team',...args)
const json=async f=>JSON.parse(await readFile(f))
const roster=id=>'member'+id
let browser,server,stopped
const hide=s=>String(s).replace(/#[0-9a-f]{64}/g,'#…').replace(/x-pangea-\w+[^\n]+/ig,'…')
async function pageOf(id,fn){
 const role=roles[id],job=spawn(process.execPath,[...flags,join(pkg,'workbench.mjs'),'--print'],{cwd:tmp,env:env(id),stdio:['ignore','pipe','pipe']})
 const exited=once(job,'exit')
 let failure=''
 job.stderr.on('data',d=>failure+=d.toString())
 let ctx,page
 try{
  const [raw]=await Promise.race([once(job.stdout,'data',{signal:AbortSignal.timeout(25000)}),exited.then(()=>{throw Error(hide(failure).slice(-280))})])
  const url=String(raw).trim(),origin=new URL(url).origin
  ctx=await browser.newContext({viewport:{width:1090+(id%3)*170,height:830},locale:'zh-CN'})
  page=await ctx.newPage()
  page.setDefaultTimeout(14000)
  page.on('pageerror',e=>report.errors.push(hide(e.message)))
  page.on('request',r=>{
    if(!r.url().startsWith(origin+'/')&&!r.url().startsWith('data:'))report.errors.push('unexpected destination')
  })
  const kb=page.getByTestId('knowledge-workspace')
  const btn=(s,scope=kb)=>scope.getByRole('button',{name:s,exact:typeof s==='string'}).first()
  const click=(s,scope)=>btn(s,scope).click()
  const text=s=>kb.getByText(s,{exact:true}).first().waitFor()
  const shot=async key=>{
    await page.waitForTimeout(145)
    const delta=await kb.locator('.kl-scroll').evaluate(el=>el.scrollWidth-el.clientWidth)
    assert(delta<3)
    await page.screenshot({path:join(screens,key+'-'+id+'.png')})
  }
  const fresh=page.waitForResponse(r=>r.url().includes('/knowledge?')&&!r.url().includes('cached=1'))
  await page.goto(url)
  const summary=await (await fresh).json()
  assert.equal(summary.member,roster(id))
  assert.equal(summary.role,role)
  assert.equal(summary.warning,'')
  assert(!JSON.stringify(summary).includes('privateInputs'))
  await kb.locator('.kl-synced').filter({hasText:'已同步'}).waitFor()
  assert.equal(await btn('知识管理').count(),role==='maintainer'?1:0)
  await fn({page,kb,btn,click,text,shot,summary})
 }catch(error){
  await page?.screenshot({path:join(screens,'failure-'+id+'.png')}).catch(()=>{})
  throw Error('account '+id+' '+hide(error.stack).slice(0,840))
 }finally{
  await ctx?.close()
  if(job.exitCode===null&&job.signalCode===null)job.kill('SIGTERM')
  await exited
 }
}
async function wave(start,end,step,fn){
 for(let at=start;at<end;at+=step){
  const results=await Promise.allSettled(Array.from({length:Math.min(step,end-at)},(_,n)=>fn(at+n)))
  const failed=results.find(x=>x.status==='rejected')
  if(failed)throw failed.reason
  await record('range '+at+'–'+(at+results.length-1))
 }
}
try{

 await mkdir(profile(100),{recursive:true})
 const {team:identity}=await team('restore',join(pkg,'tour-library'),source,(await readFile(join(pkg,'tour.sha256'),'utf8')).trim())
 const lab=await certificateLab(join(tmp,'tls'),source,identity.id,roles)
 await lab.save('service.json',{...lab.service,separateReview:true})
 server=spawn(process.execPath,[...flags,join(pkg,'team.mjs'),'serve',lab.path('service.json')],{env:env(100),cwd:tmp,stdio:['ignore','pipe','pipe']})
 stopped=once(server,'exit')
 let log=''
 server.stderr.on('data',d=>log+=String(d))
 const [first]=await Promise.race([once(server.stdout,'data',{signal:AbortSignal.timeout(25000)}),stopped.then(()=>{throw Error(log.slice(-450))})])
 const {port,started}=JSON.parse(String(first))
 assert(started)
 const members=roles.map((role,i)=>({role,member:roster(i),cert:roster(i)+'.crt'}))
 await lab.save('batch.json',{teamId:identity.id,origin:'https://127.0.0.1:'+port,ca:'authority.crt',members})
 const issue=await cmd(100,'admin','issue',lab.path('batch.json'),join(tmp,'profiles'))
 assert.deepEqual(await json(join(tmp,'profiles/members.json')),await json(lab.path('members.json')))
 assert.equal(issue.issued,100)
 report.issued=100
 await record('issued individual public profiles for 5 + 20 + 75')
 await wave(0,100,10,async i=>{
   await mkdir(profile(i),{recursive:true})
   const sign=await cmd(i,'enroll',join(tmp,'profiles/profiles/account-'+roster(i)),lab.path(roster(i)+'.key'))
   assert.equal(sign.member,roster(i))
   assert.equal(sign.role,roles[i])
   report.enrolled.push(i)
 })
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,
    args:['--disable-background-networking','--no-first-run','--disable-extensions','--disable-sync']})
 report.browser=browser.version()
 const rollout=(...args)=>cmd(100,'../Continuity/rollout',...args)
 const config=lab.path('service.json'),round=join(tmp,'round.json'),receipts=join(tmp,'receipts')
 await mkdir(receipts)
 const [{digest}]=await rollout('list',config,'团队上手')
 report.issue=await rollout('create',config,digest,round)
 assert.equal(report.issue.members,100)
 const before=await team('check',source)
 const guided=async answer=>{
   const id=42
   const dir=join(profile(id),'PANGEA-Team')
   const find=async()=>new Set((await readdir(dir)).filter(name=>name.startsWith('seat-')))
   const already=await find()
   const mac=process.platform==='darwin'
   const launcher=join(tmp,'Continuity',mac?'03-核对团队接入.command':'rollout.mjs')
   const proc=spawn(mac?launcher:process.execPath,mac?[]:[...flags,launcher,'guided'],{
      cwd:tmp,env:env(id),stdio:['pipe','pipe','pipe']})
   const stop=once(proc,'exit')
   let seen='',step=0
   const timer=setTimeout(()=>proc.kill('SIGTERM'),12000)
   proc.stdout.setEncoding('utf8')
   proc.stdout.on('data',chunk=>{
     seen+=chunk
     if(step===0&&seen.includes('管理员下发')){proc.stdin.write('"'+round+'"\n');step++}
     if(step===1&&seen.includes('输入 Y')){proc.stdin.write(answer+'\n');step++}
     if(step===2&&mac&&seen.includes('按回车键')){proc.stdin.end('\n');step++}
   })
   const [code]=await stop
   clearTimeout(timer)
   assert.equal(code,0)
   assert.equal(step,mac?3:2)
   assert(!seen.includes('PRIVATE KEY'))
   const files=Array.from(await find()).filter(file=>!already.has(file))
   if(answer==='Y'){
     assert.equal(files.length,1)
     assert.equal((await json(join(dir,files[0]))).status,'opened')
   }else{
     assert.equal(files.length,0)
     assert(seen.includes('已取消'))
   }
 }
 const status=async(id,expected,where=receipts)=>{
    const seen=await cmd(id,'../Continuity/rollout','seat',round,where)
    assert.equal(seen.status,expected)
    const bytes=await readFile(seen.file,'utf8')
    assert(!/account|member\d|PRIVATE KEY|\/private|https?:|本机独立体验区|\.key|localhost|127\.0\.0/.test(bytes))
    assert.deepEqual(Object.keys(JSON.parse(bytes)),['schema','round','digest','seat','status','checked','checksum'])
    return seen.file
 }
 const witness=async i=>{
   await pageOf(i,async({kb,page,click,text,shot})=>{
    const search=kb.getByRole('searchbox').first()
    await search.fill('第一次使用团队知识库')
    await search.press('Enter')
    const action=kb.getByRole('button',{name:/^第一次使用团队知识库/}).first()
    const recorded=page.waitForResponse(res=>{
      const payload=res.request().postData()
      return res.status()===200&&payload?.includes('"reading-list"')&&payload.includes(digest)
    })
    await action.click()
    await text('找到适用的版本')
    await recorded
    assert.equal(await kb.getAttribute('data-route'),'/guide/'+digest)
    if([0,5,99].includes(i))await shot('seen')
    report.opened.push(i)
   })
   await status(i,'opened')
   report.receipts.push(i)
 }
 const aggregate=async(name,expected=0,inbox=receipts)=>{
   const output=join(tmp,name)
   try{
     const result=await rollout('collect',config,round,inbox,output)
     assert.equal(expected,0)
     return result
   }catch(e){
     if(e.code!==expected)throw e
     return JSON.parse(e.stdout)
   }
 }
 await record('no receipts submitted yet')
 report.empty=await aggregate('empty',2)
 assert.equal(report.empty.missing,100)
 await wave(0,93,5,witness)
 const one=await status(93,'reachable')
 await status(94,'reachable')
 const broken=join(profile(95),'PANGEA-Team','connection.json')
 const prior=await readFile(broken)
 const specimen=JSON.parse(prior)
 await writeFile(broken,JSON.stringify({...specimen,key:'absent-test.key'}))
 await status(95,'connection')
 await writeFile(broken,prior)
 await copyFile(one,join(receipts,'duplicate.json'))
 report.partial=await aggregate('partial',2)
 assert.deepEqual([report.partial.opened,report.partial.online,report.partial.missing,report.partial.stats.duplicates],[93,95,4,1])
 await record('93 opened + 2 connected + 1 connection problem + 4 missing, duplicate ignored')
 await wave(93,100,5,witness)
 report.done=await aggregate('done')
 assert.deepEqual([report.done.opened,report.done.online,report.done.missing,report.done.stats.superseded],[100,100,0,3])
 assert.deepEqual(await team('check',source),before)
 await record('all accounts confirmed the same guide; library unchanged')
 await guided('N')
 await guided('Y')
 await record('guided launcher cancellation and consent')
 const wrong=join(tmp,'wrong')
 await mkdir(wrong)
 const other=join(tmp,'second.json')
 await rollout('create',config,digest,other)
 await cmd(0,'../Continuity/rollout','seat',other,wrong)
 await writeFile(join(wrong,'bad.json'),JSON.stringify({...await json(one),status:'opened'}))
 await writeFile(join(wrong,'broken.json'),'{')
 report.rejected=await aggregate('rejected',2,wrong)
 assert.deepEqual([report.rejected.stats.invalid,report.rejected.stats.unmatched,report.rejected.missing],[2,1,100])
 const target=join(source,'objects',digest+'.json')
 const content=await readFile(target)
 await writeFile(target,JSON.stringify({body:'inconsistent'}))
 await assert.rejects(aggregate('wrong-body'),err=>err.stderr.includes('正文'))
 await writeFile(target,content)
 const current=await readFile(lab.path('members.json'))
 await lab.save('members.json',lab.members.slice(0,-1))
 await assert.rejects(aggregate('moved'),e=>e.stderr.includes('名册'))
 await writeFile(lab.path('members.json'),current)
 const {teamConnection}=await import(pathToFileURL(join(pkg,'app/node_modules/dsh-pangea-companion/src/knowledge-connection.js')).href)
 const admin=teamConnection(join(profile(0),'PANGEA-Team/connection.json'))
 try{await admin.call('revoke',{digest,reason:'更换核对版本'})}finally{admin.close()}
 await status(99,'outdated',wrong)
 await assert.rejects(aggregate('retired'),e=>e.stderr.includes('停用'))
 await record('unmatched, damaged, changed roster and retired guide held')
 assert.deepEqual(report.errors,[])
 report.status='passed'
}catch(error){
 report.status='failed'
 report.failure=hide(error.stack)
 console.error(report.failure.slice(0,1000))
 process.exitCode=1
}finally{
 await browser?.close()
 if(server&&server.exitCode===null&&server.signalCode===null)server.kill('SIGTERM')
 if(stopped)await stopped
 await record(report.status)
}
