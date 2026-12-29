import assert from 'node:assert/strict'
import test from 'node:test'
import { cp, link, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { installBuildProviders } from '../build-providers.js'
import { buildSkills } from '../build-skill.js'

const kit = join(import.meta.dirname,'../../../../examples/intranet-build/skill/company-build')
const identity = {
  build_id:'build-1', request_id:'request-1', job_id:'job-1',
  package_id:'pkg', package_sha256:'a'.repeat(64), artifact_ref:'archived',
}
const input = { ...identity, offset:3 }
const python = join(import.meta.dirname, '../../../runtime', process.platform === 'win32' ? 'python/python.exe' : 'env/bin/python')
const prelude = `
import sys, os, json
from pathlib import Path
data = json.load(sys.stdin)
target = Path(os.environ['PANGEA_FETCH_TARGET'])
assert target.is_absolute() and target.stat().st_size == data["offset"]
assert not set(os.environ).intersection(('DSH_HOME', 'PANGEA_DATA_ROOT', 'PYTHONPATH'))
assert sys.flags.isolated and Path(os.environ['PANGEA_BUILD_STATE_DIR']).is_dir()
`

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(),'pangea-fetch-')))
  t.after(()=>rm(home,{recursive:true,force:true}))
  for (const [key,value] of Object.entries({DSH_HOME:home,PANGEA_PYTHON:python})) {
    const old = process.env[key]
    t.after(()=>{ if (old === undefined) delete process.env[key]; else process.env[key]=old })
    process.env[key]=value
  }
  const dir = join(home,'skills/company-build')
  await cp(kit,dir,{recursive:true})
  const script = join(dir,'scripts/fetch.py')
  const target = join(home,'部分 文件.part')
  const path = join(dir,'SKILL.md')
  const skill = { name:'company-build', path, provider:'pangea-native', invocation:{userInvocable:true},
    content:(await readFile(path,'utf8')).trimEnd() }
  const handlers = new Map()
  let binding
  const ctx = {
    on:(name,fn)=>handlers.set(name,fn), effect:fn=>fn(), agents:{list:()=>[]},
    skills:{list:async()=>[skill],get:async()=>skill},
    serial:async name=>{ assert.equal(name,'pangea/build-guard'); return binding ? [binding] : [] },
  }
  installBuildProviders(ctx)
  const discover = () => buildSkills(ctx,AbortSignal.timeout(2000))
  const bind = async (code, main_package) => {
    await writeFile(script,prelude + code)
    await writeFile(target,'abc')
    const [{descriptor}] = await discover()
    assert.equal(descriptor.fetch,true)
    assert.deepEqual(descriptor.tools,['start','status','artifacts','cancel'])
    binding = { kind:'skill', provider_id:descriptor.id, provider:descriptor.name, main_package,
      tools:Object.fromEntries(descriptor.tools.map(name=>[name,name])) }
    return descriptor
  }
  const run = opts=>handlers.get('pangea/build-fetch')({provider_id:binding.provider_id,input,target,...opts})
  const invoke = opts=>handlers.get('pangea/build-invoke')({provider_id:binding.provider_id,action:'start',tool:'start',input:{},...opts})
  return {home, dir, target, run, invoke, discover, bind, script, revoke:()=>handlers.get('pangea/build-guard-changed')([])}
}

test('build and transfer adapters forward only exact fixed codes, including retries and both range spellings', async t=>{
  const {dir,invoke,run,bind} = await fixture(t)
  const entry = join(dir,'scripts/start.py')
  for (const code of ['PLATFORM_NETWORK','ARTIFACT_QUERY_FAILED','CHECKOUT_QUERY_FAILED','FETCH_NETWORK','INVALID_BUILD_PARAMETERS',
    'BUILD_NOT_BOUND','BUILD_BINDING_MISMATCH','REQUEST_CONFLICT','ARTIFACT_AMBIGUOUS','CHECKOUT_MISMATCH','INVALID_STATE_DIR']) {
    await writeFile(entry,'import sys; sys.exit("'+code+'")')
    await bind('sys.exit("'+code+'")')
    await assert.rejects(invoke(),{code})
    await assert.rejects(run(),{code})
  }
  for (const code of ['RANGE_NOT_SUPPORTED','RANGE_UNSUPPORTED','ARTIFACT_CHANGED','ARTIFACT_EXPIRED','INVALID_FETCH_TARGET','ENOSPC']) {
    await bind('sys.exit("'+code+'")')
    await assert.rejects(run(),{code})
  }
  await writeFile(entry,'import sys; sys.exit("PLATFORM_NETWORK\\nPRIVATE")')
  await bind('sys.exit("PLATFORM_NETWORK PRIVATE")')
  await assert.rejects(invoke(),error=>!error.code && !/PRIVATE|PLATFORM_NETWORK/.test(error.message))
  await assert.rejects(run(),error=>error.code==='FETCH_FAILED' && !error.message.includes('PRIVATE'))
})

