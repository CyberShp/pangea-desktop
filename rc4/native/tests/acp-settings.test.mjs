import assert from 'node:assert/strict'
import { test } from 'node:test'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareAcpSettings } from '../acp-settings.mjs'
import { browserCookie } from '../probe.mjs'
import { startHost } from '../launcher.mjs'
import { isolatedEnvironment } from '../isolation.mjs'

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pangea-acp-settings-')))
  const vars = ['PANGEA_RC4_INSTANCE_ROOT','PANGEA_ACP_RUNTIME_CONFIG']
  for (const key of vars) {
    const old = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  process.env.PANGEA_RC4_INSTANCE_ROOT = root
  const instance = 'profile'
  const env = isolatedEnvironment(instance, true)
  const file = join(env.DSH_HOME,'dsh-pangea-companion','acp-runtime-v1.json')
  mkdirSync(dirname(file))
  return {env, root, file, instance}
}

const settings = providers => JSON.stringify({version:1, providers})
const provider = 'pangea-opencode'

test('no implicit Agent availability or credentials and explicit host configuration wins', async t => {
  const {env,file} = fixture(t)
  assert.equal(env.PANGEA_ACP_RUNTIME_CONFIG,undefined)
  await prepareAcpSettings(env)
  const disabled = JSON.parse(env.PANGEA_ACP_RUNTIME_CONFIG).providers
  assert.equal(Object.keys(disabled).length,3)
  for (const entry of Object.values(disabled)) assert.deepEqual(entry,{available:false})
  const explicit = settings({[provider]:{command:process.execPath,args:['acp']}})
  writeFileSync(file,'broken')
  process.env.PANGEA_ACP_RUNTIME_CONFIG = explicit
  const first = isolatedEnvironment('profile',true)
  await prepareAcpSettings(first)
  assert.equal(first.PANGEA_ACP_RUNTIME_CONFIG,explicit)
})

test('redirects and hard links cannot supply persisted ACP commands', async t => {
  for (const kind of ['hard',...(process.platform === 'win32' ? [] : ['symlink'])]) {
    const {root,env,file} = fixture(t)
    const source = join(root,'outside')
    writeFileSync(source,settings({[provider]:{command:process.execPath}}))
    if (kind === 'hard') linkSync(source,file)
    else symlinkSync(source,file)
    await prepareAcpSettings(env)
    const {providers} = JSON.parse(env.PANGEA_ACP_RUNTIME_CONFIG)
    assert.equal(Object.keys(providers).length,3)
    assert.ok(Object.values(providers).every(p => !p.available && p.resolution_status === 'invalid_settings'))
    assert.equal(readFileSync(source,'utf8'),settings({[provider]:{command:process.execPath}}))
  }
})

test('malformed JSON or envelope disables every Agent without modifying the source', async t => {
  for (const raw of ['{broken',settings([]),settings(null),JSON.stringify({version:2,providers:{}})]) {
    const {env,file} = fixture(t)
    writeFileSync(file,raw)
    await prepareAcpSettings(env)
    const providers = Object.values(JSON.parse(env.PANGEA_ACP_RUNTIME_CONFIG).providers)
    assert.equal(providers.length,3)
    assert.ok(providers.every(p=>!p.available && p.resolution_status === 'invalid_settings'))
    assert.equal(readFileSync(file,'utf8'),raw)
  }
})

test('a saved path is resolved in isolation without trusting previous status, env or a workspace command', async t => {
  const {env,file} = fixture(t)
  const unsafe = join(env.PANGEA_WORKSPACE_ROOT,'agent.exe')
  writeFileSync(unsafe,'placeholder',{mode:0o700})
  const raw = settings({
    [provider]:{command:process.execPath,args:['acp'],resolved_command:unsafe,env:{TOKEN:'discard'},login_status:'stale'},
    'pangea-nga':{command:unsafe,args:['acp']},
    'pangea-codeagent':{command:'./agent',args:['acp']},
  })
  writeFileSync(file,raw)
  await prepareAcpSettings(env)
  const items = JSON.parse(env.PANGEA_ACP_RUNTIME_CONFIG).providers
  assert.equal(items[provider].available,true)
  assert.equal(items[provider].resolved_command,process.execPath)
  assert.equal(items[provider].login_status,'not_checked')
  assert.deepEqual(items[provider].args,['acp'])
  assert.equal(items[provider].env,undefined)
  assert.equal(items['pangea-nga'].available,false)
  assert.equal(items['pangea-codeagent'].available,false)
  assert.equal(readFileSync(file,'utf8'),raw)
})

