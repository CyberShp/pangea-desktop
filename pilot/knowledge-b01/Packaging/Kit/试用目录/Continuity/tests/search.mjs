import test from 'node:test'
import assert from 'node:assert/strict'
import {cp,mkdtemp,mkdir,readFile,writeFile,appendFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {pilot} from '../shared.mjs'
import {openLibrary,verifiedSearch} from '../../Portal/catalog.mjs'
import {fullText} from '../../Portal/corpus.mjs'
import {build,excerpt} from '../../Portal/queries.mjs'

test('current published article only, no source, no older version, exact excerpt line and literal punctuation',()=>{
  const ready={title:'初始',topic:'组网',category:'硬件与组网',deployment:'集中式',model:'device',version:'1',
    published:'2026-09-07',scope:'s'}
  const releases=[{...ready,digest:'first',revision:1},{...ready,digest:'second',revision:2}]
  const index={releases,revoked:[],sequence:2}
  const view=build(index)
  const bodies=new Map([['first','legacy'],['second','result.+()']])
  assert.deepEqual(view.active,['second'])
  assert.equal(view.list({q:'legacy'},bodies).total,0)
  assert.equal(view.list({q:'result.+()'}).total,0)
  assert.equal(view.list({q:'result.+() 组网'},bodies).rows[0].bodyMatch,true)
  assert.equal(view.list({deployment:'分布式',q:'result.+()'},bodies).total,0)
  assert.equal(view.list({q:'result.*'},bodies).total,0)
  assert.equal(view.list({q:'初始'},bodies).rows[0].bodyMatch,undefined)
  assert.equal(excerpt('# Header\n日志 **RESULT.+()**\n## Details',ready,'组网 result.+()'),'日志 RESULT.+()')
  assert.equal(build(index,new Set(['second'])).list({q:'组网'},bodies).total,0)
  assert.equal(build({...index,revoked:[{digest:'second'}]}).list({q:'组网'},bodies).total,0)
})

test('one cold build per revision, superseded work discarded, new or damaged content never scored as complete',async()=>{
  const snap=(...ids)=>({active:ids,current:id=>({head:{digest:id}})})
  const first=snap('a','b'),second=snap('b','c'),third=snap('c','d')
  const gate=Promise.withResolvers()
  let read=0
  const index=fullText(async id=>{
    read++
    if(id==='a')await gate.promise
    if(id==='d')throw Error()
    return id.toUpperCase()
  })
  index.switchTo(first)
  const pending=index.get(first)
  await new Promise(resolve=>setImmediate(resolve))
  index.switchTo(second)
  gate.resolve()
  assert.equal(await pending,undefined)
  for(const row of await Promise.all(Array.from({length:100},()=>index.get(second)))){
    assert.equal(row.status.stage,'ready')
    assert.deepEqual([...row.words],[['b','b'],['c','c']])
  }
  assert.equal(read,3)
  index.switchTo(third)
  assert.equal((await index.get(third)).status.stage,'unavailable')
  assert.equal(await index.get(second),undefined)
  const small=fullText(async()=>'many',4)
  small.switchTo(third)
  const result=await small.get(third)
  assert.equal(result.status.stage,'capacity')
  assert.equal(result.words,undefined)
})

test('checked body replies survive an update, lose the snippet on an unresolved retirement, and reject cached text after object damage',async()=>{
  const root=await mkdtemp(join(tmpdir(),'kb-full-search-'))
  const source=join(root,'library'),state=join(root,'state')
  await cp(join(pilot,'tour-library'),source,{recursive:true})
  await mkdir(state)
  const teamId=JSON.parse(await readFile(join(source,'team.json'),'utf8')).id
  const page=await openLibrary({source,state,teamId})
  const input={full:true,q:'Xnet 链路对端'}
  const result=await page(input)
  assert.equal(result.fulltext.stage,'ready')
  assert.equal(result.total,1)
  assert.equal(result.rows[0].excerpt,'先列出各节点承担的角色，再分别记录节点接口、链路对端和关联的业务范围。')
  const digest=result.rows[0].digest
  const evt={id:randomUUID(),target:digest,action:'revoke',role:'maintainer',member:'owner'}
  const record=status=>appendFile(join(state,'operations.jsonl'),JSON.stringify({...evt,state:status})+'\n')
  await record('requested')
  assert.equal((await page(input)).total,0)
  assert.equal((await page({digest})).state,'holding')
  await record('refused')
  assert.equal((await page(input)).total,1)
  const object=join(source,'objects',digest+'.json')
  const doc=JSON.parse(await readFile(object,'utf8'))
  await writeFile(object,JSON.stringify({...doc,body:'hidden'}))
  await assert.rejects(page(input),/正文版本校验失败/)
  assert.equal((await page({q:'Xnet'})).total,2)
})

const sampleRow=(digest,title=digest,scope=digest)=>({
  digest,scope,title,revision:1,published:'2026-10-07',category:'硬件与组网',topic:'审查',deployment:'分布式'
})
const sampleView=(sequence,releases,holds=[])=>build({sequence,releases,revoked:[]},new Set(holds))
const bodyIndex=values=>({get:async snapshot=>({
  words:new Map(snapshot.active.map(k=>[k,values[k]])),status:{stage:'ready',total:snapshot.active.length,done:snapshot.active.length}
})})
const input={q:'归档',full:true}
test('publication between lookup and delivery rechecks the newest page, discards pending content and reused digests do not need another read',async()=>{
  const first=['a','b','c'].map(x=>sampleRow(x))
  const a=sampleView(3,first)
  const b=sampleView(4,[...first,sampleRow('new','新版','a'),sampleRow('d')],['b'])
  const data={a:'原归档',b:'待停用归档',c:'稳定归档',new:'更新后归档',d:'追加归档'}
  const seen=[]
  const reader=verifiedSearch({
    sync:async()=>b,corpus:bodyIndex(data),readBody:async key=>{seen.push(key);return data[key]}
  })
  const result=await reader(a,input)
  assert.equal(result.sequence,4)
  assert.equal(result.total,3)
  assert.equal(result.fulltext.stage,'ready')
  assert.deepEqual(result.rows.map(r=>r.excerpt).sort(),[data.c,data.new,data.d].sort())
  assert.deepEqual(seen.sort(),['a','b','c','d','new'])
  assert(!JSON.stringify(result).includes('待停用归档'))
})
test('continuous publication reports pending work using only the latest directory, even across a hold at the same sequence',async()=>{
  const rows=[sampleRow('a'),sampleRow('b','归档操作')]
  const sources={a:'旧归档',b:'目录',c:'新归档',d:'其他内容'}
  const a=sampleView(2,rows)
  const more=[...rows,sampleRow('c'),sampleRow('d','归档指南')]
  const b=sampleView(4,more)
  const c=sampleView(4,more,['b','a'])
  const queue=[b,c]
  const reader=verifiedSearch({sync:async()=>queue.shift()||c,corpus:bodyIndex(sources),readBody:async k=>sources[k]})
  const first=await reader(a,input)
  assert.equal(first.sequence,4)
  assert.deepEqual(first.fulltext,{stage:'loading',refresh:true,done:0,total:2})
  assert.equal(first.total,1)
  assert.deepEqual(first.rows.map(x=>x.digest),['d'])
  assert(!JSON.stringify(first).includes('excerpt'))
  const settled=await reader(c,input)
  assert.equal(settled.fulltext.stage,'ready')
  assert.equal(settled.total,2)
  assert.deepEqual(settled.rows.map(x=>x.digest),['c','d'])
  assert.equal(settled.rows[0].excerpt,'新归档')
})
test('simultaneous readers share pending object I/O only, retain individual excerpts and always check the next read',async()=>{
  const doc=sampleView(1,[sampleRow('a')])
  const text='归档位置\n返回值'
  const gate=Promise.withResolvers()
  let reads=0
  const lookup=verifiedSearch({sync:async()=>doc,corpus:bodyIndex({a:text}),readBody:async()=>{
    if(++reads!==1)throw Error('正文版本校验失败')
    await gate.promise
    return text
  }})
  const results=Promise.all(Array.from({length:100},(_,i)=>lookup(doc,{full:true,q:i%2?'返回':'归档'})))
  await new Promise(ok=>setImmediate(ok))
  assert.equal(reads,1)
  gate.resolve()
  for(const [i,reply] of (await results).entries())assert.equal(reply.rows[0].excerpt,i%2?'返回值':'归档位置')
  await assert.rejects(lookup(doc,input),/正文版本校验失败/)
  await assert.rejects(lookup(doc,input),/正文版本校验失败/)
  assert.equal(reads,3)
})
test('retired index jobs use a new view and audit failures cannot be presented as ordinary loading',async()=>{
  const first=sampleView(1,[sampleRow('stale','归档')])
  const last=sampleView(1,[sampleRow('stale','归档')],['stale'])
  const params={corpus:{get:async()=>undefined},readBody:async()=>assert.fail()}
  const pending=await verifiedSearch({...params,sync:async()=>last})(first,input)
  assert.equal(pending.total,0)
  assert.equal(pending.fulltext.stage,'loading')
  const failed=verifiedSearch({...params,sync:async()=>{throw Error('写入记录损坏')}})
  await assert.rejects(failed(first,input),/写入记录损坏/)
})

