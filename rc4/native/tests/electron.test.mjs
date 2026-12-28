import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { copyFileSync, readFileSync, mkdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { startHost } from '../launcher.mjs'
import { openDesktop } from '../desktop.mjs'
import { instanceDir, installDir } from '../isolation.mjs'
import { browserCookie, readWorkspace } from '../probe.mjs'

test('macOS Electron helpers load ICU from their own framework bundle', {skip:process.platform !== 'darwin'}, () => {
  const framework = join(installDir, '.vendor', 'electron', 'Electron.app', 'Contents',
    'Frameworks', 'Electron Framework.framework')
  for (const link of ['Resources', 'Versions/Current', 'Helpers', 'Libraries', 'Electron Framework']) {
    assert.equal(isAbsolute(readlinkSync(join(framework, link))), false, link)
    assert.ok(realpathSync.native(join(framework, link)).startsWith(framework + '/'), link)
  }
  const icu = realpathSync.native(join(framework, 'Resources', 'icudtl.dat'))
  assert.ok(icu.startsWith(framework + '/Versions/'))
  assert.ok(statSync(icu).isFile())
})

test('Electron renders PANGEA on DSH and reopens real workspace and session identities',async()=>{
  const instance='ui-'+randomUUID()
  const home=instanceDir(instance)
  const evidence=join(installDir,'evidence')
  mkdirSync(evidence,{recursive:true})
  const cold = await startHost({instance, acp:true})
  const proof={instance,node:process.version,dsh:cold.evidence.dsh,cold:cold.evidence}
  let snapshot
  try {
    assert.equal(cold.evidence.firstRun,true)
    assert.equal(cold.evidence.workspaceCount,1)
    assert.deepEqual(cold.evidence.acpProviders,[])
    proof.window=await openDesktop(cold,{instance,check:true})
    // Windows and macOS use native pickers. A headless Linux integration
    // host advertises browse, which must never gain a native file bridge.
    if (process.platform !== 'linux') assert.equal(cold.evidence.picker,'native')
    assert.equal(proof.window.bridge,cold.evidence.picker==='native')
    assert.equal(proof.window.files,cold.evidence.picker==='native')
    assert.deepEqual(proof.window.errors,[])
    assert.equal(proof.window.policyApplied,true)
    assert.equal(proof.window.securityAlerts,0)
    assert.deepEqual(proof.window.warnings,[])
    assert.equal(proof.window.cleanURL,true)
    assert.equal(proof.window.requestsBlocked,0)
    snapshot=await readWorkspace(new URL(cold.entry).origin,await browserCookie(cold.entry))
    const picked = snapshot.filter(row=>row.path===join(home,'work'))
    assert.equal(picked.length,1)
    assert.ok(picked[0].sessionIds.length>0)
    assert.ok(snapshot.every(row=>row.path.startsWith(home+'/')))
    copyFileSync(join(home,'workbench.png'),join(evidence,'workbench.png'))
  } finally {
    proof.firstExit=await cold.stop()
    assert.deepEqual(proof.firstExit.outputBytes,{stdout:0,stderr:0})
  }
  const disk=JSON.parse(readFileSync(join(home,'dsh','storages','workspace.json'),'utf8'))
  proof.workspaceCount=snapshot.length
  proof.sessions=snapshot.reduce((n,row)=>n+row.sessionIds.length,0)
  for(const row of snapshot){
    const record=disk.tables.workspaces[row.workspaceId]
    assert.equal(record.path,row.path)
    assert.deepEqual(record.sessionIds,row.sessionIds)
  }
  const warm=await startHost({instance,acp:true})
  proof.warm=warm.evidence
  try{
    assert.equal(warm.evidence.firstRun,false)
    assert.equal(warm.evidence.workspaceCount,snapshot.length)
    const resumed=await readWorkspace(new URL(warm.entry).origin,await browserCookie(warm.entry))
    const ids=rows=>rows.map(row=>[row.workspaceId,row.path,row.sessionIds])
    assert.deepEqual(ids(resumed),ids(snapshot))
    proof.workspaceAndSessionIdsPreserved=true
    const space = resumed.find(row=>row.path===join(home,'work'))
    const initialChat = {workspaceId:space.workspaceId,sessionId:space.sessionIds[0],taskId:'check-reopen'}
    const conversation = await openDesktop(warm,{instance,check:true,initialChat})
    assert.equal(conversation.visibleChat,initialChat.sessionId)
    const stale = await openDesktop(warm,{instance,check:true,initialChat:{...initialChat,workspaceId:'missing'}})
    assert.equal(stale.visibleChat,undefined)
    assert.equal(stale.kind,'rendered')
  }finally {
    proof.secondExit=await warm.stop()
    assert.deepEqual(proof.secondExit.outputBytes,{stdout:0,stderr:0})
  }
  writeFileSync(join(evidence,'electron.json'),JSON.stringify(proof,null,2)+'\n')
})
