import assert from 'node:assert/strict'
import { generateKeyPairSync, createHash, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_UPDATE_SOURCE, savedSource } from '../../../src/main/installed-update.ts'

// Run the real update controller and real signed-file checks. Replace only
// the OS dialogs, proxy transport and host IPC in this isolated test worker.
const electron = { app:{}, dialog:{}, session:{}, net:{} }
globalThis.pangeaMenuFixture = electron
const hooks = registerHooks({resolve(id,context,next) {
  if (id !== 'electron') return next(id,context)
  const source = 'export const {app,dialog,session,net}=globalThis.pangeaMenuFixture'
  return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)}
}})
const { attachUpdateController, validUpdateAction } = await import('../../../src/main/installed-update-menu.ts')
hooks.deregister()
delete globalThis.pangeaMenuFixture

function setup(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(),'pangea-menu-')))
  const win = Object.assign(new EventEmitter(),{
    isDestroyed:()=>false, setMenu(){ assert.fail('Settings must not reattach the native menu') }, setTitle(){}, getTitle:()=>'', setProgressBar(){}
  })
  t.after(()=>{ win.emit('closed'); rmSync(home,{recursive:true,force:true}) })
  const key = join(home,'key.pem')
  const {privateKey,publicKey} = generateKeyPairSync('ed25519')
  writeFileSync(key,publicKey.export({type:'spki',format:'pem'}))
  const payload = Buffer.from('synthetic setup')
  const version = '5.0.2'
  const name = 'PANGEA-Desktop-Setup-'+version+'-x64.exe'
  const manifest=Buffer.from(JSON.stringify({
    schema_version:1,product:'PANGEA Desktop',profile:'installed',channel:'stable',platform:'win32',arch:'x64',
    version,package:{name,size:payload.length,sha256:createHash('sha256').update(payload).digest('hex')}
  }))
  const signature = sign(null,manifest,privateKey).toString('base64')+'\n'
  const assets = {'installed-latest.json':JSON.stringify({version}), 'release.json':manifest,'release.json.sig':signature,[name]:payload}
  for (const [filename,bytes] of Object.entries(assets)) writeFileSync(join(home,filename),bytes)
  const events={urls:[], dialogs:[], answers:[], files:[], quit:0}
  const network = {
    async setProxy(config) { assert.deepEqual(config,{mode:'system'}) },
    async fetch(url,options) {
      events.urls.push(url)
      assert.equal(options.redirect,'manual')
      const u=new URL(url)
      const filename=(u.searchParams.get('path')??u.pathname).split('/').at(-1)
      return new Response(assets[filename])
    }
  }
  electron.session.fromPartition=(id,options)=>{
    assert.equal(id,'pangea-setup-https')
    assert.equal(options.cache,false)
    return network
  }
  electron.net.request=options=>{
    assert.equal(options.session,network)
    assert.equal(options.credentials,'omit')
    const request=new EventEmitter()
    request.abort=()=>{}
    request.setHeader=()=>{}
    request.end=async()=>{
      try {
        const response=await network.fetch(options.url,options)
        if (response.status===302) {
          request.emit('redirect',302,'GET',response.headers.get('location'))
          return
        }
        request.emit('response',Object.assign(Readable.fromWeb(response.body),{
          headers:Object.fromEntries(response.headers),statusCode:response.status
        }))
      } catch(error) { request.emit('error',error) }
    }
    return request
  }
  electron.dialog.showOpenDialog=async (_,options)=>{
    events.files.push(options.filters[0].extensions)
    return {filePaths:[join(home,options.filters[0].extensions[0]==='exe'?name:'release.json')]}
  }
  electron.dialog.showMessageBox=async (_,options)=>{
    events.dialogs.push(options)
    return {response:events.answers.shift()??1}
  }
  electron.app.quit=()=>events.quit++
  const update=attachUpdateController(win,home,'5.0.0',key)
  return {home,update,win,network,events,assets,version,name,payload}
}

