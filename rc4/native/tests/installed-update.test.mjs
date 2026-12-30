import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { UpdateAdmission } from '../../plugins/dsh-pangea-product/update-admission.js'
import { checkInstaller, checkRelease, DEFAULT_UPDATE_SOURCE, newerVersion, savedSource, stageRelease } from '../../../src/main/installed-update.ts'
import { requestUpdate, reserveUpdate } from '../installed-update.mjs'

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()),'pangea-setup-test-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const home = join(root,'workbench'), share = join(root,'内网 更新源')
  mkdirSync(home)
  mkdirSync(share)
  const key = join(root,'trusted.pem'), source = join(share,'release.json')
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  writeFileSync(key,publicKey.export({type:'spki',format:'pem'}))
  const version = '5.10.0', name = 'PANGEA-Desktop-Setup-'+version+'-x64.exe'
  const target = join(home,'updates',version)
  const packet = Buffer.alloc(230_900,0x41)
  writeFileSync(join(share,name),packet)
  const release = {
    schema_version:1, product:'PANGEA Desktop', platform:'win32', arch:'x64',
    channel:'stable', profile:'installed', version,
    package:{name,size:packet.length,sha256:createHash('sha256').update(packet).digest('hex')}
  }
  function publish(overrides={}) {
    const bytes = Buffer.from(JSON.stringify({...release,...overrides},null,2)+'\n')
    writeFileSync(source,bytes)
    writeFileSync(source+'.sig',sign(null,bytes,privateKey).toString('base64')+'\n')
  }
  publish()
  const check = (current='5.9.1')=>checkRelease(home,source,current,key)
  return {home,root,share,target,name,version,source,packet,release,publish,check,key}
}

test('mounted share: only a signed newer installed build is staged, cache can be used on retry',async t=>{
  const {home,share,source,target,name,packet,check} = fixture(t)
  assert.equal(await savedSource(home),undefined)
  assert.equal(await check('5.10.0'), null)
  assert.equal(await check('6.0.0'), null)
  assert.equal(await savedSource(home),source)
  const candidate = await check()
  const seen=[]
  await stageRelease(home,candidate,n=>seen.push(n))
  assert.equal(seen.at(-1),1)
  assert.deepEqual(readdirSync(target).sort(),[name,'release.json','release.json.sig'].sort())
  assert.deepEqual(readFileSync(join(target,name)),packet)
  for (const f of ['release.json','release.json.sig']) {
    assert.deepEqual(readFileSync(join(target,f)),readFileSync(join(share,f)))
  }
  unlinkSync(join(share,name))
  await stageRelease(home,candidate,()=>{})
  assert.equal(existsSync(join(home,'updates','pending.json')),false)
})

test('reject unsigned edits, wrong release channels, unsafe names and invalid versions',async t=>{
  const {home,source,release,publish,check} = fixture(t)
  writeFileSync(source,JSON.stringify({...release,version:'6.0.0'}))
  await assert.rejects(check(), /签名/)
  for(const wrong of [
    {profile:'fresh'}, {arch:'amd64'}, {channel:'test'}, {platform:'linux'}, {schema_version:2},
    {product:'PANGEA'}, {package:{...release.package,name:'../setup.exe'}},
    {package:{...release.package,size:2**31}}, {package:{...release.package,sha256:'invalid'}},
  ]) {
    publish(wrong)
    await assert.rejects(check(), /安装版|清单/)
  }
  for(const invalid of ['5.2.0-beta','05.1.2','5.0.65536','../6.0.0','5.2.1\n',null,{}]) {
    assert.throws(()=>newerVersion(invalid,'5.0.0'),/版本/)
  }
  assert.equal(await savedSource(home),undefined)
})

test('corrupt installer never reaches final filename and replaced cache is verified again',async t=>{
  const {home,share,target,name,packet,check} = fixture(t)
  const candidate = await check()
  writeFileSync(join(share,name),Buffer.alloc(packet.length,0x40))
  await assert.rejects(stageRelease(home,candidate,()=>{}),/校验/)
  assert.deepEqual(readdirSync(target),[])
  writeFileSync(join(target,name),'replaced')
  writeFileSync(join(share,name),packet)
  await stageRelease(home,candidate,()=>{})
  assert.deepEqual(readFileSync(join(target,name)),packet)
})

