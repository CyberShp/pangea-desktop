import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { browserCookie } from '../probe.mjs'
import { startHost } from '../launcher.mjs'
import { isolatedEnvironment } from '../isolation.mjs'
import { prepareAcpSettings } from '../acp-settings.mjs'

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'pangea-agent-discovery-'))
  for (const key of ['PANGEA_RC4_INSTANCE_ROOT','PANGEA_ACP_RUNTIME_CONFIG']) {
    const old = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  t.after(() => rmSync(root, {recursive:true,force:true}))
  process.env.PANGEA_RC4_INSTANCE_ROOT = join(root,'instances')
  const env = isolatedEnvironment('workbench',true)
  const bin = join(root,'程序 bin')
  const home = join(root,'private-user')
  const data = join(home,'.local','share')
  const settings = join(env.DSH_HOME,'dsh-pangea-companion','acp-runtime-v1.json')
  for (const sub of [bin,data,join(home,'.config')]) mkdirSync(sub,{recursive:true})
  const agentProfile = {USERPROFILE:home, APPDATA:join(home,'Roaming'),
    PATH:[env.PANGEA_WORKSPACE_ROOT,bin].join(delimiter), SSH_AUTH_SOCK:'private-socket', NODE_OPTIONS:'--invalid'}
  const windows = process.platform === 'win32'
  const cli = (name, folder = bin) => {
    const file = join(folder, name+(windows ? '.cmd' : ''))
    const probe = join(bin,'verify.mjs')
    writeFileSync(file, windows
      ? '@echo off\r\nnode.exe "%~dp0verify.mjs" %*\r\n'
      : '#!/bin/sh\nexec "'+process.execPath+'" "'+probe+'" "$@"\n',{mode:0o700})
    return file
  }
  return {root,env,bin,home,data,settings,agentProfile,cli}
}

test('saved commands and disabled entries win, missing entries are discovered without updating the settings file', async t => {
  const {env,cli,settings,agentProfile} = fixture(t)
  const custom = cli('custom')
  const open = cli('opencode')
  cli('nga')
  cli('codeagent')
  mkdirSync(join(env.DSH_HOME,'dsh-pangea-companion'))
  const saved = JSON.stringify({version:1,providers:{
    'pangea-codeagent':{command:custom,args:['acp','--custom']},
    'pangea-nga':{available:false},
  }})
  writeFileSync(settings,saved)
  await prepareAcpSettings(env,agentProfile)
  const raw = env.PANGEA_ACP_RUNTIME_CONFIG
  const {providers} = JSON.parse(raw)
  assert.equal(providers['pangea-opencode'].resolved_command.toLowerCase(),open.toLowerCase())
  assert.equal(providers['pangea-nga'].available,false)
  assert.equal(providers['pangea-codeagent'].resolved_command,custom)
  assert.ok(providers['pangea-codeagent'].args.includes('--custom'))
  assert.equal(readFileSync(settings,'utf8'),saved)
  assert.doesNotMatch(raw,/private-user|private-socket|NODE_OPTIONS/)
})

