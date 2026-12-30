import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// Run the shipped parent and its real fork/IPC path with small stand-ins for
// Electron and DSH. A replacement host must receive the same profile privately.
test('Git and external agents receive separate private profiles, including after a worker restart', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'project-git-'))
  t.after(() => rmSync(dir, { recursive:true, force:true }))
  const fixture = (name, src) => writeFileSync(join(dir, name), src)
  for (const name of ['portable.mjs', 'launcher.mjs', 'host-worker.mjs']) {
    copyFileSync(join(import.meta.dirname, '..', name), join(dir, name))
  }
  const plugin = 'node_modules/dsh-pangea-companion'
  mkdirSync(join(dir, plugin), {recursive:true})
  fixture(plugin + '/package.json', JSON.stringify({exports:{'./project-git':'./profile.mjs','./codehub-profile':'./profile.mjs'}}))
  fixture(plugin + '/profile.mjs', `
    export let installed = false, mrInstalled = false
    export function installCodeHubProfile(profile) {
      if (profile.PANGEA_CODEHUB_TOKEN !== 'private-mr' || profile.HOME || profile.SSH_AUTH_SOCK) throw Error('MR_SCOPE')
      mrInstalled = true
    }
    export function installProjectGitProfile(profile) {
      if (profile.HOME !== 'private-用户' || profile.SSH_AUTH_SOCK !== 'private-socket' || profile.NGA_HOME || profile.PANGEA_CODEHUB_TOKEN) throw Error('INVALID_PROFILE')
      installed = true
    }
  `)
  fixture('isolation.mjs', `
    export const installDir = import.meta.dirname
    export const isolatedEnvironment = () => ({...process.env, HOME:installDir})
  `)
  fixture('installed-update.mjs', 'export function requestUpdate() {} export function reserveUpdate() {}')
  fixture('maintenance.mjs', 'export async function beforeStartup() {}')
  fixture('boot.mjs', `
    import {installed, mrInstalled} from 'dsh-pangea-companion/project-git'
    export async function boot({agentProfile}) {
      if (mrInstalled !== installed || agentProfile?.PANGEA_CODEHUB_TOKEN || installed !== !!agentProfile || (installed && (agentProfile.HOME !== 'private-用户' ||
        agentProfile.NGA_HOME !== 'private-nga' || agentProfile.SSH_AUTH_SOCK))) throw Error('AGENT_SCOPE')
      if (JSON.stringify([process.env,process.argv]).includes('private-')) throw Error('LEAK')
      return {stop:async()=>{}, evidence:{installed}}
    }
  `)
  fixture('desktop.mjs', `
    export class DesktopCheckError extends Error {}
    export function maintenanceDesktop() { throw Error('UNEXPECTED_MAINTENANCE') }
    export function prepareDesktop() {}
    export async function openDesktop(host, {check}) {
      if (JSON.stringify([host,process.env,process.argv]).includes('private-')) throw Error('LEAK')
      if (host.evidence.installed !== !check) throw Error('PROFILE_SCOPE')
      if (!check && !globalThis.restarted) {
        globalThis.restarted = true
        process.kill(host.pid, 'SIGKILL')
        await host.exit
      }
    }
  `)
  for (const mode of ['--open','--verify']) {
    const base = join(dir, mode.slice(2))
    const env = {PANGEA_RC4_DATA:base, PANGEA_GIT_PROFILE_STDIN:'1', PANGEA_BOOT_TOKEN:'a'.repeat(12)}
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
    const child = spawnSync(process.execPath, ['portable.mjs', mode], {
      cwd:dir, env, timeout:15000, windowsHide:true, encoding:'utf8',
      input:JSON.stringify({git:{HOME:'private-用户',SSH_AUTH_SOCK:'private-socket'},
        codehub:{PANGEA_CODEHUB_TOKEN:'private-mr'},agent:{HOME:'private-用户',NGA_HOME:'private-nga'}}),
    })
    const log = readFileSync(join(base,readdirSync(base).find(f=>f.endsWith('.jsonl'))),'utf8')
    assert.doesNotMatch(child.stdout + child.stderr + log, /private-/)
    assert.equal(child.status, 0, child.error?.message || log)
    const events = log.trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(events.filter(e=>e.stage==='host').map(e=>e.attempt), mode==='--open' ? [0,1] : [0])
  }
})

test('macOS workbench entry uses one private exchange and no profiles for self-tests', async () => {
  const {runInNewContext} = await import('node:vm')
  const {EventEmitter} = await import('node:events')
  const src = readFileSync(new URL('../../../scripts/pangea-entry.cjs',import.meta.url),'utf8')
  for (const check of [false,true]) {
    const child = new EventEmitter()
    let launch, transfer
    child.send = input => { transfer=input }
    const processMock = Object.assign(new EventEmitter(),{
      versions:{},platform:'darwin',argv:['node','entry',...(check?['--check-ui']:[])],
      env:{HOME:'/private-home',PATH:'/private-bin',SSH_AUTH_SOCK:'private-ssh',
        PANGEA_CODEHUB_TOKEN:'private-mr',PANGEA_CODEHUB_API_URL:'https://repo.example/v4',
        OTHER_SECRET:'private-unrelated',GIT_DIR:'private-checkout'},
    })
    const {createRequire}=await import('node:module')
    const fromEntry=createRequire(new URL('../../../scripts/pangea-entry.cjs',import.meta.url))
    const require = name => {
      if (name==='node:fs') return {existsSync:()=>true}
      if (name==='node:child_process') return {spawn:(...args)=>{launch=args;return child}}
      if (name.endsWith('/dsh/package.json')) return {version:'fixture'}
      if (name.endsWith('components.json')) return {profile:'fresh',dsh:'fixture'}
      return fromEntry(name)
    }
    runInNewContext(src,{require,process:processMock,__dirname:'/app/scripts',console})
    assert.ok(launch)
    assert.doesNotMatch(JSON.stringify(launch),/private-/)
    child.emit('message',{kind:'request-workbench-profiles'})
    if (check) assert.equal(transfer,undefined)
    else {
      assert.equal(transfer.projectGitProfile.HOME,'/private-home')
      assert.equal(transfer.projectGitProfile.SSH_AUTH_SOCK,'private-ssh')
      assert.equal(transfer.codeHubProfile.PANGEA_CODEHUB_TOKEN,'private-mr')
      assert.equal(transfer.projectGitProfile.PANGEA_CODEHUB_TOKEN,undefined)
      assert.equal(transfer.codeHubProfile.HOME,undefined)
      assert.doesNotMatch(JSON.stringify(transfer),/private-unrelated|private-checkout/)
    }
  }
})
