#!/usr/bin/env node
// Same Desktop view and service contract, restricted to one local browser session.
import {createServer} from 'node:http'
import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto'
import {readFile,mkdir,mkdtemp} from 'node:fs/promises'
import {Readable} from 'node:stream'
import {spawn} from 'node:child_process'
import {join,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {once} from 'node:events'
import {absolute,check,message,personalFolder} from './team-ops.mjs'
import {kit,plugin,verify,checksum,json,realFolder} from './payload.mjs'

process.umask(0o077)
const local='127.0.0.1'
const path='/api/pangea-companion/knowledge'
const methods=new Set(['manuscript','read','reading-list','rehearsal-fields','rehearse','export-operation','save','submit','review','revoke'])
const page=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>团队知识库 · PANGEA Desktop</title><link rel="icon" href="data:,">
<style>
html,body,main{padding:0;margin:0;height:100%;width:100%;color:#152840;background:#eff3f8}
main{display:flex;flex-direction:column}.workbench-intro{font:16px/1.7 system-ui;max-width:34em;margin:12vh auto;padding:2em;background:#fff;border-radius:16px}
</style></head><body><main><section class="workbench-intro">正在打开本机工作台…</section></main><script defer src="/workbench.js"></script></body></html>`
const token=()=>randomBytes(32).toString('hex')
const valid=(value,expected)=>Boolean(expected&&typeof value==='string'&&/^[0-9a-f]{64}$/.test(value)&&timingSafeEqual(Buffer.from(value),Buffer.from(expected)))
const headers={
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
  'X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
  'Cross-Origin-Resource-Policy':'same-origin','Cross-Origin-Opener-Policy':'same-origin','Cache-Control':'no-store'
}
function respond(res,code,content={},type='application/json'){
  if(res.headersSent||res.destroyed)return
  res.writeHead(code,{'Content-Type':type+'; charset=utf-8'})
  res.end(type==='application/json'?JSON.stringify(content):content)
}
async function browser(url){
  const win=process.platform==='win32'
  const exe=win?join(absolute(process.env.SystemRoot),'explorer.exe'):process.platform==='darwin'?'/usr/bin/open':'/usr/bin/xdg-open'
  const child=spawn(exe,[url],{stdio:'ignore',windowsHide:true})
  await once(child,'spawn')
  child.unref()
}
async function main(){
  const args=process.argv.slice(2),print=args.at(-1)==='--print'
  if(print)args.pop()
  check(args.length<=1,'用法 node workbench.mjs [个人连接文件的绝对路径或 --demo] [--print]')
  await verify()
  const js=await readFile(join(kit,'workbench.js'))
  check(checksum(js)===(await json(join(kit,'workbench.json'))).js,'页面文件校验未通过')
  process.env.PANGEA_VERIFY_ROOT=join(plugin,'vendor','pangea-verify')
  const {teamConnection}=await import('./app/node_modules/dsh-pangea-companion/src/knowledge-connection.js')
  const {TeamKnowledge}=await import('./app/node_modules/dsh-pangea-companion/src/team-knowledge.js')
  const {teamKnowledgeHandler}=await import('./app/node_modules/dsh-pangea-companion/src/index.js')
  if(args[0]==='--demo'){
    // A tour always starts in new temporary directories. No path or team
    // parameter, production connection or live identity can be given here.
    const {copyTeam}=await import('./app/node_modules/dsh-pangea-companion/src/knowledge-administration.js')
    const root=await mkdtemp(join(tmpdir(),'pangea-library-tour-'))
    const source=join(root,'team')
    const digest=(await readFile(join(kit,'tour.sha256'),'utf8')).trim()
    const {team}=await copyTeam(join(kit,'tour-library'),source,digest)
    const roles={maintainer:'维护者',contributor:'贡献者',reader:'阅读者'}
    const hubs=Object.fromEntries(Object.keys(roles).map(role=>[role,new TeamKnowledge({
      home:join(root,role),source,teamId:team.id,role,requireTerminal:true,requireVerifiedGuides:true})]))
    const draft=await hubs.contributor.save({topic:'交接记录',title:'交班时怎样记录未完成的恢复',
      category:'公共操作',articleId:randomUUID(),
      body:'记录任务、已执行的步骤和最后一次观察结果。在归属确认前暂停变更，请当班维护者核查。'})
    await hubs.contributor.submit({draftId:draft.id,etag:draft.etag})
    const stops=[]
    try{
      for(const [role,title] of Object.entries(roles))
        stops.push(await listen(hubs[role],teamKnowledgeHandler,js,print,title))
    }catch(error){for(const stop of stops)stop();throw error}
    return
  }
  const config=args.length?absolute(args[0]):join(personalFolder(),'connection.json')
  await realFolder(dirname(config))
  const home=join(personalFolder(),'workbench')
  await mkdir(home,{recursive:true,mode:0o700})
  await realFolder(home)
  const conn=teamConnection(config)
  try{
    const {team,index,sequence}=await conn.call('catalog',{summary:true})
    check(team.id===conn.teamId&&Number.isSafeInteger(sequence??index?.sequence),'团队信息核对失败')
  }finally{conn.close()}
  const hub=new TeamKnowledge({home,teamId:conn.teamId,connection:config,requireTerminal:true,requireVerifiedGuides:true})
  check(!hub.local&&hub.role===conn.role,'身份有变动，请重新启动工作台')
  await listen(hub,teamKnowledgeHandler,js,print)
}
async function listen(hub,teamKnowledgeHandler,js,print,trial=''){
  const session=token()
  let entry=token()
  const html=!trial?page:page.replace('<title>团队知识库','<title>本机演练 · '+trial)
    .replace('<body><main>','<body><aside style="line-height:32px;text-align:center;font:13px/32px system-ui;background:#183357;color:white">本机演练 · '+trial+'　　仅使用模拟资料，不连接团队服务</aside><main style="height:calc(100% - 32px)">')
  const handler=teamKnowledgeHandler({},hub)
  let host='',last=Date.now(),closing=false
  const deny=res=>respond(res,403,{status:'error',error:'请从本机入口重新打开团队知识库'})
  async function route(req,res){
    for(const [k,v] of Object.entries(headers))res.setHeader(k,v)
    if(closing||req.headers.host!==host||req.socket.remoteAddress!==local)return deny(res)
    if(req.method==='GET'&&req.url==='/')return respond(res,200,html,'text/html')
    if(req.method==='GET'&&req.url==='/workbench.js')return respond(res,200,js,'text/javascript')
    const origin='http://'+host
    if(req.headers['sec-fetch-site']!=='same-origin'||req.headers.origin&&req.headers.origin!==origin||
      req.method==='POST'&&req.headers.origin!==origin)return deny(res)
    if(req.method==='POST'&&req.url==='/enter'&&valid(req.headers['x-pangea-entry'],entry)&&Date.now()-last<120000){
      entry=null
      last=Date.now()
      return respond(res,200,{session})
    }
    if(entry||!valid(req.headers['x-pangea-session'],session)||req.url.split('?')[0]!==path)return deny(res)
    last=Date.now()
    // Reuse the product serializer and stripping of private validation inputs.
    if(req.method==='GET')return handler.handle(req,res)
    if(req.method!=='POST'||!/^application\/json\b/i.test(req.headers['content-type']||''))return deny(res)
    const chunks=[]
    let total=0
    for await (const part of req){
      total+=part.length
      if(total>1024*1024)return respond(res,413,{status:'error',error:'知识请求超出 1 MiB'})
      chunks.push(part)
    }
    const data=Buffer.concat(chunks)
    let value
    try{value=JSON.parse(data)}catch{return respond(res,400,{status:'error',error:'无效的知识请求'})}
    if(!methods.has(value?.action))return deny(res)
    const request=Object.assign(Readable.from([data]),{url:req.url,headers:req.headers,method:'POST'})
    return handler.handle(request,res)
  }
  const server=createServer({requestTimeout:20000,headersTimeout:12000},(req,res)=>{
    route(req,res).catch(()=>respond(res,400,{status:'error',error:'请核对输入或重新打开本机工作台'}))
  })
  server.maxConnections=20
  const stop=()=>{
    if(closing)return
    closing=true
    clearInterval(timer)
    handler.stop()
    server.close(()=>hub.disconnect())
  }
  const timer=setInterval(()=>{
    if(!handler.busy()&&Date.now()-last>(entry?120000:30*60000))stop()
  },10000).unref()
  server.listen(0,local)
  await once(server,'listening')
  host=local+':'+server.address().port
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  const url='http://'+host+'/#'+entry
  if(print)console.log(url)
  else{
    try{await browser(url)}
    catch{stop();throw Error('无法打开浏览器，可使用 --print 后在本机手动打开链接')}
    console.log(trial?'已打开本机演练 · '+trial+'。按 Ctrl+C 关闭三个入口。':'已启动团队知识库。请保持本窗口开启。使用结束后按 Ctrl+C 退出。')
  }
  return stop
}
main().catch(error=>{console.error(message(error));process.exitCode=1})
