import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { claimGuard, installDir } from '../isolation.mjs'

function fixture() {
  const home = mkdtempSync(join(realpathSync(tmpdir()),'pangea-boot-'))
  const base = join(home,'PANGEA-Data')
  const env = {HOME:home,USERPROFILE:home,TEMP:home,TMP:home,TMPDIR:home,
    PANGEA_RC4_DATA:base,PANGEA_RC4_INSTANCE_ROOT:join(home,'unexpected')}
  if (process.platform==='win32') env.SystemRoot=process.env.SystemRoot
  const run = (...args) => spawnSync(process.execPath,args,{
    cwd:installDir,env,timeout:15000,windowsHide:true,encoding:'utf8',
  })
  return {base,env,run}
}

test('unsupported startup arguments fail before creating any profile or status file',()=>{
  const {base,env,run}=fixture()
  for (const flag of ['--upgrade-copy','--open-upgraded','--rollback','--suite=upgraded']) {
    for (const script of ['portable.mjs','launcher.mjs']) {
      const child=run(script,flag)
      assert.equal(child.status,2,child.error?.message ?? child.stderr)
      assert.match(child.stderr,/UNKNOWN_MODE/)
    }
  }
  assert.equal(run('portable.mjs','--open','--rollback').status,2)
  assert.equal(existsSync(base),false)
  assert.equal(existsSync(env.PANGEA_RC4_INSTANCE_ROOT),false)
})

test('ordinary opens target only the installed workbench and never fall back when locked',()=>{
  const {base,env,run}=fixture()
  const workbench=join(base,'instances','workbench')
  mkdirSync(workbench,{recursive:true})
  // A stale selection record must not redirect startup or suppress the lock.
  mkdirSync(join(base,'migration'))
  writeFileSync(join(base,'migration','active.json'),'invalid')
  const release=claimGuard(workbench)
  try {
    for (const args of [[],['--open']]) {
      const child=run('portable.mjs',...args)
      assert.equal(child.status,1,child.error?.message ?? child.stderr)
    }
    const logs=readdirSync(base).filter(name=>/^status-.*\.jsonl$/.test(name))
    assert.equal(logs.length,2)
    for (const log of logs) {
      const events=readFileSync(join(base,log),'utf8').trim().split('\n').map(line=>JSON.parse(line))
      assert.equal(events.at(-1).reason,'INSTANCE_LOCKED')
    }
    assert.deepEqual(readdirSync(join(base,'instances')),['workbench'])
    assert.equal(existsSync(env.PANGEA_RC4_INSTANCE_ROOT),false)
  } finally { release() }
})
