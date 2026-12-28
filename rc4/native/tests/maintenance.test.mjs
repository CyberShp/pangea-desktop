import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,existsSync,writeFileSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {beforeStartup, recoverStartup, importRequest} from '../maintenance.mjs'
import {claimGuard,isolatedEnvironment} from '../isolation.mjs'
import {installAgentTemplate} from '../agent-template.mjs'

function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'repair-'))
  const previous=process.env.PANGEA_RC4_INSTANCE_ROOT
  process.env.PANGEA_RC4_INSTANCE_ROOT=join(base,'instances')
  t.after(()=>{
    if (previous) process.env.PANGEA_RC4_INSTANCE_ROOT=previous
    else delete process.env.PANGEA_RC4_INSTANCE_ROOT
    rmSync(base,{recursive:true,force:true})
  })
  const home=isolatedEnvironment('workbench').HOME
  return {base,home}
}
const put=(file,value)=>{ mkdirSync(dirname(file),{recursive:true});writeFileSync(file,value) }

test('first boot only offers an existing data root, explicit retry keeps the request and the profile lock excludes a second writer',async t=>{
  const {home,base}=fixture(t)
  const profile={LOCALAPPDATA:join(base,'local'), APPDATA:join(base,'roaming')}
  const older=join(profile.LOCALAPPDATA,'PANGEA-v16')
  assert.equal(importRequest(home,base,profile),undefined)
  mkdirSync(join(older,'instances','workbench','work','pangea-data'),{recursive:true})
  assert.equal(importRequest(home,base,profile).message.source,older)
  put(join(home,'dsh','profiles','web','package.json'),'{}')
  assert.equal(importRequest(home,base,profile),undefined)
  const pending=join(home,'.legacy-import.json')
  put(pending,JSON.stringify({source:older}))
  await beforeStartup(base,profile,async message=>{
    assert.equal(message.roaming,profile.APPDATA)
    assert.throws(()=>claimGuard(home),/INSTANCE_LOCKED/)
    return 'retry'
  })
  assert.equal(existsSync(pending),true)
  await beforeStartup(base,profile,async()=> 'done')
  assert.equal(existsSync(pending),false)
  put(pending,'malformed')
  await beforeStartup(base,profile,async message=>{
    assert.equal(message.action,'invalid-request')
    return 'dismiss'
  })
  assert.equal(existsSync(pending),false)
})
test('declining repair never alters a user edit, consent keeps a separate backup and restores the template',async t=>{
  const {base,home}=fixture(t)
  const source=join(base,'template')
  const rel='src/pangea_agent/__init__.py'
  put(join(source,rel),'# standard')
  installAgentTemplate(source,home)
  const edited=join(home,'work',rel)
  put(edited,'# personal')
  assert.equal(await recoverStartup('AGENT_TEMPLATE_LOCAL_CHANGES',async message=>{
    assert.deepEqual(message.paths,[rel])
    return 'dismiss'
  },source),false)
  assert.equal(readFileSync(edited,'utf8'),'# personal')
  let backup
  assert.equal(await recoverStartup('AGENT_TEMPLATE_LOCAL_CHANGES',async message=>{
    if (message.action==='template') return 'restore'
    backup=message.backupDir
    return 'done'
  },source),true)
  assert.equal(readFileSync(join(backup,'files',rel),'utf8'),'# personal')
  assert.equal(readFileSync(edited,'utf8'),'# standard')
  assert.equal(await recoverStartup('UNEXPECTED_DEFAULT_MODEL',async message=>{
    assert.equal(message.action,'readonly')
    return 'restore'
  },source),false)
})

test('incomplete publication stays read-only even if the operator dismisses the retry',async t=>{
  const {base,home}=fixture(t)
  const source=join(base,'previous')
  const stage=join(home,'.pangea-legacy-import-v1')
  put(join(stage,'started.json'),JSON.stringify({source}))
  put(join(stage,'prepared.json'),'{}')
  const messages=[]
  assert.equal(await beforeStartup(base,{},async message=>{messages.push(message);return 'dismiss'}),false)
  assert.equal(messages[0].source,source)
  assert.equal(messages[1].reason,'IMPORT_INCOMPLETE')
})
