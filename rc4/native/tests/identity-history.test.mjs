import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readDesktopIdentity, identityEnvironment } from '../desktop-identity.mjs'
import { readHistoricalReport } from '../../../src/main/history-reader.ts'

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'desktop-identity-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
function put(file, content) {
  mkdirSync(dirname(file),{recursive:true})
  writeFileSync(file,content)
}
test('two installed versions retain distinct frozen component receipts and never report the base revision as their build',t=>{
  const home=fixture(t)
  const contract=[]
  for (const [version,tag] of [['5.0.0','a'],['5.0.1','b']]) {
    const root=join(home,version)
    const native=join(root,'rc4','native')
    const file=join(root,'versions.json')
    const revision=tag.repeat(40)
    put(join(native,'out','main','index.js'),'bundle '+tag)
    assert.deepEqual(identityEnvironment(readDesktopIdentity(native)),{})
    put(file,JSON.stringify({schemaVersion:1,profile:'installed',desktop:'f'.repeat(40),
      version,buildCommit:revision,dshPangea:revision,pangeaAgent:revision,pangeaVerify:revision,dsh:'0.3.0-rc.5',
      assets:{unrelated:'not an identity field'}}))
    const identity=readDesktopIdentity(native)
    assert.equal(Object.isFrozen(identity.components),true)
    const env=identityEnvironment(identity)
    assert.equal(env.PANGEA_DESKTOP_VERSION,version)
    assert.doesNotMatch(env.PANGEA_DESKTOP_PROVENANCE,/unrelated/)
    const frozen=join(home,'run-'+tag+'.json')
    put(frozen,env.PANGEA_DESKTOP_PROVENANCE)
    contract.push(frozen)
    put(file,'{}')
    assert.equal(readDesktopIdentity(native), null)
  }
  const [first,second] = contract.map(file=>JSON.parse(readFileSync(file)))
  assert.deepEqual([first.version,second.version],['5.0.0','5.0.1'])
  assert.equal(first.commit,'a'.repeat(40))
  assert.equal(second.components.pangeaAgent,'b'.repeat(40))
  assert.notEqual(first.main_sha256,second.main_sha256)
})
test('read-only recovery renders escaped text and never opens templates, unknown files or external reports',async t=>{
  const home=fixture(t)
  const run=join(home,'work','pangea-data','runs','historic')
  const report=join(run,'report.html')
  const source='<script>bad()</script><img src="http://example.invalid">旧报告'
  put(report,source)
  const html=await readHistoricalReport(home,report)
  assert.match(html,/旧报告/)
  assert.doesNotMatch(html,/<script|<img/)
  assert.equal(readFileSync(report,'utf8'),source)
  const other=join(home,'other','report.md')
  put(other,'private')
  await assert.rejects(readHistoricalReport(home,other))
  put(join(run,'other.md'),'private')
  await assert.rejects(readHistoricalReport(home,join(run,'other.md')))
  if (process.platform!=='win32') {
    symlinkSync(other,join(run,'report.md'))
    await assert.rejects(readHistoricalReport(home,join(run,'report.md')))
  }
})
