import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import {
  copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { installAgentTemplate, preflightAgentTemplate, restoreAgentTemplate } from '../agent-template.mjs'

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

const retired = 'src/pangea_agent/retired.py'
const added = '.opencode/plugins/new.mjs'
function versions(t) {
  const v1 = setup(t)
  const {home,source,work,marker} = v1
  put(source,retired,'# removed in v2')
  put(source,'docs/old/guide.md','one')
  v1.run()
  const original = read(marker)
  const next = join(home,'..','agent-v2')
  cpSync(source,next,{recursive:true})
  rmSync(join(next,retired))
  rmSync(join(next,'docs'),{recursive:true})
  put(next,code,'# two')
  put(next,flow,'two')
  put(next,added,'// added in v2')
  put(next,'src/new.py','# new')
  put(next,'.opencode/package.json','{"version":2}')
  const personal = put(home,'dsh/skills/private/SKILL.md','private')
  const run = put(work,'pangea-data/runs/123/report.md','report')
  const pkg = put(work,'.opencode/package.json','generated')
  const note = put(work,'docs/old/private.md','my note')
  function checkUserFiles() {
    assert.deepEqual([personal,run,pkg,note].map(read),['private','report','generated','my note'])
  }
  function checkOriginal() {
    assert.equal(read(marker),original)
    assert.equal(read(join(work,retired)),'# removed in v2')
    assert.equal(read(join(work,'docs/old/guide.md')),'one')
    assert.equal(read(join(work,code)),'# one')
    assert.equal(read(join(work,flow)),'one')
    assert.equal(existsSync(join(work,added)),false)
    assert.equal(existsSync(join(work,'src/new.py')),false)
    checkUserFiles()
  }
  return {...v1,next,original,upgrade:()=>installAgentTemplate(next,home),checkOriginal,checkUserFiles}
}

// Intercept only the child process' filesystem boundary. An abrupt exit skips
// catch/finally, just like a terminated candidate or a terminated rollback.
function interrupt(source,home,point) {
  const child = spawnSync(process.execPath,['--input-type=module','-e',[
    "import fs from 'node:fs'",
    "import {join} from 'node:path'",
    "import {syncBuiltinESMExports} from 'node:module'",
    "const [url,source,home,point] = process.argv.slice(1)",
    "const marker = join(home,'.seeded')",
    "const rename = fs.renameSync",
    "fs.renameSync = (from,to) => {",
    "  if (to === marker && point === 'io-error') throw Error('SIMULATED_BUSY')",
    "  if (to === marker && point === 'before-commit') process.exit(81)",
    "  rename(from,to)",
    "  if (to === marker && point === 'committed') process.exit(81)",
    "  if (to === join(home,'work',point)) process.exit(81)",
    "}",
    "syncBuiltinESMExports()",
    "const {installAgentTemplate} = await import(url)",
    "try { installAgentTemplate(source,home) }",
    "catch (e) { if (e.message === 'SIMULATED_BUSY') process.exit(82); throw e }",
  ].join('\n'),import.meta.resolve('../agent-template.mjs'),source,home,point],
  {encoding:'utf8',timeout:15000,windowsHide:true})
  assert.ifError(child.error)
  assert.equal(child.status,point === 'io-error' ? 82 : 81,child.stderr)
  assert.equal(existsSync(join(home,'.seeded.pending')),true)
}

test('upgrade, downgrade and re-upgrade retire only unmodified managed files',t=>{
  const {run,work,marker,upgrade,checkOriginal,checkUserFiles} = versions(t)
  upgrade()
  const newer = read(marker)
  assert.equal(existsSync(join(work,retired)),false)
  assert.equal(existsSync(join(work,'docs/old/guide.md')),false)
  assert.equal(read(join(work,added)),'// added in v2')
  assert.equal(read(join(work,code)),'# two')
  assert.equal(upgrade().updated,0)
  checkUserFiles()
  run()
  checkOriginal()
  upgrade()
  assert.equal(read(marker),newer)
  checkUserFiles()
})

for (const point of [added,'before-commit','committed']) {
  test('old bundle can recover an interrupted upgrade at '+point,t=>{
    const {run,home,next,checkOriginal} = versions(t)
    interrupt(next,home,point)
    run()
    checkOriginal()
    assert.equal(existsSync(join(home,'.seeded.pending')),false)
    assert.equal(run().updated,0)
  })
}

test('a second crash during rollback can still recover in either direction',t=>{
  const {source,next,home,work,run,upgrade,checkOriginal} = versions(t)
  interrupt(next,home,'before-commit')
  interrupt(source,home,code)
  upgrade()
  assert.equal(read(join(work,code)),'# two')
  assert.equal(read(join(work,flow)),'two')
  assert.equal(existsSync(join(work,retired)),false)
  run()
  checkOriginal()
})

test('ordinary write failure undoes additions, edits and retirements immediately',t=>{
  const {home,next,run,checkOriginal} = versions(t)
  interrupt(next,home,'io-error')
  checkOriginal()
  assert.equal(run().updated,0)
  checkOriginal()
})

test('local edits to a retired file or an interrupted candidate block writes in preflight',t=>{
  const {work,home,next,run,marker,original,upgrade} = versions(t)
  const originalBytes = read(join(work,retired))
  put(work,retired,'my changes')
  assert.throws(upgrade,/AGENT_TEMPLATE_LOCAL_CHANGES/)
  assert.equal(read(join(work,retired)),'my changes')
  assert.equal(read(marker),original)
  assert.equal(existsSync(join(work,added)),false)
  put(work,retired,originalBytes)
  interrupt(next,home,added)
  put(work,added,'edited after crash')
  assert.throws(run,/AGENT_TEMPLATE_LOCAL_CHANGES/)
  assert.throws(upgrade,/AGENT_TEMPLATE_LOCAL_CHANGES/)
  assert.equal(read(join(work,added)),'edited after crash')
  assert.equal(read(marker),original)
})

test('retirement rejects redirected parents even when the new bundle omits the directory',t=>{
  const {work,home,upgrade} = versions(t)
  const outside = join(home,'outside')
  cpSync(join(work,'docs'),outside,{recursive:true})
  rmSync(join(work,'docs'),{recursive:true})
  symlinkSync(outside,join(work,'docs'),process.platform==='win32'?'junction':'dir')
  assert.throws(upgrade,/AGENT_TEMPLATE_PATH/)
  assert.equal(read(join(outside,'old/guide.md')),'one')
  assert.equal(read(join(work,code)),'# one')
})

test('even checksummed metadata cannot redirect retirements into data or generated files',t=>{
  const {home,work,marker,run} = setup(t)
  run()
  const sha = data => createHash('sha256').update(data).digest('hex')
  const original = read(marker)
  const report = put(work,'pangea-data/report','private')
  for (const path of ['src/../pangea-data/report','pangea-data/report','.opencode/package.json',
    '.opencode/PACKAGE-LOCK.JSON','src/..\\outside','docs/junk:stream','src/../../profile']) {
    const files = {[path]:sha('private')}
    writeFileSync(marker,JSON.stringify({version:1,files,sha256:sha(JSON.stringify(files))}))
    assert.throws(run,/AGENT_TEMPLATE_MARKER/)
    writeFileSync(marker,original)
    const tx = {version:1,base:sha(original),target:sha('new'),allowed:{[path]:[sha('private')]}}
    put(home,'.seeded.pending',JSON.stringify({tx,sha256:sha(JSON.stringify(tx))}))
    assert.throws(run,/AGENT_TEMPLATE_JOURNAL/)
    rmSync(join(home,'.seeded.pending'))
    assert.equal(read(report),'private')
  }
})

test('read-only conflict review and explicit backup restore handle rules, retired files, and unknown code on upgrade',t=>{
  const {source,home,work,next,upgrade,run,checkUserFiles,marker,original} = versions(t)
  assert.deepEqual(preflightAgentTemplate(source,home).conflicts,[])
  assert.deepEqual(preflightAgentTemplate(next,home).conflicts,[])
  const personal = put(home,'local-skills/custom/scripts/extra.py','local skill')
  const changes = {
    [flow]:'my rule', [retired]:'custom retired file',
    'src/sitecustomize.py':'raise Exception("never import")',
    '.opencode/plugins/private.mjs':'throw Error("never import")',
  }
  for (const [name,text] of Object.entries(changes)) put(work,name,text)
  for (const bundle of [source,next]) {
    const review = preflightAgentTemplate(bundle,home)
    assert.deepEqual(review.conflicts,Object.keys(changes).sort().map(path=>({
      path,code:[flow,retired].includes(path)?'AGENT_TEMPLATE_LOCAL_CHANGES':'AGENT_TEMPLATE_UNMANAGED_CODE',
    })))
    assert(!JSON.stringify(review).includes(home))
  }
  assert.throws(run,/AGENT_TEMPLATE_/)
  assert.throws(upgrade,/AGENT_TEMPLATE_/)
  assert.equal(read(marker),original)
  assert.equal(existsSync(join(home,'template-backups')),false)
  for (const [name,text] of Object.entries(changes)) assert.equal(read(join(work,name)),text)
  const review = preflightAgentTemplate(next,home)
  const {backupDir} = restoreAgentTemplate(next,home,review)
  assert.equal(dirname(backupDir),join(home,'template-backups'))
  for (const [name,text] of Object.entries(changes)) {
    assert.equal(read(join(backupDir,'files',name)),text)
    if (name !== flow) assert.equal(existsSync(join(work,name)),false)
  }
  assert.equal(read(join(work,flow)),'two')
  assert.equal(read(personal),'local skill')
  assert.equal(upgrade().updated,0)
  assert.deepEqual(preflightAgentTemplate(next,home).conflicts,[])
  assert.throws(()=>restoreAgentTemplate(next,home,review),/AGENT_TEMPLATE_CHANGED/)
  checkUserFiles()
})

test('review binds to the actual edits and backup failures never remove the originals',t=>{
  const {home,work,source,run,marker} = setup(t)
  run()
  const before = read(marker)
  const path = put(work,flow,'custom')
  const review = preflightAgentTemplate(source,home)
  put(work,flow,'continued editing')
  assert.throws(()=>restoreAgentTemplate(source,home,review),/AGENT_TEMPLATE_CHANGED/)
  const blocked = put(home,'template-backups','not a folder')
  const latest = preflightAgentTemplate(source,home)
  assert.throws(()=>restoreAgentTemplate(source,home,latest),/AGENT_TEMPLATE_BACKUP_FAILED/)
  assert.equal(read(path),'continued editing')
  assert.equal(read(marker),before)
  rmSync(blocked)
  const {backupDir} = restoreAgentTemplate(source,home,latest)
  assert.equal(read(join(backupDir,'files',flow)),'continued editing')
  assert.equal(read(path),'one')
  assert.equal(run().updated,0)
})
