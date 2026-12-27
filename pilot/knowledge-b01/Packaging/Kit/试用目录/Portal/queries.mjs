import {spaces,categoryOf} from '../Pilot/app/node_modules/dsh-pangea-companion/src/knowledge-navigation.js'
const check=(ok,msg)=>{if(!ok)throw Error(msg)}
const text=x=>typeof x==='string'&&x.length<=192&&!/[\x00-\x1f\x7f]/u.test(x)
const shapes=['通用','集中式','分布式']
export const small=row=>({
  digest:row.digest,category:categoryOf(row),topic:row.topic,title:row.title,revision:row.revision,
  deployment:row.deployment||'通用',model:row.model||'',version:row.version||'',published:row.published,
})
const limit=12

export function build(index,hidden=new Set()){
  const stopped=new Set(index.revoked.map(row=>row.digest))
  const latest=new Map(),known=new Map()
  for(const row of index.releases){
    latest.set(row.scope,row)
    known.set(row.digest,row)
  }
  const items=[]
  // Never revive an older version when the head has been retired.
  for(const head of latest.values())if(!stopped.has(head.digest)&&!hidden.has(head.digest)){
    const row=small(head)
    check(spaces.includes(row.category)&&shapes.includes(row.deployment),'异常目录分类')
    const words=[row.category,row.topic,row.title,row.deployment,row.model,row.version].join(' ').toLowerCase()
    items.push({row,words})
  }
  items.sort((a,b)=>b.row.published.localeCompare(a.row.published)||a.row.digest.localeCompare(b.row.digest))
  const current=digest=>{
    const old=known.get(digest)
    if(!old)return {state:'missing'}
    const head=latest.get(old.scope)
    if(stopped.has(head.digest))return {state:'retired'}
    if(hidden.has(head.digest)||hidden.has(digest)&&!stopped.has(digest))return {state:'holding'}
    if(head!==old)return {state:stopped.has(digest)?'retired':'replaced',latest:small(head)}
    return {state:'current',head}
  }
  const list=({q='',category='',deployment='',topic='',page=1},corpus)=>{
    check(text(q)&&text(topic)&&(category===''||spaces.includes(category))&&
      (deployment===''||shapes.includes(deployment))&&Number.isSafeInteger(page)&&page>=1&&page<=100000,'查询参数错误')
    const terms=q.toLowerCase().trim().split(/\s+/).filter(Boolean)
    check(terms.length<=20,'请缩短关键词')
    const counts=Object.fromEntries(spaces.map(s=>[s,0]))
    let all=0,total=0
    const hits=[]
    for(const {row,words} of items){
      if(deployment&&row.deployment!==deployment)continue
      const inBody=terms.some(word=>!words.includes(word))
      if(inBody){
        const body=corpus?.get(row.digest)
        if(!body||!terms.every(word=>words.includes(word)||body.includes(word)))continue
      }
      counts[row.category]++
      all++
      if(category&&category!==row.category||topic&&row.topic!==topic)continue
      total++
      hits.push(inBody?{...row,bodyMatch:true}:row)
    }
    const pages=Math.max(1,Math.ceil(total/limit))
    const n=Math.min(page,pages)
    return {state:'list',sequence:index.sequence,total,counts,all,page:n,pages,limit,rows:hits.slice((n-1)*limit,n*limit)}
  }
  return {current,list,sequence:index.sequence,active:items.map(o=>o.row.digest)}
}

// An excerpt is display text only. It is cut from the verified current body
// on this request. Never return the cache or the operation attachment.
export function excerpt(body,row,q){
  const meta=[row.title,row.model,row.topic,row.category,row.version,row.deployment].join(' ').toLowerCase()
  const terms=q.toLowerCase().trim().split(/\s+/).filter(s=>s&&!meta.includes(s))
  for(const line of body.split(/\r?\n/)){
    const raw=line.trim()
    const term=terms.find(t=>raw.toLowerCase().includes(t))
    if(!term)continue
    const plain=raw.replace(/^#{1,6}\s+/,'').replace(/\*\*([^*]+)\*\*|\x60([^\x60]+)\x60/g,'$1$2')
    const text=plain.toLowerCase().includes(term)?plain:raw
    const center=text.toLowerCase().indexOf(term)
    const start=Math.max(0,center-30),end=Math.min(text.length,center+Math.max(term.length,80))
    return (start?'…':'')+text.slice(start,end).toWellFormed()+(end<text.length?'…':'')
  }
  return ''
}