test('real host discovers a CLI without settings, reads login and models from user home and rescans installs/removals', async t => {
  const {root,env,bin,home,data,settings,agentProfile,cli} = fixture(t)
  const peer = fileURLToPath(new URL('../node_modules/dsh-pangea-acp/tests/peer.mjs',import.meta.url))
  writeFileSync(join(data,'login'),'fixture login')
  writeFileSync(join(home,'.config','model'),'fixture/default')
  writeFileSync(join(bin,'verify.mjs'),`
    import assert from 'node:assert/strict'
    import {readFileSync} from 'node:fs'
    import {join} from 'node:path'
    import {pathToFileURL} from 'node:url'
    const env = process.env
    assert.equal(process.argv[2],'acp')
    assert.equal(process.cwd(),${JSON.stringify(env.PANGEA_WORKSPACE_ROOT)})
    assert.equal(env.PANGEA_DATA_ROOT,${JSON.stringify(env.PANGEA_DATA_ROOT)})
    assert.equal(env.TEMP,${JSON.stringify(env.TEMP)})
    assert.equal(env.HOME,${JSON.stringify(home)})
    assert.equal(env.SSH_AUTH_SOCK,undefined)
    assert.equal(env.DSH_HOME,undefined)
    assert.equal(readFileSync(join(env.XDG_DATA_HOME,'login'),'utf8'),'fixture login')
    assert.equal(readFileSync(join(env.XDG_CONFIG_HOME,'model'),'utf8'),'fixture/default')
    process.argv.splice(2,process.argv.length,${JSON.stringify(root)},'user-wire')
    await import(pathToFileURL(${JSON.stringify(peer)}))
  `)
  const codeagent = cli('codeagent')
  cli('nga',env.PANGEA_WORKSPACE_ROOT)
  const host = await startHost({instance:'workbench', acp:true, agentProfile})
  try {
    assert.deepEqual(host.evidence.acpProviders,['pangea-codeagent'])
    assert.equal(existsSync(join(root,'user-wire.jsonl')),false)
    const cookie = await browserCookie(host.entry)
    const origin = new URL(host.entry).origin
    async function request(body) {
      const url = new URL('/api/pangea-companion/acp-settings'+(body?'':'?view=providers'),origin)
      const res = await fetch(url,{method:body?'POST':'GET',headers:{origin,cookie,'content-type':'application/json'},
        body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)})
      const result = await res.json()
      assert.equal(res.status,200,result.error)
      assert.doesNotMatch(JSON.stringify(result),/private-user|private-socket|fixture login/)
      return result
    }
    const listed = async body => (await request(body)).providers.filter(p=>p.registered && p.available).map(p=>p.id)
    const models = async id => (await request({action:'models',provider_id:id,cwd:env.PANGEA_WORKSPACE_ROOT})).models.map(m=>m.id)
    assert.deepEqual(await listed(),['pangea-codeagent'])
    assert.ok((await models('pangea-codeagent')).includes('fixture/default'))
    rmSync(codeagent)
    assert.deepEqual(await listed({action:'rediscover'}),[])
    cli('opencode')
    cli('nga')
    assert.deepEqual(await listed({action:'rediscover'}),['pangea-nga','pangea-opencode'])
    assert.deepEqual(await listed(),['pangea-nga','pangea-opencode'])
    for (const id of ['pangea-nga','pangea-opencode']) assert.ok((await models(id)).includes('fixture/test'))
    const methods = readFileSync(join(root,'user-wire.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line).method)
    assert.deepEqual(methods,Array(3).fill(['initialize','session/new']).flat())
    assert.equal(existsSync(settings),false)
    mkdirSync(join(env.DSH_HOME,'dsh-pangea-companion'),{recursive:true})
    const corrupted = JSON.stringify({version:1,providers:{
      'pangea-opencode':{args:7, command:'bad-override-marker'},
      'pangea-nga':{command:'nga',args:['acp']},
    }})
    writeFileSync(settings,corrupted)
    const rescanned = await request({action:'rediscover'})
    const broken = rescanned.providers.find(p => p.id === 'pangea-opencode')
    assert.equal(broken.resolution_status,'invalid_provider')
    assert.equal(broken.registered,false)
    assert.doesNotMatch(JSON.stringify(rescanned),/bad-override-marker/)
    assert.deepEqual(await listed(),['pangea-nga'])
    assert.ok((await models('pangea-nga')).includes('fixture/test'))
    assert.equal(readFileSync(settings,'utf8'),corrupted)
    writeFileSync(settings,JSON.stringify({version:1,providers:{}}))
    assert.deepEqual(await listed({action:'rediscover'}),['pangea-nga','pangea-opencode'])
  } finally {
    await host.stop()
  }
})
