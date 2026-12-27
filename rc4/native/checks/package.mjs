import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { installDir, isolatedEnvironment } from '../isolation.mjs'
import { startHost } from '../launcher.mjs'
import { openDesktop } from '../desktop.mjs'

export async function verifyPackage(base, progress) {
  const instances = mkdtempSync(join(base, 'check-'))
  process.env.PANGEA_RC4_INSTANCE_ROOT = instances
  delete process.env.PANGEA_ACP_RUNTIME_CONFIG
  const env = isolatedEnvironment('smoke',true)
  const run = (file,args,cwd=installDir) => execFileSync(file,args,{
    env,cwd,windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:480000,maxBuffer:8*1024*1024,
  }).toString('utf8').trim()
  const report = (stage,data={}) => progress({stage,check:basename(instances),...data})
  assert.equal(process.versions.node,'24.24.0')
  if (process.platform==='win32') assert.equal(process.arch,'x64')
  report('lock-tests')
  const tap = run(process.execPath,['--test','--test-reporter=tap','tests/windows-host.test.mjs'])
  if (process.platform==='win32') assert.match(tap,/# skipped 0\b/)
  report('locks-ok',{windows:process.platform==='win32'})
  const instance = 'smoke'
  for (const suite of [undefined,'navigation','spaces','restoreSpaces','extensions']) {
    const target = ['navigation','extensions'].includes(suite) ? suite : instance
    report(suite ?? 'cold')
    const host = await startHost({instance:target,acp:true})
    try {
      assert.equal(host.evidence.firstRun,suite!=='spaces' && suite!=='restoreSpaces')
      const view = await openDesktop(host,{instance:target,check:true,suite})
      assert.equal(view.electron,'43.4.0')
      assert.equal(view.policyApplied,true)
      assert.equal(view.securityAlerts,0)
      assert.deepEqual(view.errors,[])
      assert.equal(view.cleanURL,true)
      report('rendered',{suite:suite??'cold',connectorLocale:view.result?.connectorLocale,policy:view.policyApplied,warnings:view.warnings.length,securityAlerts:view.securityAlerts})
    } finally { await host.stop() }
  }
  report('python')
  run(env.PANGEA_PYTHON,['-B','-X','utf8','-c','import sys,langgraph.graph,pydantic_core,tree_sitter_c,PIL.Image,lxml.etree,pangea_agent; assert sys.version_info[:3]==(3,12,10)'],env.PANGEA_WORKSPACE_ROOT)
  const answer = run(env.PANGEA_PYTHON,['-B','-X','utf8','-m','pangea_agent.cli.main','system','capabilities','--data-root',env.PANGEA_DATA_ROOT],env.PANGEA_WORKSPACE_ROOT)
  assert.equal(JSON.parse(answer.split(/\r?\n/).at(-1)).ok,true)
  report('python-ok')
  for (const phase of ['native','complete','restart']) {
    report('business-'+phase)
    run(process.execPath,['checks/business.mjs',phase])
    const read = key => JSON.parse(readFileSync(join(instances,'evidence','business-'+key+'.json'),'utf8'))
    const initial = read(phase)
    if (phase==='restart') {
      const result = read('resume')
      assert.ok(initial.run_id && result.task_id && result.run_id===initial.run_id && result.task_id===initial.task_id)
      assert.equal(result.status,'completed')
      assert.equal(result.activeWorkers,0)
      report('resumed',{sameRun:true,sameTask:true,activeWorkers:result.activeWorkers})
    }
  }
  return {windows:process.platform==='win32',model:'controlled',nativeHost:true}
}