test('no staging or authorization through a redirected updates directory',async t=>{
  const {home,share,version,check} = fixture(t)
  symlinkSync(share,join(home,'updates'),'junction')
  await assert.rejects(check(),/重定向/)
  assert.equal(reserveUpdate(new UpdateAdmission(),home,version).status,'failed')
  assert.equal(existsSync(join(share,'pending.json')),false)
  assert.equal(existsSync(join(share,'source.json')),false)
})

test('busy admission cannot stop work, idle confirmation freezes new tasks and publishes one pointer',async t=>{
  const {home,version,check} = fixture(t)
  const pending = join(home,'updates','pending.json')
  const gate = new UpdateAdmission(()=>[],['test'])
  let active=true
  gate.registerParticipant('test',()=>active,()=>assert.fail('must not stop a job'))
  assert.equal(reserveUpdate(gate,home,version).status,'failed')
  await stageRelease(home,await check(),()=>{})
  assert.equal(reserveUpdate(gate,home,version).status,'busy')
  assert.equal(gate.status().frozen,false)
  assert.equal(existsSync(pending),false)
  active=false
  assert.equal(reserveUpdate(gate,home,'../5.0.2').status,'failed')
  const reservation = reserveUpdate(gate,home,version)
  assert.equal(reservation.status,'scheduled')
  assert.equal(existsSync(pending),false)
  assert.equal(reservation.commit(),true)
  assert.equal(reservation.commit(),false)
  assert.deepEqual(JSON.parse(readFileSync(pending)),{version})
  assert.throws(()=>gate.assertOpen(),{code:'PANGEA_UPDATE_FROZEN'})
})

test('failed marker commit reopens admission and removes temporary pointer',async t=>{
  const {home,version,check} = fixture(t)
  const gate = new UpdateAdmission()
  await stageRelease(home,await check(),()=>{})
  const root = join(home,'updates')
  mkdirSync(join(root,'pending.json'))
  assert.equal(reserveUpdate(gate,home,version).commit(),false)
  assert.equal(gate.status().frozen,false)
  assert.equal(readdirSync(root).some(f=>f.startsWith('.pending-')),false)
})

test('private IPC matches requests and fails closed on lost host', async()=>{
  const worker = new EventEmitter()
  worker.connected=true
  worker.send=({kind,id,version})=>{
    assert.equal(kind,'install-update')
    assert.equal(version,'5.1.0')
    worker.emit('message',{kind:'update-result',id:'stale',status:'scheduled'})
    worker.emit('message',{kind:'update-result',id,status:'busy'})
  }
  assert.equal(await requestUpdate(worker,'5.1.0'),'busy')
  worker.send=()=>worker.emit('disconnect')
  assert.equal(await requestUpdate(worker,'5.1.0'),'failed')
  assert.equal(worker.listenerCount('message'),0)
  assert.equal(worker.listenerCount('disconnect'),0)
})

test('lost IPC or cancelled close releases a reservation and invalidates stale commits',async t=>{
  const {home,version,check} = fixture(t)
  const gate = new UpdateAdmission()
  await stageRelease(home,await check(),()=>{})
  const stale = reserveUpdate(gate,home,version,15)
  assert.equal(gate.status().frozen,true)
  await delay(40)
  assert.equal(gate.status().frozen,false)
  const next = reserveUpdate(gate,home,version)
  assert.equal(stale.commit(),false)
  assert.equal(gate.status().frozen,true)
  next.cancel()
  assert.equal(next.commit(),false)
  assert.equal(gate.status().frozen,false)
  assert.equal(existsSync(join(home,'updates','pending.json')),false)
})

test('share with missing signature or installer identifies the unavailable file and leaves no handoff', async t=>{
  const {home,share,name,source,check} = fixture(t)
  const candidate = await check()
  unlinkSync(source+'.sig')
  await assert.rejects(check(),/release[.]json[.]sig/)
  unlinkSync(join(share,name))
  await assert.rejects(stageRelease(home,candidate,()=>{}),/Setup-5[.]10[.]0-x64[.]exe/)
  assert.equal(existsSync(join(home,'updates','pending.json')),false)
})

