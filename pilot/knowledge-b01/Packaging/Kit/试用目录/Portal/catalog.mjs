// The only shared state here is the already published catalogue. No inbox,
// drafts, validation inputs, command handlers or live-operation endpoints.
import {join,relative,isAbsolute,sep} from 'node:path'
import {mkdir,readFile,realpath,lstat} from 'node:fs/promises'
import {TeamKnowledge,teamIdentity,validPublishedObject} from '../Pilot/app/node_modules/dsh-pangea-companion/src/team-knowledge.js'
import {retirementCheck} from './holds.mjs'
import {fullText} from './corpus.mjs'
import {build,small,excerpt} from './queries.mjs'
import {knowledgeFileLimit} from '../Pilot/app/node_modules/dsh-pangea-companion/src/knowledge-scale.js'

const check=(ok,msg)=>{if(!ok)throw Error(msg)}
const separate=(a,b)=>{
  const name=relative(a,b)
  return isAbsolute(name)||name==='..'||name.startsWith('..'+sep)
}
export async function openLibrary({source,state,teamId}){
  const team=await teamIdentity(source)
  check(team?.id===teamId,'团队编号不匹配')
  const root=await realpath(source)
  // The service state directory must already be provisioned by the operator.
  check((await lstat(state)).isDirectory()&&separate(root,await realpath(state)),'请选择库外的服务状态目录')
  const home=join(await realpath(state),'reading-portal')
  await mkdir(home,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e})
  check((await lstat(home)).isDirectory()&&await realpath(home)===home&&separate(home,root),'阅读服务状态路径错误')
  const hub=new TeamKnowledge({source:root,home,teamId,role:'reader',requireTerminal:true,requireVerifiedGuides:true})
  check(!hub.local&&hub.role==='reader','阅读身份无效')
  async function readBody(digest,head){
    check(head&&head.digest===digest,'当前版本不可读')
    const name=join(root,'objects',digest+'.json')
    const info=await lstat(name)
    const max=knowledgeFileLimit('object')
    check(info.isFile()&&info.size<=max&&await realpath(name)===name,'正文文件不可用')
    const bytes=await readFile(name)
    check(bytes.length<=max,'正文过大')
    const item=JSON.parse(bytes.toString('utf8'))
    check(validPublishedObject(head,item)&&item.body.length<=20000,'正文版本校验失败')
    return item.body
  }
  const corpus=fullText(readBody)
  const retirement=retirementCheck(state)
  let pending,previous,view,lastBlocked
  const load=async()=>{
    const index=await hub.sync()
    const blocked=await retirement()
    if(index!==previous||blocked!==lastBlocked){
      view=build(index,blocked)
      corpus.switchTo(view)
      lastBlocked=blocked
      previous=index
    }
    return view
  }
  const sync=()=>pending??=load().finally(()=>{pending=null})
  const search=verifiedSearch({sync,corpus,readBody})
  await sync()
  const read=async input=>{
    const current=await sync()
    if(!input.digest){
      if(!input.full||!input.q?.trim())return {name:team.name,...current.list(input)}
      return {name:team.name,...await search(current,input)}
    }
    const {state:status,head,latest}=current.current(input.digest)
    if(status!=='current')return {name:team.name,state:status,latest,sequence:current.sequence}
    const body=await readBody(input.digest,head)
    const after=await sync()
    const final=after.current(input.digest)
    if(final.state!=='current')return {name:team.name,state:final.state,latest:final.latest,sequence:after.sequence}
    if(input.known===true)return {name:team.name,state:'same',sequence:after.sequence}
    return {name:team.name,state:'current',sequence:after.sequence,guide:small(head),body}
  }
  read.current=async digest=>(await sync()).current(digest).head
  return read
}

// An unrelated publication can arrive while excerpts are being verified.
// Use the most recent visible catalogue for rows, page boundaries and counts.
// Only simultaneous file reads in the exact same view share work. No result,
// query, identity or authorization decision is cached for a later request.
export function verifiedSearch({sync,corpus,readBody}){
  const inflight=new WeakMap()
  function read(snapshot,digest){
    let queue=inflight.get(snapshot)
    if(!queue){
      queue=new Map()
      inflight.set(snapshot,queue)
    }
    if(!queue.has(digest)){
      const {head}=snapshot.current(digest)
      check(head?.digest===digest,'当前版本不可读')
      const pending=readBody(digest,head).finally(()=>queue.delete(digest))
      queue.set(digest,pending)
    }
    return queue.get(digest)
  }
  return async function search(initial,input){
    // Reuse at most two pages of verified excerpts within this request.
    // Any newly matching digest requires its own object verification.
    const excerpts=new Map()
    let snapshot=initial
    for(let pass=0;pass<2;pass++){
      const ready=await corpus.get(snapshot)
      if(ready){
        const page=snapshot.list(input,ready.words)
        await Promise.all(page.rows.map(async row=>{
          if(!row.bodyMatch)return
          if(!excerpts.has(row.digest)){
            const body=await read(snapshot,row.digest)
            excerpts.set(row.digest,excerpt(body,row,input.q))
          }
          row.excerpt=excerpts.get(row.digest)
        }))
        const latest=await sync()
        if(latest===snapshot)return {...page,fulltext:ready.status}
        snapshot=latest
      }else snapshot=await sync()
    }
    // Continuous publication must not leak stale matches or turn ordinary
    // progress into a service error. This fresh metadata-only view instructs
    // the reader to search again. Storage/integrity failures still propagate.
    return {...snapshot.list(input),fulltext:{stage:'loading',refresh:true,done:0,total:snapshot.active.length}}
  }
}

