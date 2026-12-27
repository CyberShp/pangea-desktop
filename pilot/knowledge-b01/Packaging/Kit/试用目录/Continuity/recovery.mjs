#!/usr/bin/env node
// Read a stopped managed service. Never break locks, edit data, infer a decision,
// apply a pending revocation, activate a new service, or copy the private keys.
import {lstat,mkdir,readdir,realpath} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {createReadStream} from 'node:fs'
import {createInterface} from 'node:readline'
import {createHash} from 'node:crypto'
import {join,resolve,dirname,basename} from 'node:path'
import {absolute,bytes,disjoint,ensure,folder,isDigest,load,run,save,sha} from './shared.mjs'

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const temporary=/\.json\.\d+\.[a-f0-9-]{36}\.tmp$/
const same=(a,b)=>ensure(a===b,'内容有变动，请保存现场并重新盘点')
const getStat=file=>lstat(file).catch(err=>{if(err.code!=='ENOENT')throw err;return null})
const names=async dir=>(await readdir(dir)).sort()

// Check the active journal, including requests missing an acknowledgement.
// Report the visible state of each target, never treat an intent as a receipt.
async function journal(file,lookup){
  const stat=await getStat(file)
  if(!stat)return {missing:true,unanswered:[],completed:0,refused:0,unresolved:0}
  ensure(stat.isFile(),'审计记录不是普通文件')
  const requested=new Map(),seen=new Set()
  const hash=createHash('sha256')
  let completed=0,refused=0,size=0
  const stream=createReadStream(file)
  stream.on('data',part=>{size+=part.length;hash.update(part)})
  try{
    for await(const line of createInterface({input:stream,crlfDelay:Infinity})){
      let event
      try{event=JSON.parse(line)}catch{ensure(false,'审计记录有损坏的行，请先保留现场并单独核对')}
      const {id,action,member,role,target,state}=event
      ensure(uuid.test(id)&&['submit','review','revoke'].includes(action)&&typeof target==='string'&&
        (!target||/^[a-f0-9-]{36,64}$/.test(target)),'审计记录格式不完整')
      const key=sha(JSON.stringify([action,target,role,member]))
      if(state==='requested'){
        ensure(!seen.has(id),'审计请求编号重复')
        requested.set(id,{key,action,target})
        seen.add(id)
        continue
      }
      ensure(requested.get(id)?.key===key&&['completed','refused'].includes(state),'审计记录缺少对应的请求')
      requested.delete(id)
      if(state==='refused'){refused++;continue}
      const found=lookup(action,target)
      ensure(found!=='absent'&&(action!=='review'||found!=='pending'),
        '审计有已完成的写入，但当前库缺少对应记录。请核对库和状态目录是否一致')
      completed++
    }
  }finally{stream.destroy()}
  same(stat.size,size)
  const unanswered=Array.from(requested,([id,{action,target}])=>({id,action,target,visible:lookup(action,target)}))
  const unresolved=unanswered.filter(r=>r.action==='revoke'&&r.visible!=='revoked').length
  return {sha256:hash.digest('hex'),completed,refused,unresolved,unanswered}
}

async function settings(path){
  const file=absolute(path)
  const raw=await bytes(file),doc=JSON.parse(raw)
  ensure(doc?.schema===1&&uuid.test(doc.teamId)&&[doc.source,doc.state].every(p=>typeof p==='string'&&p.trim()),
    '请指定受管服务配置文件')
  const [source,state]=await Promise.all([doc.source,doc.state].map(item=>folder(resolve(dirname(file),item))))
  disjoint(source,state)
  return {source,state,teamId:doc.teamId,configDigest:sha(raw)}
}