test('build state must be a directory, and transfer and build have distinct deadlines', async t=>{
  const {home,dir,run,invoke,bind} = await fixture(t)
  await writeFile(join(dir,'scripts/start.py'),'import time; time.sleep(30)')
  await bind('import time; time.sleep(30)')
  await Promise.all([
    assert.rejects(invoke({signal:AbortSignal.timeout(300)}),{code:'BUILD_TIMEOUT'}),
    assert.rejects(run({signal:AbortSignal.timeout(300),timeout_ms:60000}),{code:'FETCH_TIMEOUT'}),
  ])
  for (const timeout_ms of [30000,0,'1800000',1440*60000+1]) await assert.rejects(run({timeout_ms}),{code:'FETCH_RECEIPT'})
  const state = join(home,'pangea-build-state/company-build')
  await rm(state,{recursive:true,force:true})
  await writeFile(state,'not a directory')
  await assert.rejects(invoke(),{code:'INVALID_STATE_DIR'})
  await assert.rejects(run(),{code:'INVALID_STATE_DIR'})
})

test('platform configuration is fingerprinted and adjusted only in the isolated copy for a matching binding', async t=>{
  const {dir,invoke,run,bind,discover} = await fixture(t)
  const rule = {variant:'hitest',include:['*-hitest.zip'],exclude:['symbols','logs']}
  const config = {private_field:'PRIVATE',main_package:{include:'*.zip',exclude:[],other:true}}
  const applied = {include:rule.include[0],exclude:rule.exclude,other:true}
  for (const name of ['platform.json','scripts/platform.json']) {
    const file = join(dir,name)
    const raw = JSON.stringify(config,null,2)
    const py = 'platform = json.loads(Path("'+name+'").read_text(encoding="utf-8"))\nassert platform["private_field"] == "PRIVATE"\n'
    const transfer = py+'assert platform["main_package"] == json.loads(\''+JSON.stringify(applied)+'\')\nprint(json.dumps({"complete":True}))'
    await writeFile(file,raw)
    await writeFile(join(dir,'scripts/start.py'),[
      'import sys, os, json', 'from pathlib import Path', 'assert json.load(sys.stdin) == {"version":1}',
      'assert "PANGEA_FETCH_TARGET" not in os.environ', 'assert Path(os.environ["PANGEA_BUILD_STATE_DIR"]).is_absolute()',
      py, 'print(json.dumps(platform["main_package"]))',
    ].join('\n'))
    const descriptor = await bind(transfer,rule)
    assert.deepEqual(descriptor.main_package,{include:'string',exclude:'array'})
    assert.doesNotMatch(JSON.stringify(descriptor),/PRIVATE|\.zip|other/)
    const request = {main_package:rule,input:{version:1}}
    assert.deepEqual(await invoke(request),applied)
    assert.equal((await run({main_package:rule,timeout_ms:1440*60000})).complete,true)
    assert.equal(await readFile(file,'utf8'),raw)
    await assert.rejects(invoke(),{code:'BUILD_BINDING_MISMATCH'})
    await assert.rejects(run(),{code:'FETCH_BINDING'})
    const invalid = {...rule,include:['x','y']}
    await bind(transfer,invalid)
    await assert.rejects(invoke({...request,main_package:invalid}),{code:'BUILD_BINDING_MISMATCH'})
    await bind(transfer)
    assert.deepEqual(await invoke({input:request.input}),config.main_package)
    await writeFile(file,raw+'\n')
    assert.notEqual((await discover())[0].descriptor.id,descriptor.id)
    await assert.rejects(invoke(),{code:'BUILD_BINDING_MISMATCH'})
    await rm(file)
  }
  for (const name of ['platform.json','scripts/platform.json']) await writeFile(join(dir,name),'{}')
  assert.deepEqual(await discover(),[])
})

