// One bounded, lazy memory index per reading service. Nothing is written to
// disk. Only current, verified text is indexed. All viewers share this data,
// never a search string, an individual response or an authorization decision.
import {setTimeout as delay} from 'node:timers/promises'

export function fullText(read,limit=96*1024*1024){
  let job,view,size=0
  const words=new Map()
  function switchTo(next){
    if(next===view)return
    const live=new Set(next.active)
    for(const [id,text] of words)if(!live.has(id)){
      words.delete(id)
      size-=2*text.length
    }
    view=next
    job=null
  }
  async function prepare(active,owner){
    try{
      let cursor=0
      async function fill(){
        while(owner===job&&owner.stage==='loading'&&cursor<active.length){
          const id=active[cursor++]
          if(words.has(id))continue
          const text=(await read(id,view.current(id).head)).toLowerCase()
          if(owner!==job||owner.stage!=='loading')return
          if(size+text.length*2>limit){owner.stage='capacity';return}
          words.set(id,text)
          size+=text.length*2
        }
      }
      await Promise.all(Array.from({length:8},fill))
      if(owner===job&&owner.stage==='loading')owner.stage='ready'
    }catch{owner.stage='unavailable'}
  }
  async function get(snapshot){
    if(view!==snapshot)return
    if(!job||job.stage==='unavailable'){
      job={stage:'loading'}
      job.done=prepare(snapshot.active,job)
    }
    const owner=job
    if(owner.stage==='loading'){
      const controller=new AbortController()
      try{
        await Promise.race([owner.done,delay(220,undefined,{signal:controller.signal})])
      }finally{controller.abort()}
    }
    if(owner!==job||view!==snapshot)return
    const status={stage:owner.stage,done:words.size,total:snapshot.active.length}
    return {status,words:owner.stage==='ready'?words:undefined}
  }
  return {switchTo,get}
}
