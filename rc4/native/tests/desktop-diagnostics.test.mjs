import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

// These checks run before the native dependencies are staged in a clean package build.
function desktopFixture(t) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'desktop-failure-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for (const name of ['desktop.mjs','portable.mjs']) copyFileSync(join(import.meta.dirname,'..',name),join(root,name))
  writeFileSync(join(root,'isolation.mjs'),'export const isolatedEnvironment=()=>({}), installDir=import.meta.dirname')
  writeFileSync(join(root,'launcher.mjs'),'export function superviseHost() {}')
  return root
}

test('failure events never serialize raw page text, console output, paths or selectors',async t=>{
  const {DesktopCheckError}=await import(pathToFileURL(join(desktopFixture(t),'desktop.mjs')).href)
  const failure = new DesktopCheckError('not/a/suite',{
    step:'click [label=secret]', failureCode:'BAD_TOKEN', error:'private',
    errors:['account/private'], sourceLine:'12', screenshot:'private',
  })
  assert.equal(failure.message,'UI_CHECK_FAILED')
  assert.deepEqual(failure.diagnostic,{suite:'cold',step:'renderer',screenshot:false})
})

test('an Electron navigation assertion reaches the portable status log with a safe source location',t=>{
  const root=desktopFixture(t)
  const base=join(root,'data')
  mkdirSync(join(root,'checks'))
  writeFileSync(join(root,'checks','package.mjs'),`
    import {EventEmitter} from 'node:events'
    import {openDesktop} from '../desktop.mjs'
    export async function verifyPackage(){
      const window = new EventEmitter()
      const {promise:ended,resolve}=Promise.withResolvers()
      const desktop = {window,ended,requested:Promise.resolve()}
      const host = {evidence:{},exit:new Promise(()=>{})}
      const result = openDesktop(host,{instance:'navigation',suite:'navigation',check:true,desktop})
      window.emit('message',{kind:'failed',step:'visible-history',failureCode:'UI_ASSERTION_FAILED',
        error:'private path',warnings:['private account'],sourceLine:108,screenshot:true})
      resolve({code:1})
      return result
    }
  `)
  const env={PANGEA_RC4_DATA:base}
  if (process.platform==='win32') env.SystemRoot=process.env.SystemRoot
  const child=spawnSync(process.execPath,['portable.mjs','--self-test'],{env,cwd:root,encoding:'utf8',timeout:15000,windowsHide:true})
  assert.equal(child.status,1)
  const receipt=readFileSync(join(base,readdirSync(base).find(f=>f.endsWith('.jsonl'))),'utf8')
  assert.doesNotMatch(receipt+child.stderr+child.stdout,/private/)
  const {at,...last}=JSON.parse(receipt.trim().split('\n').at(-1))
  assert.deepEqual(last,{stage:'failed',ok:false,reason:'UI_ASSERTION_FAILED',suite:'navigation',
    step:'visible-history',sourceLine:108,screenshot:true})
})
