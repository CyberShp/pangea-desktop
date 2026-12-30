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

test('only interactive Windows pickers use the signed-in profile, including maintenance and relaunch', t=>{
  const root=desktopFixture(t)
  const home=join(root,'data','instances','workbench')
  const isolated={HOME:home,USERPROFILE:home,HOMEDRIVE:'D:',HOMEPATH:'\\instance',
    APPDATA:join(home,'roaming'),LOCALAPPDATA:join(home,'local'),TEMP:join(home,'tmp'),DSH_HOME:join(home,'dsh')}
  const fixture=(file,src)=>writeFileSync(join(root,file),src)
  fixture('isolation.mjs','export const installDir=import.meta.dirname, isolatedEnvironment=()=>('+JSON.stringify(isolated)+')')
  fixture('maintenance.mjs', `
    export async function beforeStartup(base,profile,show){ await show({action:'import'}) }
    export async function recoverStartup(reason,show){ await show({action:'readonly'}); return true }
  `)
  fixture('launcher.mjs', `
    let failed=false
    export async function superviseHost({instance},serve,{prepareDesktop}){
      if (prepareDesktop && !failed) { failed=true; throw Error('AGENT_TEMPLATE_UNMANAGED_CODE') }
      const host={evidence:{},exit:new Promise(()=>{})}
      if (prepareDesktop) await serve(host,0,prepareDesktop(instance))
      await serve(host,1)
    }
  `)
  // Keep platform and spawn overrides in the fixture process. Exercise the
  // production stdin, maintenance, splash and direct Electron startup paths.
  fixture('capture.mjs', `
    import child from 'node:child_process'
    import {syncBuiltinESMExports} from 'node:module'
    import {EventEmitter} from 'node:events'
    Object.defineProperty(process,'platform',{value:'win32'})
    child.spawn=(exe,args,{env,cwd})=>{
      const win=Object.assign(new EventEmitter(),{connected:true})
      win.send=message=>{
        console.log(JSON.stringify({args,env,cwd,parent:process.env.USERPROFILE,message}))
        const maintenance=message.kind==='maintenance'
        win.emit('message',maintenance?{kind:'maintenance-result',choice:'done'}:{kind:'rendered'})
        win.emit('exit',0)
      }
      setImmediate(()=>win.emit('message',{kind:'request'}))
      return win
    }
    syncBuiltinESMExports()
  `)
  const user={USERPROFILE:'C:\\Users\\测试 用户',HOMEDRIVE:'H:',HOMEPATH:'\\team'}
  const run=(paths,mode='--open')=>{
    const env={PANGEA_GIT_PROFILE_STDIN:'1',PANGEA_RC4_DATA:join(root,'data'),PANGEA_BOOT_TOKEN:'a'.repeat(12),USERPROFILE:root}
    if (process.platform==='win32') env.SystemRoot=process.env.SystemRoot
    const child=spawnSync(process.execPath,['--import','./capture.mjs','portable.mjs',mode],{
      cwd:root,env,encoding:'utf8',timeout:15000,windowsHide:true,
      input:JSON.stringify({git:{SSH_AUTH_SOCK:'private-socket'},codehub:{PANGEA_CODEHUB_TOKEN:'private-token'},
        agent:{...paths,HOME:'private-home',APPDATA:'private-data',PATH:'private-bin',HTTPS_PROXY:'private-proxy'}})
    })
    assert.equal(child.status,0,child.error?.message || child.stderr)
    assert.doesNotMatch(child.stdout+child.stderr,/private-/)
    return child.stdout.trim().split('\n').map(line=>JSON.parse(line))
  }
  const windows=run(user)
  assert.deepEqual(windows.map(w=>w.message.payload?.action || (w.args.includes('--pangea-splash')?'splash':'direct')),
    ['import','readonly','splash','direct'])
  for (const {args,env,cwd,parent,message} of windows) {
    assert.deepEqual(env,{...isolated,...user})
    assert.equal(parent,root)
    assert.equal(cwd,home)
    assert.ok(args.includes('--user-data-dir='+join(home,'electron')))
    assert.ok(!JSON.stringify([args,message]).includes('测试 用户'))
  }
  for (const w of run({USERPROFILE:user.USERPROFILE})) {
    assert.deepEqual(w.env,{...isolated,USERPROFILE:user.USERPROFILE,HOMEDRIVE:'C:',HOMEPATH:'\\Users\\测试 用户'})
  }
  for (const w of run({HOMEDRIVE:'C:',HOMEPATH:'\\Users\\测试 用户'})) assert.equal(w.env.USERPROFILE,user.USERPROFILE)
  for (const w of [...run({USERPROFILE:'relative'}),...run({}),...run(user,'--verify')]) assert.deepEqual(w.env,isolated)
})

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