function onlineFixture(t) {
  const local=fixture(t)
  const {home,version,packet,source,name,key}=local
  const calls=[]
  const fetcher=async(input,init)=>{
    const url=new URL(input)
    const path=url.searchParams.get('path') ?? url.pathname.slice(1)
    calls.push({url,path,range:new Headers(init.headers).get('range')})
    assert.equal(init.redirect,'manual')
    assert.equal(init.credentials,'omit')
    switch (path) {
      case 'stable/installed-latest.json':
        // Untrusted fields in this index must never control the destination.
        return Response.json({version,full_url:'https://wrong.invalid/',manifest_url:'../release.json'})
      case 'stable/'+version+'/release.json': return new Response(readFileSync(source))
      case 'stable/'+version+'/release.json.sig': return new Response(readFileSync(source+'.sig'))
      case 'stable/'+version+'/'+name: return new Response(packet)
      default: throw new Error('unexpected route')
    }
  }
  const online=(url=DEFAULT_UPDATE_SOURCE,get=fetcher,remember=true)=>checkRelease(home,url,'5.0.0',key,get,remember)
  return {...local,online,fetcher,calls}
}

test('HTTPS, mounted share and import accept a detached signature with no newline, LF or CRLF only',async t=>{
  const {home,source,key,share,name,packet,target,check,online,fetcher}=onlineFixture(t)
  const original=readFileSync(source)
  const encoded=readFileSync(source+'.sig','utf8').trimEnd()
  const select=()=>checkInstaller(join(share,name),'5.0.0',key)
  const entries=[online,check,select]
  for (const end of ['', '\n', '\r\n']) {
    writeFileSync(source+'.sig',encoded+end)
    for (const read of entries) {
      const release=await read()
      assert.deepEqual(release.bytes,original)
      await stageRelease(home,release,()=>{},fetcher)
      assert.deepEqual(readFileSync(join(target,name)),packet)
      assert.equal(readFileSync(join(target,'release.json.sig'),'utf8'),encoded+end)
    }
  }
  for (const bad of [encoded+'\r', encoded+'\n\n', ' '+encoded, encoded.slice(0,12)+'\n'+encoded.slice(12),
    Buffer.alloc(64).toString('base64')+'\r\n']) {
    writeFileSync(source+'.sig',bad)
    for (const read of entries) await assert.rejects(read(),/签名无效/)
  }
  writeFileSync(source+'.sig',encoded+'\r\n')
  writeFileSync(source,original.toString().replaceAll('\n','\r\n'))
  for (const read of entries) await assert.rejects(read(),/签名无效/)
})

test('installed HTTPS: resolve query paths and ordinary URLs only under the selected origin; verify and reuse cache',async t=>{
  const {home,target,name,version,calls,online,fetcher,packet}=onlineFixture(t)
  const candidate=await online()
  assert.equal(await savedSource(home),DEFAULT_UPDATE_SOURCE)
  assert.equal(calls.length,3)
  await stageRelease(home,candidate,()=>{},fetcher)
  assert.deepEqual(readFileSync(join(target,name)),packet)
  assert.equal(calls.length,4)
  const root='stable/'+version+'/'
  assert.deepEqual(calls.map(x=>x.path),['stable/installed-latest.json',root+'release.json',root+'release.json.sig',root+name])
  assert.ok(calls.every(({url})=>url.origin==='https://pangea.rnd.huawei.com' && url.pathname==='/api/tools/27/files/download'))
  await stageRelease(home,candidate,()=>{},fetcher)
  assert.equal(calls.length,4)
  const source='https://download.example:8443/stable/installed-latest.json'
  const other=await online(source,fetcher,false)
  assert.equal(other.file,'https://download.example:8443/'+root+name)
  assert.equal(await savedSource(home),DEFAULT_UPDATE_SOURCE)
  await online(source)
  assert.equal(await savedSource(home),source)
})

