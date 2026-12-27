'use strict'
const $=selector=>document.querySelector(selector)
const root=$('#root'),who=$('#member')
const tabs=['全部指南','特性知识','硬件与组网','测试工具','公共操作']
const filter={full:false,q:'',category:'',topic:'',deployment:'',page:1}
const icons={
  全部指南:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  特性知识:'m12 3 9 5-9 5-9-5z M3 12l9 5 9-5 M3 16l9 5 9-5',
  硬件与组网:'M9 3h6v5H9z M3 16h6v5H3z M15 16h6v5h-6z M12 8v4 M6 16v-4h12v4',
  测试工具:'M8 3h8 M10 3v6L4 19q-1 2 1 2h14q2 0 1-2L14 9V3 M8 14h8',
  公共操作:'M6 3h9l4 4v14H5V3z M14 3v5h5 M9 12h6 M9 16h5',
  search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0zM16 16l5 5',
  next:'m9 5 7 7-7 7',back:'M20 12H4m7-7-7 7 7 7',
  refresh:'M20 5v5h-5 M4 19v-5h5 M20 10a8 8 0 0 0-15-2 M4 14a8 8 0 0 0 15 2',
  link:'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2 M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2',
}
function icon(key){
  const node=document.createElementNS('http://www.w3.org/2000/svg','svg')
  node.setAttribute('viewBox','0 0 24 24')
  node.setAttribute('aria-hidden','true')
  const line=document.createElementNS(node.namespaceURI,'path')
  line.setAttribute('d',icons[key])
  node.append(line)
  return node
}
function el(tag,cls,...contents){
  const node=document.createElement(tag)
  if(cls)node.className=cls
  node.append(...contents)
  return node
}
function button(label,click,cls='plain',symbol){
  const node=el('button',cls,label)
  if(symbol)node.prepend(icon(symbol))
  node.addEventListener('click',click)
  return node
}
function link(label,digest,cls=''){
  const node=el('a',cls,label)
  node.href='#guide/'+digest
  return node
}
const date=iso=>new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(iso))
const clock=()=>new Date().toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'})
const address=()=>location.hash.match(/^#guide\/([a-f0-9]{64})$/)?.[1]||''
let retryIndex,mode,serial=0,active,current='',debounce,notice,lastCheck=0,scroll=0,edges=[]
function say(text){
  const live=$('#feedback')
  clearTimeout(notice)
  live.textContent=text
  notice=setTimeout(()=>{live.textContent=''},2500)
}
function replace(next,...nodes){
  mode=next
  root.replaceChildren(...nodes)
  root.setAttribute('aria-busy','false')
  current=''
  edges=[]
  document.title='团队知识库 · PANGEA'
}
function home(){
  if(location.hash)location.hash=''
  else{Object.assign(filter,{q:'',category:'',deployment:'',topic:'',page:1});load()}
}
$('.logo').onclick=e=>{
  e.preventDefault()
  Object.assign(filter,{q:'',category:'',deployment:'',topic:'',page:1})
  scroll=0
  home()
}
$('.skip').onclick=e=>{e.preventDefault();$('#content')?.focus()}
function search(changes){
  Object.assign(filter,{page:1},changes)
  scroll=0
  load()
}
function chooseTopic(row){
  Object.assign(filter,{q:'',topic:row.topic,category:row.category,page:1,deployment:''})
  scroll=0
  if(location.hash)home()
  else load()
}
function reset(){search({full:false,q:'',category:'',topic:'',deployment:''})}
function list(data){
  const initial=mode!=='list'
  if(initial){
    replace('list',$('#library').content.cloneNode(true))
    $('#refresh').prepend(icon('refresh'))
    $('#refresh').onclick=()=>load({manual:true})
    $('#section').onchange=e=>search({category:e.target.value,topic:''})
    $('.search').prepend(icon('search'))
    $('#fullText').onchange=e=>search({full:e.target.checked,q:$('#find').value.trim()})
    $('#deployment').onchange=e=>search({deployment:e.target.value})
    $('#find').oninput=e=>{
      clearTimeout(retryIndex)
      if(e.isComposing)return
      const q=filter.q=e.target.value.trim()
      filter.page=1
      clearTimeout(debounce)
      active?.abort()
      serial++
      debounce=setTimeout(()=>search({q}),240)
    }
    $('#find').onkeydown=e=>{
      if(e.key==='Enter'&&!e.isComposing)search({q:e.target.value.trim()})
    }
  }
  if(document.activeElement!==$('#find'))$('#find').value=filter.q
  $('#deployment').value=filter.deployment
  $('#fullText').checked=filter.full
  $('#find').placeholder=filter.full?'搜索标题、型号、回显或正文':'搜索标题、专题、型号或固件'
  const progress=$('#indexNote')
  const ft=data.fulltext
  progress.hidden=!ft||ft.stage==='ready'
  if(!progress.hidden){
    progress.textContent=ft.refresh?'目录刚刚更新，正在重新核对正文。暂时只显示目录匹配。':
      ft.stage==='loading'?'正在核对正文 '+ft.done+' / '+ft.total+'，暂时只显示目录匹配。':
      ft.stage==='capacity'?'当前资料超过正文检索容量，仅列出目录匹配。请联系管理员分库。':
      '部分正文暂时无法核对，仅列出目录匹配。请刷新或联系维护者。'
    if(ft.stage==='loading')retryIndex=setTimeout(()=>load(),900)
  }
  $('#title').textContent=filter.category||tabs[0]
  $('#time').textContent='核对于 '+clock()
  $('#libraryName').textContent=data.name
  const partial=ft&&ft.stage!=='ready'
  $('#count').replaceChildren(...(partial?['目录匹配 ']:[]),el('b','',String(data.total)),partial?' 篇':' 篇指南')
  if(filter.topic)$('#count').append(button(filter.topic+' ×',()=>search({topic:''}),'chip'))
  const assignment=$('#assignment')
  const ticket=data.assignment
  assignment.replaceChildren()
  if(ticket)assignment.append(el('span','','团队接入核对'),link(ticket.title+' · R'+ticket.revision,ticket.digest,'checkLink'))
  const spaces=$('#spaces')
  const section=$('#section')
  section.replaceChildren(...tabs.map((name,i)=>new Option(name+'  ('+(i?data.counts[name]:data.all)+')',i?name:'')))
  section.value=filter.category
  spaces.replaceChildren(...tabs.map((name,i)=>{
    const k=i?name:''
    const b=button(name,()=>search({category:k,topic:''}),'space',name)
    b.append(el('span','qty',String(i?data.counts[name]:data.all)))
    if(filter.category===k)b.setAttribute('aria-current','page')
    return b
  }))
  const rows=$('#list')
  rows.replaceChildren(...data.rows.map(row=>{
    const subject=button(row.topic,()=>chooseTopic(row),'subject')
    subject.title='查看专题 · '+row.topic
    const scope=[row.model,row.version].filter(Boolean).join(' · ')
    const info=el('div','line',el('span','',row.category),subject)
    const name=link(row.title,row.digest,'docLink')
    name.onclick=()=>{scroll=window.scrollY}
    const main=el('div','main',name,info)
    if(row.bodyMatch&&row.excerpt){
      const snippet=el('p','excerpt',row.excerpt)
      markMatches(snippet)
      main.append(snippet)
    }
    const properties=el('div','properties',el('span','pill d'+['通用','集中式','分布式'].indexOf(row.deployment),row.deployment))
    if(scope)properties.append(el('span','scope',scope))
    const meta=el('div','meta',el('b','','R'+row.revision),el('time','',date(row.published)))
    return el('article','entry',main,properties,meta,icon('next'))
  }))
  // A transient metadata-only list can have fewer pages. Keep the user's
  // full-text page until an actual result set can settle its page number.
  if(ft?.stage!=='loading')filter.page=data.page
  if(!data.rows.length){
    const any=filter.q||filter.topic||filter.category||filter.deployment
    if(ft?.stage==='loading')rows.append(el('div','empty','正在搜索已发布的正文…'))
    else rows.append(el('div','empty',el('h2','',any?'没有符合条件的指南':'还没有已发布的指南'),
      any?button('清空筛选',reset,'primary'):el('p','','团队发布后，刷新即可看到。')))
  }
  const buttons=$('#paginator')
  buttons.replaceChildren()
  if(data.pages>1){
    const move=page=>{search({page});window.scrollTo(0,0)}
    const prev=button('上一页',()=>move(data.page-1))
    const next=button('下一页',()=>move(data.page+1))
    prev.disabled=data.page===1
    next.disabled=data.page===data.pages
    buttons.append(prev,el('span','',data.page+' / '+data.pages),next)
  }
  if(initial)window.scrollTo(0,scroll)
}
function unavailable(title,msg,options=[]){
  who.textContent=''
  const panel=el('main','empty message',el('h1','',title),el('p','',msg),el('div','actions',...options))
  panel.id='content'
  panel.tabIndex=-1
  replace('status',panel)
}
function linkFor(row){
  if(location.protocol!=='https:')return say('演练页无法分享内网链接')
  const url=location.origin+'/#guide/'+row.digest
  if(!navigator.clipboard?.writeText)return say('请复制地址栏中的版本链接')
  navigator.clipboard.writeText(url).then(()=>say('版本链接已复制'),()=>say('请复制地址栏中的版本链接'))
}

// Render a small, text-only Markdown subset. Content never supplies HTML,
// URLs, selectors, class names, file references or script sources.
function prose(parent,text){
  const blocks=text.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*)/gu)
  for(const [i,part] of blocks.entries()){
    if(i%2===0){parent.append(part);continue}
    const code=part[0]==='\x60'
    parent.append(el(code?'code':'strong','',part.slice(code?1:2,code?-1:-2)))
  }
  return parent
}
function bodyOf(text,outline){
  const body=el('div','prose')
  let paragraph=[],raw=[],fenced=false,bullets
  const add=()=>{if(paragraph.length){body.append(prose(el('p',''),paragraph.join('\n')));paragraph=[]}}
  for(const line of text.split(/\r?\n/)){
    if(/^\s*\x60{3}/.test(line)){
      add()
      bullets=null
      if(fenced){body.append(el('pre','',raw.join('\n')));raw=[]}
      fenced=!fenced
    }else if(fenced)raw.push(line)
    else if(/^\s*[-*+]\s+/.test(line)){
      add()
      if(!bullets){bullets=el('ul','');body.append(bullets)}
      bullets.append(prose(el('li',''),line.replace(/^\s*[-*+]\s+/,'')))
    }else{
      bullets=null
      const h=/^(#{1,6})\s+(.+)$/.exec(line)
      if(h){
        add()
        const node=prose(el(h[1].length<3?'h2':'h3',''),h[2].trim())
        body.append(node)
        const target=button(node.textContent,()=>node.scrollIntoView({block:'start'}),'anchor')
        edges.push({node,target})
        outline.append(target)
      }else if(line.trim())paragraph.push(line)
      else add()
    }
  }
  add()
  if(fenced)body.append(el('pre','',raw.join('\n')))
  return body
}
function highlight(){
  if(!edges.length)return
  let best=edges[0]
  for(const pair of edges){if(pair.node.getBoundingClientRect().top<=136)best=pair;else break}
  for(const {target} of edges)target.classList.toggle('here',target===best.target)
}
window.addEventListener('scroll',highlight,{passive:true})
function checkIn(data,digest){
  const area=$('#checkIn')
  if(!area||area.dataset.round===(data.checkIn||''))return
  area.replaceChildren()
  const round=area.dataset.round=data.checkIn||''
  if(!round)return
  const note=el('p','','仅下载本次接入状态、时间、版本和批次代号。管理员能核对账号。请自行交回，不会自动上传。')
  const message=el('div','downloadNotice')
  message.setAttribute('role','status')
  const action=button('下载接入回执',async()=>{
    if(current!==digest||document.hidden)return
    action.disabled=true
    try{
      const data=await requestPage({digest,receipt:round},AbortSignal.timeout(15000))
      if(current!==digest||document.hidden||!area.isConnected||area.dataset.round!==round)return
      const r=data.receipt
      if(r.round!==round||r.digest!==digest||r.status!=='opened')throw Error()
      const url=URL.createObjectURL(new Blob([JSON.stringify(r,null,2)+'\n'],{type:'application/json'}))
      const node=el('a','')
      node.href=url
      node.download='seat-'+crypto.randomUUID()+'.json'
      node.click()
      setTimeout(()=>URL.revokeObjectURL(url),30000)
      message.textContent='已请求下载，请将 seat- 开头的文件交给管理员。'
    }catch(e){
      if(e.http===403){pause();load();return}
      if(e.http===409){say('名册、批次或指南已变化，请重新核对');load();return}
      message.textContent='下载失败，请确认网络和证书后重试。'
    }finally{action.disabled=false}
  },'plain')
  area.append(el('div','',el('strong','','团队接入核对'),note,message),action)
}
function markMatches(container){
  if(!filter.full||!filter.q)return []
  const terms=filter.q.trim().split(/\s+/).filter(Boolean).sort((a,b)=>b.length-a.length)
  if(!terms.length||terms.length>20)return []
  const pattern=new RegExp(terms.map(t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|'),'giu')
  const walk=document.createTreeWalker(container,NodeFilter.SHOW_TEXT)
  const text=[],hits=[]
  for(let node=walk.nextNode();node;node=walk.nextNode())text.push(node)
  for(const node of text){
    const value=node.textContent
    let start=0
    const fragment=document.createDocumentFragment()
    for(const match of value.matchAll(pattern)){
      const mark=el('mark','',match[0])
      fragment.append(value.slice(start,match.index),mark)
      hits.push(mark)
      start=match.index+match[0].length
      if(hits.length>=60)break
    }
    if(start){
      fragment.append(value.slice(start))
      node.replaceWith(fragment)
    }
    if(hits.length>=60)break
  }
  return hits
}
function guide(data){
  const row=data.guide
  if(data.state==='same'&&address()===current){
    checkIn(data,current)
    $('#checked').textContent='已核对 · '+clock()
    return
  }
  const main=el('main','paper')
  main.id='content'
  main.tabIndex=-1
  const side=el('aside','outline')
  const crumb=el('div','crumb',button('返回目录',home,'plain','back'),
    location.protocol==='https:'?button('复制版本链接',()=>linkFor(row),'plain','link'):el('span','sample','仅演练资料'))
  const group=el('div','group',el('span','',row.category),button(row.topic,()=>chooseTopic(row),'subject'))
  const spec=el('div','spec',el('span','pill d'+['通用','集中式','分布式'].indexOf(row.deployment),row.deployment))
  for(const value of [row.model,row.version,'R'+row.revision,date(row.published)])if(value)spec.append(el('span','',value))
  main.append(crumb,group,el('h1','',row.title),spec)
  const checked=el('span','','已核对 · '+clock())
  checked.id='checked'
  const outline=el('nav','anchors')
  side.append(el('h2','caption','本篇目录'),outline,el('div','railInfo',el('strong','','当前为只读视图'),
    el('span','','执行前请在 Desktop 核对版本、硬件和授权。'),checked))
  replace('guide',el('div','reading',main,side))
  const confirmation=el('section','')
  confirmation.id='checkIn'
  const proseNode=bodyOf(data.body,outline)
  main.append(confirmation,proseNode)
  const hits=markMatches(proseNode)
  if(hits.length){
    let i=0
    const label=hits.length===60?'已标出前 60 处':'正文匹配 '+hits.length+' 处'
    const jump=button('定位首处',()=>{
      hits.forEach(h=>h.removeAttribute('data-current'))
      hits[i].dataset.current='yes'
      hits[i].scrollIntoView({block:'center'})
      jump.textContent=hits.length===1?'再次定位':(i+1)+' / '+hits.length+' · 下一处'
      i=(i+1)%hits.length
    },'plain')
    proseNode.before(el('div','matchBar',label,jump))
  }
  checkIn(data,row.digest)
  if(!edges.length)outline.append(el('span','',row.topic))
  if(edges.length){
    const select=el('select','',new Option('跳转到章节…',''),...edges.map(({node},i)=>new Option(node.textContent,String(i))))
    select.setAttribute('aria-label','本篇目录')
    select.onchange=()=>{if(select.value!==''){edges[Number(select.value)].target.click();select.value=''}}
    $('.spec').after(el('div','mobile-space',select))
  }
  const details=el('details','proof',el('summary','','版本摘要'),el('code','',row.digest))
  main.append(details)
  current=row.digest
  document.title=row.title+' · PANGEA'
  window.scrollTo(0,0)
  highlight()
}
// BEGIN SERVICE
async function requestPage(query,signal){
  const response=await fetch('/read',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
    headers:{'Content-Type':'application/json','X-Pangea-View':'1'},body:JSON.stringify(query),signal})
  if(!response.ok)throw Object.assign(Error(),{http:response.status})
  return response.json()
}
// END SERVICE
async function load({manual=false,poll=false}={}){
  if(document.hidden)return
  clearTimeout(debounce)
  clearTimeout(retryIndex)
  active?.abort()
  const id=++serial
  const digest=address()
  const same=digest&&current===digest&&poll
  const query=digest?{digest,...(same?{known:true}:{})}:{...filter}
  if(!same&&(digest||mode==='guide')){
    replace('waiting',el('p','wait','正在核对版本…'))
  }
  root.setAttribute('aria-busy','true')
  const controller=active=new AbortController()
  const deadline=setTimeout(()=>controller.abort(),15000)
  try{
    const data=await requestPage(query,controller.signal)
    if(id!==serial||digest!==address()||document.hidden)return
    if(data.state==='list')list(data)
    else if(data.state==='current'||data.state==='same')guide(data)
    else{
      const options=[button('返回目录',home)]
      if(data.latest)options.push(link('查看 R'+data.latest.revision+' 新版',data.latest.digest,'primary'))
      unavailable(({holding:'正在核对停用申请',retired:'此版本已停用',replaced:'已有更新版本',missing:'找不到这篇指南'})[data.state]||'暂时无法阅读',
        data.state==='holding'?'这篇指南暂时无法阅读。请稍后重试，或联系维护者确认。':data.latest?'请重新核对适用条件和新版本内容。':'请返回目录，查找当前可用的指南。',options)
    }
    who.textContent=data.member
    lastCheck=Date.now()
    if(manual&&data.fulltext?.stage!=='loading')say('已重新核对团队目录')
  }catch(e){
    if(id!==serial||document.hidden)return
    const access=e.http===403,input=e.http===400
    unavailable(access?'当前证书没有阅读权限':input?'请缩短关键词':'无法核对团队知识库',
      access?'请核对浏览器使用的成员证书与当前团队名册。':input?'请使用不超过 20 个关键词。':'请确认内网连接和个人证书有效。恢复连接后可重新核对。',
      [button(input?'清空筛选':'重新核对',input?reset:()=>load(),'primary')])
  }finally{
    clearTimeout(deadline)
    if(id===serial){root.setAttribute('aria-busy','false');active=null}
  }
}
function pause(){
  clearTimeout(retryIndex)
  serial++
  clearTimeout(debounce)
  active?.abort()
  active=null
  if(mode==='list')scroll=window.scrollY
  who.textContent=''
  replace('paused',el('p','wait','重新进入时核对访问权限…'))
}
window.addEventListener('hashchange',()=>load())
window.addEventListener('pagehide',pause)
window.addEventListener('pageshow',e=>{if(e.persisted)load()})
document.addEventListener('visibilitychange',()=>{if(document.hidden)pause();else load()})
window.addEventListener('offline',()=>{pause();unavailable('连接已断开','恢复连接后可重新核对。',[button('重新核对',()=>load(),'primary')])})
window.addEventListener('online',()=>load())
setInterval(()=>{
  if(document.hidden||active||!['guide','list'].includes(mode)||Date.now()-lastCheck<29000)return
  if(mode==='list'&&$('#find').value.trim()!==filter.q)$('#find').value=filter.q
  load({poll:true})
},3000)
load()
