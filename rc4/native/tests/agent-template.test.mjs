import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { installAgentTemplate } from '../agent-template.mjs'

const code = 'src/pangea_agent/__init__.py'
const flow = 'src/pangea_agent/rubrics/builtin/scene_flow.md'
const read = path => readFileSync(path,'utf8')
function put(root, name, text) {
  const path = join(root,name)
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(path,text)
  return path
}
function setup(t) {
  const root = mkdtempSync(join(tmpdir(),'agent-template-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const home = join(root,'profile'), source = join(root,'agent'), work = join(home,'work')
  mkdirSync(work,{recursive:true})
  put(source,code,'# one')
  put(source,flow,'one')
  put(source,'.opencode/package.json','{}')
  put(source,'.opencode/agents/main.md','agent')
  return {home,work,source,marker:join(home,'.seeded'),run:()=>installAgentTemplate(source,home)}
}

test('upgrade updates the active template without writing to historical inputs or generated caches',t=>{
  const {run,work,source,marker} = setup(t)
  const v1 = run()
  const frozen = put(work,'pangea-data/runs/old/inputs/methodologies/builtin/scene_flow.md','one')
  const note = put(work,'notes.md','private')
  const pkg = put(work,'.opencode/package.json','generated')
  const cache = put(work,'.opencode/node_modules/example/index.js','generated')
  put(work,'src/pangea_agent/__pycache__/sample.pyc','generated')
  put(source,flow,'two')
  const v2 = run()
  assert.notEqual(v2.sha256,v1.sha256)
  assert.equal(v2.updated,1)
  assert.equal(read(join(work,flow)),'two')
  assert.equal(read(frozen),'one')
  assert.equal(read(note),'private')
  for (const file of [pkg,cache]) assert.equal(read(file),'generated')
  const stamp = statSync(marker).mtimeMs
  assert.deepEqual(run(),{sha256:v2.sha256,updated:0,hasPythonCache:true})
  assert.equal(statSync(marker).mtimeMs,stamp)
})

test('legacy marker can adopt a verified template and repair missing files without trusting custom edits',t=>{
  const {source,home,work,run,marker} = setup(t)
  put(home,'.seeded','pangea-agent 5c09d8a\n')
  put(work,flow,'user text')
  assert.throws(run,/AGENT_TEMPLATE_LOCAL_CHANGES/)
  assert.equal(read(join(work,flow)),'user text')
  assert.equal(read(marker),'pangea-agent 5c09d8a\n')
  assert.equal(existsSync(join(work,code)),false)
  copyFileSync(join(source,flow),join(work,flow))
  assert.equal(run().updated,3)
  assert.equal(JSON.parse(read(marker)).version,1)
  assert.equal(read(join(work,code)),'# one')
})

test('interrupted first seed and interrupted replacement are idempotent before manifest commit',t=>{
  const {work,source,run,marker} = setup(t)
  put(work,code,'# one')
  assert.equal(run().updated,3)
  const old = read(marker)
  put(source,flow,'two')
  put(source,code,'# two')
  copyFileSync(join(source,flow),join(work,flow))
  put(source,'src/pangea_agent/missing.py','# new')
  assert.equal(run().updated,2)
  assert.notEqual(read(marker),old)
  assert.equal(read(join(work,code)),'# two')
  assert.equal(read(join(work,flow)),'two')
  assert.equal(run().updated,0)
})

test('preflight detects custom edits before replacing any managed file, including no upgrade',t=>{
  const {work,source,run,marker} = setup(t)
  run()
  const original = read(marker)
  put(work,flow,'local rule')
  assert.throws(run,/AGENT_TEMPLATE_LOCAL_CHANGES/)
  put(source,code,'# different')
  assert.throws(run,/AGENT_TEMPLATE_LOCAL_CHANGES/)
  assert.equal(read(marker),original)
  assert.equal(read(join(work,code)),'# one')
  assert.equal(read(join(work,flow)),'local rule')
})

test('unknown code in src is never accepted and a bad marker cannot redirect synchronization',t=>{
  const {work,run,marker} = setup(t)
  run()
  const module = put(work,'src/sitecustomize.py','raise Exception()')
  assert.throws(run,/AGENT_TEMPLATE_UNMANAGED_CODE/)
  assert.equal(read(module),'raise Exception()')
  writeFileSync(marker,JSON.stringify({version:1,files:{'../../untrusted':'test'}}))
  assert.throws(run,/AGENT_TEMPLATE_MARKER/)
})

test('generated OpenCode caches are left alone but unexpected plugin code is not activated',t=>{
  const {work,run} = setup(t)
  run()
  put(work,'.opencode/node_modules/generated/index.js','cached')
  assert.equal(run().updated,0)
  const extra = put(work,'.opencode/plugins/unrecognized.mjs','throw Error()')
  assert.throws(run,/AGENT_TEMPLATE_UNMANAGED_CODE/)
  assert.equal(read(extra),'throw Error()')
})

test('rejects redirected parent directories, linked files and aliases to the user data',t=>{
  const {work,source,run,home} = setup(t)
  const outside = join(home,'outside')
  cpSync(join(source,'src'),outside,{recursive:true})
  symlinkSync(outside,join(work,'src'),process.platform==='win32'?'junction':'dir')
  assert.throws(run,/AGENT_TEMPLATE_PATH/)
  assert.equal(read(join(outside,'pangea_agent/__init__.py')),'# one')
  const second = setup(t)
  second.run()
  linkSync(join(second.work,flow),join(second.home,'alias'))
  assert.throws(second.run,/AGENT_TEMPLATE_PATH/)
  const third = setup(t)
  put(third.source,'pangea-data/report.md','wrong')
  assert.throws(third.run,/AGENT_TEMPLATE_PATH/)
  assert.equal(existsSync(join(third.work,'pangea-data')),false)
})