test('only an opted-in Skill consumes the frozen, typed parameters at start', async t=>{
  const {dir, bind, invoke, run, discover} = await fixture(t)
  const manifest = join(dir,'pangea.json')
  const raw = JSON.parse(await readFile(manifest,'utf8'))
  const schema = [
    {key:'manifest_branch',type:'branch',label:'构建基线分支',required:true,options:['master']},
    {key:'build_variant',type:'select',label:'构建变体',options:['debug','hitest'],required:true},
    {key:'parallelism',type:'integer',label:'线程数',min:0,max:4},
    {key:'collect_logs',type:'boolean',label:'收集日志'},
  ]
  const parameters = {manifest_branch:'release/v2',build_variant:'hitest',parallelism:0,collect_logs:false}
  const request = {version:1,build_id:'demo',request_id:'req-1',parameters,
    repositories:[{repo_id:'business',branch:'personal/qa',commit:'1'.repeat(40)}]}
  await writeFile(manifest,JSON.stringify({...raw,parameters:schema}))
  await writeFile(join(dir,'platform.json'),JSON.stringify({main_package:{include:'*.zip'}}))
  const echo = 'import sys,json\nprint(json.dumps(json.load(sys.stdin)))'
  for (const name of ['start','status','cancel','artifacts']) await writeFile(join(dir,'scripts',name+'.py'),echo)
  const transfer = 'assert "parameters" not in data\nprint(json.dumps({"complete":True}))'
  const current = await bind(transfer)
  assert.deepEqual(current.parameters,schema)
  assert.equal(current.main_package,undefined)
  assert.deepEqual(await invoke({input:request}),request)
  const error = {code:'INVALID_BUILD_PARAMETERS'}
  for (const input of [
    {...request,parameters:undefined}, {...request,parameters:{}}, {...request,parameters:{...parameters,branch:'master'}},
    {...request,build_variant:'debug'}, {...request,parameters:{...parameters,parallelism:'0'}},
    {...request,parameters:{...parameters,build_variant:'product'}},
  ]) await assert.rejects(invoke({input}),error)
  const ids = {build_id:'demo',request_id:'req-1',job_id:'job-1'}
  for (const action of ['status','cancel','artifacts']) {
    assert.deepEqual(await invoke({action,tool:action,input:ids}),ids)
    await assert.rejects(invoke({action,tool:action,input:{...ids,parameters}}),error)
  }
  assert.equal((await run()).complete,true)
  const main_package = {variant:'debug',include:['*.zip'],exclude:[]}
  await bind(transfer,main_package)
  await assert.rejects(invoke({main_package,input:request}),{code:'BUILD_BINDING_MISMATCH'})
  await bind(transfer)
  await writeFile(manifest,JSON.stringify({...raw,parameters:[...schema,{key:'product',type:'text',label:'产品'}]}))
  assert.notEqual((await discover())[0].descriptor.id,current.id)
  await assert.rejects(invoke({input:request}),{code:'BUILD_BINDING_MISMATCH'})
  await writeFile(manifest,JSON.stringify({...raw,parameters:[...schema,schema[0]]}))
  assert.deepEqual(await discover(),[])
})

test('append to a prepared target, infer progress and discard unrelated platform data',async t=>{
  const {target,run,bind} = await fixture(t)
  await bind(`with target.open('ab') as f: f.write(b'def')
print(json.dumps({"total_bytes":6,"internal_url":"PRIVATE"}))`)
  assert.deepEqual(await run(),{ ...identity, bytes_written:6, total_bytes:6, complete:true })
  assert.equal(await readFile(target,'utf8'),'abcdef')
  await bind(`with target.open('ab') as f: f.write(b'd')
print(json.dumps({"complete":False,"note":"PRIVATE"}))`)
  assert.deepEqual(await run(),{ ...identity, bytes_written:4, complete:false })
  await bind('print(json.dumps({"complete":True}))')
  assert.deepEqual(await run(),{ ...identity, bytes_written:3, complete:true })
})

test('reject stale binding, link redirects, incorrect offset and identity without writing another file',async t=>{
  const {script,target,run,bind} = await fixture(t)
  await bind('raise Exception("PRIVATE")')
  await assert.rejects(run({provider_id:'0'.repeat(64)}),{ code:'FETCH_BINDING' })
  await assert.rejects(run({input:{...input,offset:0}}),{ code:'FETCH_TARGET' })
  await assert.rejects(run({input:{...input,target}}),{ code:'FETCH_RECEIPT' })
  await assert.rejects(run({target:script}),{ code:'FETCH_TARGET' })
  if(process.platform !== 'win32') {
    await symlink(target,target+'.part')
    await assert.rejects(run({target:target+'.part'}),{ code:'FETCH_TARGET' })
  }
  await link(target,target+'.hard')
  await assert.rejects(run(),{ code:'FETCH_TARGET' })
  assert.equal(await readFile(target,'utf8'),'abc')
  await writeFile(script,'print("{}")')
  await assert.rejects(run(),{ code:'FETCH_BINDING' })
})

test('detect no progress, inconsistent size, swapped identity, fixed adapter errors and redaction', async t=>{
  const {bind,run} = await fixture(t)
  for (const receipt of [{}, {total_bytes:5,complete:true}, {complete:true,bytes_written:8},
    {job_id:'unrelated',complete:true}, {total_bytes:1}, {complete:'yes'}]) {
    await bind('print('+JSON.stringify(JSON.stringify(receipt))+')')
    await assert.rejects(run(),{code:'FETCH_RECEIPT'})
  }
  await bind('sys.exit("RANGE_UNSUPPORTED")')
  await assert.rejects(run(),{code:'RANGE_UNSUPPORTED'})
  await bind('sys.exit("RANGE_UNSUPPORTED PRIVATE")')
  await assert.rejects(run(),e=>e.code === 'FETCH_FAILED' && !e.message.includes('PRIVATE'))
})

test('caller cancellation and service unbinding stop the child before allowing a retry',async t=>{
  const {bind,run,target,revoke} = await fixture(t)
  for (const mode of ['caller','binding']) {
    await bind(`import time
with target.open('ab') as f: f.write(b'x')
time.sleep(30)`)
    const ctl = new AbortController()
    const done = assert.rejects(run({signal:ctl.signal}),{code:mode === 'caller' ? 'FETCH_ABORTED':'FETCH_BINDING'})
    for (let i=0; i<150 && (await readFile(target)).length===3; i++) await sleep(20)
    if (mode === 'caller') ctl.abort()
    else revoke()
    await done
    assert.equal(await readFile(target,'utf8'),'abcx')
  }
})