test('renderer actions cannot pass arbitrary file paths or invoke startup',()=>{
  for(const action of ['check','import','choose','default']) {
    assert.ok(validUpdateAction(action))
    assert.ok(!validUpdateAction(action,'C:/malicious.exe'))
  }
  assert.ok(!validUpdateAction('startup'))
  assert.ok(!validUpdateAction('custom','http://intranet/'))
  assert.ok(validUpdateAction('custom','https://intranet/installed-latest.json'))
})

test('fresh install uses the built-in HTTPS service, asks before download and never opens a picker',async t=>{
  const {home,update,events}=setup(t)
  await update('check')
  assert.equal(events.urls[0],DEFAULT_UPDATE_SOURCE)
  assert.equal(events.urls.length,3)
  assert.deepEqual(events.files,[])
  assert.deepEqual(events.dialogs.map(d=>d.buttons[0]),['下载更新'])
  assert.equal(await savedSource(home),DEFAULT_UPDATE_SOURCE)
  assert.equal(events.quit,0)
})

test('startup is silent on network failure and discards a late reply after a manual import',async t=>{
  const {home,update,events,network}=setup(t)
  const get=network.fetch
  network.fetch=async()=>{ throw Error('unreachable') }
  await update('startup')
  assert.equal(events.dialogs.length,0)
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  network.fetch=async(...args)=>{started.resolve(); await gate.promise; return get(...args)}
  const pending=update('startup')
  await started.promise
  await update('import')
  gate.resolve()
  await pending
  assert.deepEqual(events.files,[['exe']])
  assert.deepEqual(events.dialogs.map(d=>d.buttons[0]),['退出并安装'])
  assert.equal(await savedSource(home),undefined)
})

test('the Electron request passes a redirect to validation before visiting the next host',async t=>{
  const {update,events,network}=setup(t)
  const calls=[]
  network.fetch=async url=>{
    calls.push(url)
    return Response.redirect('https://another.example.org/installed-latest.json',302)
  }
  await update('check')
  assert.deepEqual(calls,[DEFAULT_UPDATE_SOURCE])
  assert.match(events.dialogs.at(-1).detail,/同源/)
})

test('custom HTTPS source needs native confirmation, signed metadata and can be reset',async t=>{
  const {home,update,events,assets}=setup(t)
  const custom='https://files.example.org/team/installed-latest.json'
  await update('custom',custom)
  assert.equal(events.urls.length,0)
  events.answers.push(0,1)
  await update('custom',custom)
  assert.equal(await savedSource(home),custom)
  await update('import')
  assert.equal(await savedSource(home),custom)
  const old=assets['release.json.sig']
  assets['release.json.sig']='bad signature'
  await update('default')
  assert.equal(events.dialogs.at(-1).type,'error')
  assert.equal(await savedSource(home),custom)
  assets['release.json.sig']=old
  await update('default')
  assert.equal(await savedSource(home),DEFAULT_UPDATE_SOURCE)
  await update('choose')
  assert.equal(await savedSource(home),join(home,'release.json'))
})

test('busy then retry: one verified download, exactly one confirmed shutdown, no external filename in IPC',async t=>{
  const {home,update,events,name,payload,version}=setup(t)
  const messages=[],statuses=['busy','scheduled']
  const oldSend=Object.getOwnPropertyDescriptor(process,'send')
  const oldConnected=Object.getOwnPropertyDescriptor(process,'connected')
  t.after(()=>{
    for (const [k,v] of [['send',oldSend],['connected',oldConnected]]) {
      if (v) Object.defineProperty(process,k,v)
      else delete process[k]
    }
  })
  Object.defineProperty(process,'connected',{value:true,configurable:true})
  Object.defineProperty(process,'send',{configurable:true,value:(message,_handle,_options,done)=>{
    messages.push(message)
    done()
    if(message.kind==='install-update') {
      queueMicrotask(()=>process.emit('message',{kind:'update-result',id:message.id,status:statuses.shift()}))
    }
  }})
  events.answers.push(0,0,0)
  await update('check')
  assert.deepEqual(events.dialogs.map(d=>d.buttons[0]),['下载更新','退出并安装','重试安装'])
  assert.deepEqual(messages.map(m=>m.kind),['install-update','install-update','update-confirmed'])
  assert.equal(messages.at(-1).id,messages[1].id)
  assert.deepEqual(Object.keys(messages[1]).sort(),['id','kind','version'])
  assert.equal(events.quit,1)
  assert.deepEqual(readFileSync(join(home,'updates',version,name)),payload)
  assert.equal(existsSync(join(home,'updates','pending.json')),false)
})

