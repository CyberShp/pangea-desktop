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
  const bind = async code => {
    await writeFile(script,prelude + code)
    await writeFile(target,'abc')
    const [{descriptor}] = await buildSkills(ctx,AbortSignal.timeout(2000))
    assert.equal(descriptor.fetch,true)
    assert.deepEqual(descriptor.tools,['start','status','artifacts','cancel'])
    binding = { kind:'skill', provider_id:descriptor.id, provider:descriptor.name,
      tools:Object.fromEntries(descriptor.tools.map(name=>[name,name])) }
  }
  const run = opts=>handlers.get('pangea/build-fetch')({provider_id:binding.provider_id,input,target,...opts})
  return {target, run, bind, script, revoke:()=>handlers.get('pangea/build-guard-changed')([])}
}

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
