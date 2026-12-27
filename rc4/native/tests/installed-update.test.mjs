import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { UpdateAdmission } from '../../plugins/dsh-pangea-product/update-admission.js'
import { checkRelease, newerVersion, savedSource, stageRelease } from '../../../src/main/installed-update.ts'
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
  return {home,root,share,target,name,version,source,packet,release,publish,check}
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