// Use a valid embedded proof even in the conflict tests. If the controller
// silently ignored a sidecar, this would produce an install button.
function embedProof({home,name,payload,assets}) {
  const bytes=assets['release.json']
  const length=Buffer.alloc(4)
  length.writeUInt32LE(bytes.length)
  const contents=Buffer.concat([payload,bytes,Buffer.from(assets['release.json.sig']),length,Buffer.from('PANGEA-OFFLINE-1')])
  writeFileSync(join(home,name),contents)
  return contents
}

test('import shows the signed source, selected file and manifest version for legacy sidecars and a single Setup',async t=>{
  const f=setup(t)
  const {home,name,version,events,update,payload}=f
  await update('import')
  const external=events.dialogs.pop()
  assert.equal(external.buttons[0],'退出并安装')
  assert.match(external.detail,/同目录的 release\.json 和 release\.json\.sig/)
  assert.ok(external.detail.includes(name))
  assert.ok(external.detail.includes('清单版本　'+version))
  embedProof(f)
  rmSync(join(home,'release.json'))
  rmSync(join(home,'release.json.sig'))
  await update('import')
  const embedded=events.dialogs.pop()
  assert.equal(embedded.buttons[0],'退出并安装')
  assert.match(embedded.detail,/安装包内嵌清单与签名/)
  assert.ok(embedded.detail.includes(name))
  assert.ok(embedded.detail.includes('清单版本　'+version))
  assert.deepEqual(readFileSync(join(home,'updates',version,name)),payload)
  assert.equal(await savedSource(home),undefined)
  assert.deepEqual(events.urls,[])
  assert.equal(events.quit,0)
})

test('a stale sidecar, invalid signature or mismatched bytes block import and identify the conflicting files',async t=>{
  const f=setup(t)
  const {home,name,version,events,update,payload,assets}=f
  await update('check')
  const requests=events.urls.length
  events.dialogs.length=0
  const manifest=join(home,'release.json')
  const signature=join(home,'release.json.sig')
  const embedded=embedProof(f)
  const rejected=async (reason,knownVersion=false)=>{
    await update('import')
    assert.equal(events.dialogs.length,1)
    const failure=events.dialogs.pop()
    assert.equal(failure.type,'error')
    assert.equal(failure.buttons,undefined)
    assert.match(failure.detail,reason)
    assert.ok(failure.detail.includes(name))
    assert.match(failure.detail,/同目录的 release\.json 和 release\.json\.sig/)
    assert.ok(failure.detail.includes('清单版本　'+(knownVersion?version:'未确认')))
    assert.equal(events.quit,0)
    assert.equal(events.urls.length,requests)
    assert.equal(await savedSource(home),DEFAULT_UPDATE_SOURCE)
    assert.equal(existsSync(join(home,'updates',version,name)),false)
    assert.equal(existsSync(join(home,'updates','pending.json')),false)
  }
  rmSync(signature)
  await rejected(/缺少 release\.json\.sig。/)
  writeFileSync(signature,assets['release.json.sig'])
  rmSync(manifest)
  await rejected(/缺少 release\.json。/)
  writeFileSync(manifest,assets['release.json'])
  writeFileSync(signature,'invalid')
  await rejected(/签名无效/)
  writeFileSync(signature,assets['release.json.sig'])
  await rejected(new RegExp('大小.*'+payload.length+' 字节，实际为 '+embedded.length+' 字节'),true)
  writeFileSync(join(home,name),Buffer.alloc(payload.length,0x41))
  await rejected(/SHA-256 校验失败/,true)
})