async function inventory(config,lib,output){
  const {source,state,teamId,configDigest}=await settings(config)
  const {catalog,validPublishedObject,teamIdentity}=await lib('team-knowledge')
  const {knowledgeFileLimit}=await lib('knowledge-scale')
  const team=await teamIdentity(source)
  ensure(team?.id===teamId,'团队编号和现有库不一致')
  const dirs=['objects','inbox']
  for(const name of dirs)await folder(join(source,name))
  const top=await names(source)
  const locked=top.includes('publishing.lock')
  if(locked){
    const lock=join(source,'publishing.lock')
    await folder(lock)
    ensure(!(await names(lock)).length,'写锁不是空目录，请单独保留现场')
  }
  let tempFiles=0,orphans=0,pending=0,rejected=0
  for(const item of top){
    if([...dirs,'publishing.lock','team.json','catalog.json'].includes(item))continue
    ensure((temporary.test(item)||item==='.DS_Store')&&(await lstat(join(source,item))).isFile(),
      '根目录存在未知内容，请人工核对')
    tempFiles++
  }
  const files=[]
  async function record(name,data){
    files.push([name,sha(data)])
    if(output)await save(join(output,name),data)
  }
  const read=name=>bytes(join(source,name),knowledgeFileLimit(name))
  const idBytes=await read('team.json')
  same(JSON.parse(idBytes).id,teamId)
  const raw=await read('catalog.json')
  const index=catalog(JSON.parse(raw))
  const releases=new Map(),published=new Set(),revoked=new Set()
  for(const item of index.releases){
    ensure(!releases.has(item.digest)&&!published.has(item.proposal),'重复发布记录')
    releases.set(item.digest,item);published.add(item.proposal)
  }
  for(const item of index.revoked){
    ensure(!revoked.has(item.digest)&&releases.has(item.digest),'无效的停用记录')
    revoked.add(item.digest)
  }
  const inbox=new Map(),objects=new Set()
  for(const dir of dirs){
    for(const leaf of await names(join(source,dir))){
      const name=dir+'/'+leaf
      if(temporary.test(leaf)||leaf==='.DS_Store'){
        ensure((await lstat(join(source,name))).isFile(),'临时目录项异常')
        tempFiles++
        continue
      }
      const id=leaf.slice(0,-5)
      ensure(leaf.endsWith('.json')&&(dir==='objects'?isDigest(id):uuid.test(id)),'库内文件名不符合预期')
      const buf=await read(name)
      if(dir==='objects'){
        if(!releases.has(id)){orphans++;continue}
        const item=JSON.parse(buf)
        ensure(validPublishedObject(releases.get(id),item)&&Object.keys(item).every(k=>['body','operation','quality'].includes(k)),
          '已发布对象与目录摘要不一致')
        objects.add(id)
      }else{
        const {etag,...doc}=JSON.parse(buf)
        const returned=doc.status==='rejected'
        ensure(doc.id===id&&!['privateInputs','approval','validation'].some(key=>Object.hasOwn(doc,key))&&
          (returned?!etag&&!published.has(id):doc.status==='pending'&&etag===sha(JSON.stringify(doc))),
          '提案或退回记录与摘要不一致')
        if(returned)rejected++
        else if(!published.has(id))pending++
        inbox.set(id,returned?'rejected':'pending')
      }
      await record(name,buf)
    }
  }
  ensure(objects.size===releases.size,'缺少已发布正文')
  // An approved import can legitimately have no historical submission.
  // Preserve that fact, but a journaled submit must have its durable record.
  const withoutOriginal=[...published].filter(id=>!inbox.has(id)).length
  const lookup=(kind,id)=>kind==='revoke'?(revoked.has(id)?'revoked':'absent'):
    kind==='submit'&&!inbox.has(id)?'absent':published.has(id)?'published':inbox.get(id)||'absent'
  const log=await journal(join(state,'operations.jsonl'),lookup)
  if(output)ensure(log.unresolved===0,'有未确认且未生效的停用请求，不得自动恢复服务')
  await record('catalog.json',raw)
  await record('team.json',idBytes)
  const summary={teamId,configDigest,locked,sequence:index.sequence,published:objects.size,revoked:revoked.size,
    pending,rejected,withoutOriginal,orphans,tempFiles,activeLog:log,contentDigest:sha(JSON.stringify(files))}
  return {...summary,planDigest:sha(JSON.stringify(summary))}
}

export async function preflight(config,lib){
  const first=await inventory(config,lib)
  ensure(!first.locked,'存在发布写锁，请确认服务已停并按恢复手册盘点。不要手动删锁')
  ensure(first.activeLog.unresolved===0,'存在未确认且未生效的停用申请。请保留现场并由维护者核对，暂不开通服务')
  const second=await inventory(config,lib)
  same(first.planDigest,second.planDigest)
  return second
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))run(async()=>{
  const [action,config,expected,dest,...rest]=process.argv.slice(2)
  const copying=action==='copy'
  ensure(!rest.length&&config&&(copying?isDigest(expected)&&dest:action==='plan'&&!expected&&!dest),
    '用法 node recovery.mjs plan 服务配置 或 node recovery.mjs copy 服务配置 planDigest 新隔离目录')
  const lib=await load()
  const first=await inventory(config,lib)
  if(!copying){
    const plan=await inventory(config,lib)
    same(first.planDigest,plan.planDigest)
    return {mode:'read-only',...plan}
  }
  same(expected,first.planDigest)
  ensure(first.activeLog.unresolved===0,'停用意图仍未核实，隔离副本不能用作自动恢复。请联系管理员')
  const {source,state}=await settings(config)
  const parent=await folder(dirname(absolute(dest)))
  const root=join(parent,basename(resolve(dest)))
  disjoint(root,source)
  disjoint(root,state)
  await mkdir(root,{mode:0o700})
  const work=await realpath(root)
  disjoint(work,source)
  disjoint(work,state)
  const dir=join(work,'snapshot')
  for(const d of [dir,join(dir,'objects'),join(dir,'inbox')])await mkdir(d,{mode:0o700})
  const copied=await inventory(config,lib,dir)
  same(expected,copied.planDigest)
  same(expected,(await inventory(config,lib)).planDigest)
  const {inspectTeam}=await lib('knowledge-administration')
  const verified=await inspectTeam(dir)
  const copiedHashes=[]
  const {knowledgeFileLimit}=await lib('knowledge-scale')
  for(const area of ['objects','inbox']){
    for(const key of await names(join(dir,area))){
      const name=area+'/'+key
      copiedHashes.push([name,sha(await bytes(join(dir,name),knowledgeFileLimit(name)))])
    }
  }
  for(const name of ['catalog.json','team.json']){
    copiedHashes.push([name,sha(await bytes(join(dir,name),knowledgeFileLimit(name)))])
  }
  same(first.contentDigest,sha(JSON.stringify(copiedHashes)))
  ensure(verified.team.id===first.teamId&&verified.sequence===first.sequence&&!verified.locked&&
    verified.releases===first.published&&verified.revoked===first.revoked&&verified.pending===first.pending&&
    verified.returned===first.rejected,'目标副本核查不一致')
  const incident={mode:'quarantine-only',...first,checksum:verified.checksum}
  await save(join(work,'incident.json'),incident)
  return incident
})