test('HTTPS: reject insecure destinations, index traversal, bad signatures and mismatches before committing the source',async t=>{
  const {home,source,check,online,version,fetcher,calls,publish}=onlineFixture(t)
  await check()
  for (const url of ['http://test/update.json','https://u:p@test/update.json','https://test/update.json#frag',
    'https://test/d?path=../update.json','https://test/d?path=a.json&path=b.json','https://test/d?path=a%5Cupdate.json']) {
    await assert.rejects(online(url),/HTTPS/)
  }
  assert.equal(calls.length,0)
  const invalid = (body)=>online(undefined,async()=>body)
  await assert.rejects(invalid(Response.json({version:'../'+version})),/版本/)
  await assert.rejects(invalid(new Response('x'.repeat(65537))),/过大/)
  await assert.rejects(invalid(new Response('not json')),/有效的 JSON/)
  await assert.rejects(invalid(new Response('missing',{status:404})),/HTTP 404/)
  await assert.rejects(invalid(Response.redirect('https://wrong.invalid/index.json')),/同源/)
  await assert.rejects(invalid(Response.redirect('http://pangea.rnd.huawei.com/index.json')),/同源/)
  let redirects=0
  await assert.rejects(online(undefined,async()=>{
    redirects++
    return Response.redirect(DEFAULT_UPDATE_SOURCE)
  }),/重定向次数/)
  assert.equal(redirects,6)
  const changed=async(input,init)=>input===DEFAULT_UPDATE_SOURCE
    ? new Response(null,{status:302,headers:{location:'/stable/installed-latest.json'}})
    : fetcher(input,init)
  const candidate=await online(undefined,changed,false)
  assert.equal(candidate.version,version)
  writeFileSync(source+'.sig','bogus')
  await assert.rejects(online(),/签名/)
  publish({version:'6.0.0',package:{name:'PANGEA-Desktop-Setup-6.0.0-x64.exe',size:1,sha256:'0'.repeat(64)}})
  await assert.rejects(online(),/版本不一致/)
  assert.equal(await savedSource(home),source)
})

test('first HTTPS download requests identity through redirects from a gateway that otherwise gzips Setup',async t=>{
  const {home,target,name,online,packet}=onlineFixture(t)
  const candidate=await online()
  const requests=[]
  await stageRelease(home,candidate,()=>{},async(url,init)=>{
    const headers=new Headers(init.headers)
    const encoding=headers.get('accept-encoding')
    requests.push([encoding,headers.get('range')])
    if (url===candidate.file) return Response.redirect(new URL('/setup.exe',url),302)
    if (encoding!=='identity') return new Response(gzipSync(packet),{headers:{
      'Content-Encoding':'gzip','Transfer-Encoding':'chunked'
    }})
    return new Response(packet,{headers:{'Content-Length':String(packet.length)}})
  })
  assert.deepEqual(requests,[['identity',null],['identity',null]])
  assert.deepEqual(readFileSync(join(target,name)),packet)
})

test('reject gzip before caching any bytes but accept uncompressed chunked Setup without Content-Length',async t=>{
  const {home,target,name,online,packet}=onlineFixture(t)
  const candidate=await online()
  const chunked={'Transfer-Encoding':'chunked'}
  await assert.rejects(stageRelease(home,candidate,()=>{},async()=>new Response(gzipSync(packet),{
    headers:{...chunked,'Content-Encoding':'gzip'}
  })),error=>{
    assert.match(error.message,/编码/)
    assert.match(error.message,/gzip/)
    assert.match(error.message,/HTTP 200/)
    return true
  })
  assert.equal(existsSync(join(target,name)),false)
  const partial=join(target,'.download-'+candidate.packet.sha256)
  if (existsSync(partial)) assert.equal(readFileSync(partial).length,0)
  await stageRelease(home,candidate,()=>{},async()=>new Response(packet,{headers:chunked}))
  assert.deepEqual(readFileSync(join(target,name)),packet)
})

