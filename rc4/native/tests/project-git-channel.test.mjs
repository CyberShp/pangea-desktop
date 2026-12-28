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
  fixture(plugin + '/package.json', JSON.stringify({exports:{'./project-git':'./profile.mjs'}}))
  fixture(plugin + '/profile.mjs', `
    export let installed = false
    export function installProjectGitProfile(profile) {
      if (profile.HOME !== 'private-用户' || profile.SSH_AUTH_SOCK !== 'private-socket' || profile.NGA_HOME) throw Error('INVALID_PROFILE')
      installed = true
    }
  `)
  fixture('isolation.mjs', `
    export const installDir = import.meta.dirname
    export const isolatedEnvironment = () => ({...process.env, HOME:installDir})
  `)
  fixture('installed-update.mjs', 'export function requestUpdate() {} export function reserveUpdate() {}')
  fixture('boot.mjs', `
    import {installed} from 'dsh-pangea-companion/project-git'
    export async function boot({agentProfile}) {
      if (installed !== !!agentProfile || (installed && (agentProfile.HOME !== 'private-用户' ||
        agentProfile.NGA_HOME !== 'private-nga' || agentProfile.SSH_AUTH_SOCK))) throw Error('AGENT_SCOPE')
      if (JSON.stringify([process.env,process.argv]).includes('private-')) throw Error('LEAK')
      return {stop:async()=>{}, evidence:{installed}}
    }
  `)
  fixture('desktop.mjs', `
    export class DesktopCheckError extends Error {}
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
        agent:{HOME:'private-用户',NGA_HOME:'private-nga'}}),
    })
    const log = readFileSync(join(base,readdirSync(base).find(f=>f.endsWith('.jsonl'))),'utf8')
    assert.doesNotMatch(child.stdout + child.stderr + log, /private-/)
    assert.equal(child.status, 0, child.error?.message || log)
    const events = log.trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(events.filter(e=>e.stage==='host').map(e=>e.attempt), mode==='--open' ? [0,1] : [0])
  }
})