test('authenticated workbench saves a command, restart registers it and model discovery reaches the selected ACP child', async t => {
  const {env,root,file,instance} = fixture(t)
  const peer = fileURLToPath(new URL('../node_modules/dsh-pangea-acp/tests/peer.mjs',import.meta.url))
  const args = [peer, root, 'wire']
  let host
  async function connect() {
    host = await startHost({instance,acp:true})
    const cookie = await browserCookie(host.entry)
    const origin = new URL(host.entry).origin
    return async body => {
      const res = await fetch(new URL('/api/pangea-companion/acp-settings',origin),{
        method:body?'POST':'GET',headers:{origin,cookie,'Content-Type':'application/json'},
        body:body ? JSON.stringify(body) : undefined, redirect:'manual',signal:AbortSignal.timeout(20000),
      })
      const data = await res.json()
      assert.equal(res.status,200,data.error)
      return data
    }
  }
  try {
    const damaged = '{"version":1,"providers": {unreadable-marker'
    writeFileSync(file,damaged)
    let request = await connect()
    assert.deepEqual(host.evidence.acpProviders,[])
    const before = await request()
    assert.ok(before.providers.every(p => !p.available && !p.registered && p.resolution_error))
    assert.equal(JSON.stringify(before).includes('unreadable-marker'),false)
    assert.equal(readFileSync(file,'utf8'),damaged)
    const providers = Object.fromEntries(before.providers.map(p => [p.id,{command:p.command,args:p.args}]))
    providers[provider] = {command:process.execPath,args}
    const saved = await request({action:'save',config:{version:1,providers}})
    assert.equal(saved.restart_required,true)
    const disk = readFileSync(file,'utf8')
    await host.stop()
    request = await connect()
    assert.deepEqual(host.evidence.acpProviders,[provider])
    const current = (await request()).providers.find(p=>p.id===provider)
    assert.equal(current.registered,true)
    assert.equal(current.resolved_command,process.execPath)
    assert.deepEqual(current.args,args)
    const result = await request({action:'models',provider_id:provider,cwd:env.PANGEA_WORKSPACE_ROOT})
    assert.deepEqual(result.models.map(m=>m.id).sort(),['fixture/default','fixture/test'])
    assert.deepEqual(readFileSync(join(root,'wire.jsonl'),'utf8').trim().split('\n').map(x=>JSON.parse(x).method).slice(0,2),
      ['initialize','session/new'])
    assert.equal(readFileSync(file,'utf8'),disk)
  } finally {
    await host?.stop()
  }
})

test('precision reuses user-only OpenCode discovery, excludes other provider settings and checks again after removal', async t => {
  const {root,env} = fixture(t)
  const {unlinkSync} = await import('node:fs')
  const {precisionLauncher, semanticUserEnv} = await import('dsh-pangea-companion/desktop-user')
  const hostHome = process.env.HOME
  const bin = join(root,'user bin')
  const file = join(bin, process.platform === 'win32' ? 'opencode.exe' : 'opencode')
  mkdirSync(bin)
  writeFileSync(file,'discovery-only',{mode:0o700})
  const profile = {PATH:bin,HOME:root,USERPROFILE:root,OPENCODE_HOME:join(root,'open'),CODEX_HOME:join(root,'codex'),
    NGA_HOME:join(root,'other-provider'),REMOTE_TOKEN:'discard',HTTPS_PROXY:'https://example.invalid'}
  await prepareAcpSettings(env,profile)
  const {launch,env:child} = await precisionLauncher()
  assert.equal(realpathSync.native(launch(['run']).program),realpathSync.native(file))
  assert.equal(child.HOME,root)
  assert.equal(child.OPENCODE_HOME,profile.OPENCODE_HOME)
  assert.equal(child.NGA_HOME,undefined)
  assert.equal(child.CODEX_HOME,undefined)
  assert.equal(child.REMOTE_TOKEN,undefined)
  assert.equal(process.env.HOME,hostHome)
  assert.deepEqual(semanticUserEnv(),{HOME:root,USERPROFILE:root,CODEX_HOME:profile.CODEX_HOME,HTTPS_PROXY:profile.HTTPS_PROXY})
  unlinkSync(file)
  await assert.rejects(precisionLauncher(), /未找到可用的 OpenCode/)
  env.PANGEA_PRECISION_OPENCODE = process.execPath
  assert.equal((await precisionLauncher()).launch(['run']).program,process.execPath)
})