test('interrupted HTTPS update resumes from the signed payload offset and verifies the whole file',async t=>{
  const {home,target,name,online,packet}=onlineFixture(t)
  const candidate=await online()
  const start=71537
  const interrupted=async()=>new Response(packet.subarray(0,start))
  await assert.rejects(stageRelease(home,candidate,()=>{},interrupted),/未完成/)
  assert.equal(existsSync(join(target,name)),false)
  assert.equal(existsSync(join(target,'release.json')),false)
  let resumeHeaders
  const resume=async(_url,init)=>{
    resumeHeaders=new Headers(init.headers)
    return new Response(packet.subarray(start),{status:206,headers:{
      'Content-Range':'bytes '+start+'-'+(packet.length-1)+'/'+packet.length,
      'Content-Length':String(packet.length-start)
    }})
  }
  const seen=[]
  const phases=[]
  await stageRelease(home,candidate,(x,phase)=>{seen.push(x);phases.push(phase)},resume)
  assert.equal(resumeHeaders.get('accept-encoding'),'identity')
  assert.equal(resumeHeaders.get('range'),'bytes='+start+'-')
  const verifying=phases.indexOf('verify')
  assert.ok(verifying>=2 && phases.slice(0,verifying).every(p=>p==='download'))
  assert.ok(phases.slice(verifying).every(p=>p==='verify'))
  assert.equal(seen[verifying-1],1)
  assert.equal(seen[verifying],0)
  assert.ok(seen.slice(verifying+1).some(n=>n>0 && n<1))
  assert.equal(seen[0],start/packet.length)
  assert.equal(seen.at(-1),1)
  assert.deepEqual(readFileSync(join(target,name)),packet)
  assert.deepEqual(readdirSync(target).sort(),[name,'release.json','release.json.sig'].sort())
})

test('resuming: invalid 206 length or gzip 200 replacing a Range request must preserve the cached prefix',async t=>{
  const {home,target,online,packet}=onlineFixture(t)
  const candidate=await online()
  const partial=join(target,'.download-'+candidate.packet.sha256)
  const prefix=packet.subarray(0,1000)
  await assert.rejects(stageRelease(home,candidate,()=>{},async()=>new Response(prefix)),/未完成/)
  const wrongLength=async()=>new Response(packet.subarray(1000,1300),{status:206,headers:{
    'Content-Range':'bytes 1000-1499/'+packet.length,'Content-Length':'300'
  }})
  await assert.rejects(stageRelease(home,candidate,()=>{},wrongLength),error=>{
    assert.match(error.message,/长度/)
    assert.match(error.message,/HTTP 206/)
    assert.match(error.message,/\b500\b/)
    assert.match(error.message,/\b300\b/)
    return true
  })
  assert.deepEqual(readFileSync(partial),prefix)
  const ignoredRange=async()=>new Response(gzipSync(packet),{headers:{'Content-Encoding':'gzip'}})
  await assert.rejects(stageRelease(home,candidate,()=>{},ignoredRange),/gzip/)
  assert.deepEqual(readFileSync(partial),prefix)
})

test('resuming: never append unrelated bytes, retry without Range on 416 and replace on full 200',async t=>{
  for(const fallback of [200,416]) {
    const {home,target,name,online,packet}=onlineFixture(t)
    const candidate=await online()
    await assert.rejects(stageRelease(home,candidate,()=>{},async()=>new Response('corrupt')),/未完成/)
    const wrong=async()=>new Response('abc',{status:206,headers:{'Content-Range':'bytes 1-3/4'}})
    await assert.rejects(stageRelease(home,candidate,()=>{},wrong),/续传范围/)
    const cross=async()=>Response.redirect('https://wrong.invalid/setup.exe')
    await assert.rejects(stageRelease(home,candidate,()=>{},cross),/同源/)
    assert.equal(existsSync(join(target,name)),false)
    const requests=[],download=[]
    await stageRelease(home,candidate,(x,phase)=>{ if (phase==='download') download.push(x) },async(_url,init)=>{
      const headers=new Headers(init.headers)
      const range=headers.get('range')
      requests.push([range,headers.get('accept-encoding')])
      if(range && fallback===416) return new Response(null,{status:416})
      return new Response(packet)
    })
    assert.deepEqual(download.slice(0,2),[7/packet.length,0])
    assert.equal(download.at(-1),1)
    const ranges=fallback===416?['bytes=7-',null]:['bytes=7-']
    assert.deepEqual(requests,ranges.map(range=>[range,'identity']))
    assert.deepEqual(readFileSync(join(target,name)),packet)
  }
})

