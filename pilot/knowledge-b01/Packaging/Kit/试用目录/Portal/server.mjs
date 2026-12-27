#!/usr/bin/env node
// Dedicated, read-only mTLS listener. Browser requests never enter the Desktop
// router or administrative RPC handlers, even for a maintainer's certificate.
import {createServer} from 'node:https'
import {checkServerIdentity,createSecureContext} from 'node:tls'
import {X509Certificate,createHash,constants} from 'node:crypto'
import {readFile,lstat} from 'node:fs/promises'
import {once} from 'node:events'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {load} from '../Continuity/shared.mjs'

const ensure=(ok,msg)=>{if(!ok)throw Error(msg)}
const deny=(ok,code=403)=>{if(!ok)throw Object.assign(Error('拒绝访问'),{http:code})}
const headers={
  'Cache-Control':'private, no-store, max-age=0','X-Content-Type-Options':'nosniff',
  'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'",
  'Cross-Origin-Resource-Policy':'same-origin','Cross-Origin-Opener-Policy':'same-origin',
  'X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Permissions-Policy':'geolocation=(), camera=(), microphone=()',
}
function send(res,code,data,type='application/json'){
  if(res.destroyed||res.headersSent)return
  const body=Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data))
  res.writeHead(code,{...headers,'Content-Type':type+'; charset=utf-8','Content-Length':body.length})
  res.end(body)
}
async function query(req){
  deny(/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type']||'')&&!req.headers['content-encoding'],415)
  deny(!req.headers['transfer-encoding']&&Number(req.headers['content-length'])<=4096,413)
  const parts=[]
  let n=0
  for await(const part of req){
    n+=part.length
    deny(n<=4096,413)
    parts.push(part)
  }
  let x
  try{x=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(parts)))}catch{deny(false,400)}
  deny(x&&typeof x==='object'&&!Array.isArray(x),400)
  if(Object.hasOwn(x,'digest')){
    if(Object.hasOwn(x,'receipt'))deny(typeof x.receipt==='string'&&/^[\da-f-]{36}$/.test(x.receipt)&&!Object.hasOwn(x,'known'),400)
    deny(Object.keys(x).every(k=>['digest','known','receipt'].includes(k))&&typeof x.digest==='string'&&
      /^[0-9a-f]{64}$/.test(x.digest)&&[true,false,undefined].includes(x.known),400)
  }else{
    deny(Object.keys(x).every(k=>['q','category','deployment','page','topic','full'].includes(k)),400)
    for(const [k,v] of Object.entries(x)){
      if(k==='full')deny(typeof v==='boolean',400)
      else if(k==='page')deny(Number.isSafeInteger(v)&&v>0&&v<=100000,400)
      else deny(typeof v==='string'&&v.length<=192&&!/[\x00-\x1f\x7f]/.test(v)&&v.trim().split(/\s+/).length<=20,400)
    }
    deny(!x.category||['特性知识','硬件与组网','测试工具','公共操作'].includes(x.category),400)
    deny(!x.deployment||['集中式','分布式','通用'].includes(x.deployment),400)
  }
  return x
}
const within=peer=>Date.parse(peer.valid_from)<=Date.now()&&Date.parse(peer.valid_to)>Date.now()
export async function start(file,origin,batch,checkOnly=false){
  const url=new URL(origin)
  ensure(url.origin===origin&&url.protocol==='https:'&&!url.username&&!url.password,'请填写完整的 https 源地址，不含尾斜线和路径')
  const port=Number(url.port||443)
  ensure(port>0,'需要固定端口')
  await load()
  const {connectionSettings}=await import('../Pilot/app/node_modules/dsh-pangea-companion/src/knowledge-connection.js')
  const {readMembers}=await import('../Pilot/app/node_modules/dsh-pangea-companion/src/knowledge-service.js')
  const {openLibrary}=await import('./catalog.mjs')
  const {config,resolvePath,tls}=connectionSettings(file)
  createSecureContext(tls)
  const serverCert=new X509Certificate(tls.cert).toLegacyObject()
  ensure(within(serverCert)&&!checkServerIdentity(url.hostname.replace(/^\[|\]$/g,''),serverCert),'证书已失效或与阅读入口的主机名不符')
  const {teamId,listen='127.0.0.1'}=config
  ensure(typeof listen==='string'&&listen&&Number.isInteger(config.port)&&port!==config.port,'请指定与管理服务不同的阅读端口')
  const roster=resolvePath(config.members)
  await readMembers(roster)
  const fetchPage=await openLibrary({source:resolvePath(config.source),state:resolvePath(config.state),teamId})
  const rollout=batch?await (await import('./check-in.mjs')).checkIn({file:batch,teamId,roster,read:fetchPage}):null
  const staticFiles=new Map()
  for(const [name,type] of [['index.html','text/html'],['reader.js','text/javascript'],['reader.css','text/css'],['book.svg','image/svg+xml']]){
    const f=join(import.meta.dirname,name)
    ensure((await lstat(f)).isFile(),'阅读组件必须为普通文件')
    staticFiles.set(name==='index.html'?'/':'/'+name,[await readFile(f),type])
  }
  if(checkOnly)return {origin,port}
  async function identify(req){
    deny(req.socket.authorized&&within(serverCert))
    const peer=req.socket.getPeerCertificate()
    deny(peer?.raw&&within(peer))
    const id=createHash('sha256').update(peer.raw).digest('hex')
    const member=(await readMembers(roster)).get(id)
    deny(member)
    return {id,...member}
  }
  async function handle(req,res){
    deny(req.headers.host===url.host&&req.socket.authorized)
    const originHeader=req.headers.origin
    deny(!originHeader||originHeader===origin)
    const route=req.url
    if(req.method==='GET'&&staticFiles.has(route)){
      deny(!req.headers['transfer-encoding']&&!Number(req.headers['content-length']))
      if(route!=='/')deny(req.headers['sec-fetch-site']==='same-origin')
      else deny(!req.headers['sec-fetch-dest']||req.headers['sec-fetch-dest']==='document')
      await identify(req)
      return send(res,200,...staticFiles.get(route))
    }
    deny(req.method==='POST'&&route==='/read'&&originHeader===origin&&req.headers['sec-fetch-site']==='same-origin'&&
      req.headers['x-pangea-view']==='1')
    const data=await query(req)
    const who=await identify(req)
    if(data.receipt)deny(rollout)
    const reply=await fetchPage(data)
    const receipt=data.receipt?await rollout.receipt(reply,data,who):undefined
    if(!data.receipt&&rollout)await rollout.decorate(reply,data)
    const last=await identify(req)
    deny(who.member===last.member&&who.id===last.id&&who.role===last.role)
    if(data.receipt){
      deny(receipt,409)
      return send(res,200,{state:'receipt',receipt})
    }
    send(res,200,{...reply,member:who.member})
  }
  let active=0
  const server=createServer({...tls,requestCert:true,secureOptions:constants.SSL_OP_NO_TICKET,
    headersTimeout:10000,requestTimeout:20000,maxHeaderSize:16384,handshakeTimeout:10000},(req,res)=>{
    if(active>=200)return send(res,503,{error:'繁忙'})
    active++
    handle(req,res).catch(e=>{
      const status=[400,403,409,413,415].includes(e.http)?e.http:503
      if(status!==503)res.shouldKeepAlive=false
      const message=status===403?'当前证书没有阅读权限':'无法提供当前内容'
      if(req.method==='GET'&&req.url==='/'&&req.headers.host===url.host){
        const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>团队知识库</title><main><h1>'+message+'</h1><p>请核对内网地址、浏览器使用的个人证书和当前名册，再重新打开本页。</p></main></html>'
        return send(res,status,Buffer.from(html),'text/html')
      }
      send(res,status,{error:message})
    }).finally(()=>active--)
  })
  server.maxConnections=540
  server.keepAliveTimeout=10000
  server.setTimeout(30000,s=>s.destroy())
  server.listen(port,listen)
  await once(server,'listening')
  return {origin,close:()=>new Promise((ok,no)=>{server.close(e=>e?no(e):ok());server.closeIdleConnections()})}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  process.umask(0o077)
  try{
    ensure([4,5].includes(process.argv.length),'用法 node server.mjs <service.json 绝对路径> <https 源地址> [核对文件绝对路径]')
    const app=await start(...process.argv.slice(2))
    console.log(JSON.stringify({status:'online',origin:app.origin,role:'reader'}))
    let stopping=false
    const end=async()=>{if(!stopping){stopping=true;await app.close()}}
    process.on('SIGTERM',end)
    process.on('SIGINT',end)
  }catch(e){console.error('阅读入口未启动。'+(e.code||e.message));process.exitCode=1}
}