test('corrupt resumed prefix is rejected and cleared; a linked partial file cannot be overwritten',async t=>{
  const {home,target,name,share,online,packet,fetcher}=onlineFixture(t)
  const candidate=await online()
  await assert.rejects(stageRelease(home,candidate,()=>{},async()=>new Response('bad')),/未完成/)
  await assert.rejects(stageRelease(home,candidate,()=>{},async()=>new Response(packet.subarray(3),{
    status:206,headers:{'Content-Range':'bytes 3-'+(packet.length-1)+'/'+packet.length}
  })),/校验失败/)
  assert.deepEqual(readdirSync(target),[])
  const link=join(target,'.download-'+candidate.packet.sha256)
  const external=join(share,'external')
  writeFileSync(external,'keep')
  linkSync(external,link)
  await assert.rejects(stageRelease(home,candidate,()=>{},fetcher),/链接/)
  assert.equal(readFileSync(external,'utf8'),'keep')
  unlinkSync(link)
  await stageRelease(home,candidate,()=>{},fetcher)
  assert.deepEqual(readFileSync(join(target,name)),packet)
})

test('import a Setup with signed sidecars, preserve HTTPS selection and always verify the actual selection',async t=>{
  const {home,target,name,share,online,packet,key,source,version}=onlineFixture(t)
  await online()
  const file=join(share,name)
  const select=()=>checkInstaller(file,'5.0.0',key)
  const candidate=await select()
  assert.equal(await checkInstaller(file,version,key),null)
  await stageRelease(home,candidate,()=>{})
  assert.deepEqual(readFileSync(join(target,name)),packet)
  const other=join(share,'other.exe')
  writeFileSync(other,packet)
  await assert.rejects(checkInstaller(other,'5.0.0',key),/文件名/)
  writeFileSync(file,Buffer.alloc(packet.length,0x42))
  await assert.rejects(stageRelease(home,await select(),()=>{}),/校验失败/)
  writeFileSync(source+'.sig','bad')
  await assert.rejects(select(),/签名/)
  unlinkSync(source+'.sig')
  await assert.rejects(select(),/release[.]json[.]sig/)
  assert.equal(await savedSource(home),DEFAULT_UPDATE_SOURCE)
})

test('a different signed manifest reports its verified version and expected installer, never a version from untrusted bytes',async t=>{
  const {share,home,name,key,release,publish,source}=fixture(t)
  const otherVersion='5.12.0'
  const otherName='PANGEA-Desktop-Setup-'+otherVersion+'-x64.exe'
  publish({version:otherVersion,package:{...release.package,name:otherName}})
  const select=()=>checkInstaller(join(share,name),'5.0.0',key)
  await assert.rejects(select(),error=>{
    assert.match(error.message,/文件名与签名清单不符/)
    assert.ok(error.message.includes(name))
    assert.ok(error.message.includes(otherName))
    assert.ok(error.message.includes('清单版本　'+otherVersion))
    return true
  })
  writeFileSync(source,JSON.stringify({...release,version:'untrusted-value'}))
  await assert.rejects(select(),error=>{
    assert.match(error.message,/签名无效/)
    assert.match(error.message,/清单版本　未确认/)
    assert.doesNotMatch(error.message,/untrusted-value/)
    return true
  })
  assert.equal(existsSync(join(home,'updates')),false)
})

test('closing while checking an HTTPS payload preserves the fully received bytes for a fresh verification',async t=>{
  const {home,target,name,online,packet,fetcher,calls}=onlineFixture(t)
  const candidate=await online()
  await assert.rejects(stageRelease(home,candidate,(_,phase)=>{
    if (phase==='verify') throw Error('CLOSED')
  },fetcher),/CLOSED/)
  assert.equal(existsSync(join(target,name)),false)
  const requests=calls.length
  const progress=[]
  await stageRelease(home,candidate,(fraction,phase)=>progress.push([phase,fraction]),fetcher)
  assert.equal(calls.length,requests)
  assert.deepEqual(progress.slice(0,2),[['download',1],['verify',0]])
  assert.deepEqual(progress.at(-1),['verify',1])
  assert.deepEqual(readFileSync(join(target,name)),packet)
})
