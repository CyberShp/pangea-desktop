import { installWaitFeedback } from './install-wait-feedback.mjs'
import { installSettings } from './installed-settings.mjs'
import { installToolSidebar } from './install-tool-sidebar.mjs'
import { stageAgent } from './rc4-stage.mjs'
import { verifyDigest, inputHashes } from './rc4-inputs.mjs'
// Cross builds only stage sources. Windows modules are installed from their own locks.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

process.umask(0o077)
const desktop = resolve(import.meta.dirname, '..')
const stage = join(desktop, 'rc4')
const root = dirname(desktop)
const pluginRepo = join(root, 'dsh-pangea')
const agent = join(root, 'pangea-agent')
const host = join(stage, 'native')
const manifest = path => JSON.parse(readFileSync(path, 'utf8'))
const versions = manifest(join(stage, 'components.json'))
const buildOnly = process.argv.includes('--build')
const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_TERMINAL_PROMPT: '0' }
const run = (cwd, bin, args) => execFileSync(bin, args, { cwd, stdio: 'inherit', env })
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' })
const safeLink = (src, target) => {
  if (!lstatSync(target, { throwIfNoEntry: false })) {
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(relative(dirname(target), src), target, 'dir')
  }
  assert.equal(realpathSync(target), realpathSync(src), 'Unexpected integration path: ' + target)
}
function install(cwd) {
  if (!buildOnly) run(cwd, 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'])
}

const cross = process.platform === 'linux' && buildOnly && process.env.PANGEA_PACKAGE_ONLY === '1'
assert.ok(cross || process.platform === 'darwin', 'Use the isolated macOS workbench or Linux cross-build')
let baseCheckout = false
for (const [repo, revision] of [[desktop, versions.desktop], [pluginRepo, versions.dshPangea], [agent, versions.pangeaAgent]]) {
  assert.equal(realpathSync(repo), repo)
  assert.equal(git(repo, 'rev-parse', '--show-toplevel').trim(), repo)
  if (git(repo, 'branch', '--show-current').trim() === versions.baseBranch) baseCheckout = true
  git(repo, 'merge-base', '--is-ancestor', revision, 'HEAD')
}
// A clean replay can use the target branch name only with a matching snapshot.
if (baseCheckout || cross) {
  assert.equal(process.env.PANGEA_RC4_ISOLATED_ROOT, root, 'Use an independent integration branch or explicitly identify the isolated replay root')
  assert.equal(desktop, join(root, 'desktop'), 'Expected isolated desktop layout')
  assert.deepEqual(inputHashes(), versions.inputSha256, 'Base branch replay requires the reviewed source snapshot')
}
const pin = manifest(join(desktop, 'pangea.components.json'))
for (const name of ['dshPangea','pangeaAgent','pangeaVerify']) assert.equal(versions[name],pin[name].commit)
assert.equal(verifyDigest(join(root,'runtime','verify')),versions.inputSha256.pangeaVerify,'Unexpected pangea-verify source')
assert.equal(process.versions.node, versions.node, 'Use the integration Node runtime')
for (const subdir of ['native/evidence', 'native/.vendor', 'isolation/tmp', 'isolation/home', 'runtime']) {
  mkdirSync(join(stage, subdir), { recursive: true })
}
if (!cross) {
  safeLink(join(root, 'node'), join(stage, 'node'))
  safeLink(join(root, 'runtime/env'), join(stage, 'runtime/env'))
  assert.ok(existsSync(join(stage, 'runtime/env/bin/python')))
}
const clients = ['dsh-pangea', 'dsh-pangea-companion', 'dsh-pangea-asset-catalog']
// Build the installed shell in a private copy. lib/client.js in the plugin
// checkout is tracked, so the upstream input and its fingerprint stay intact.
const source = join(pluginRepo,'plugins','dsh-pangea')
const client = mkdtempSync(join(stage,'runtime','.desktop-client-'))
for (const part of ['scripts','src','package.json','cordis.patch.yml']) {
  cpSync(join(source,part),join(client,part),{recursive:true,mode:constants.COPYFILE_FICLONE})
}
run(client,process.execPath,['scripts/build-client.mjs'])
installSettings(client,manifest(join(desktop,'package.json')).version,versions)
run(client,process.execPath,['--check','lib/client.js'])
const target = join(stage,'plugins','dsh-pangea')
const existing = lstatSync(target,{throwIfNoEntry:false})
if (existing) {
  const previous = realpathSync(target)
  assert.ok(existing.isSymbolicLink() && (previous===source ||
    (dirname(previous)===join(stage,'runtime') && previous.startsWith(join(stage,'runtime','.desktop-client-')))),
    'Unexpected Desktop client link')
}
const link = join(client, 'plugin-link')
symlinkSync(relative(dirname(target),client),link,'dir')
renameSync(link,target)
for (const name of [...clients.slice(1), 'dsh-pangea-acp']) {
  safeLink(join(pluginRepo, 'plugins', name), join(stage, 'plugins', name))
}
const electron = join(host, '.vendor/electron')
const verify = join(pluginRepo, 'plugins/dsh-pangea-companion/vendor/pangea-verify')
for (const [source, destination] of [...(cross ? [] : [['electron', electron]]), ['verify', verify]]) {
  // Preserve macOS framework links inside the copied bundle. Absolute links
  // back to the source prevent sandboxed Electron helpers from loading ICU.
  if (!existsSync(destination)) cpSync(realpathSync(join(root, 'runtime', source)), destination, {
    recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
  })
}
if (!cross) {
  assert.ok(lstatSync(electron).isDirectory() && realpathSync(electron) === electron, 'Expected an independent Electron application bundle')
  assert.equal(readFileSync(join(electron, 'version'), 'utf8').trim(), versions.electron)
}
assert.ok(existsSync(join(verify, 'src/index.js')))
assert.equal(verifyDigest(verify),versions.inputSha256.pangeaVerify,'Stale pangea-verify vendor copy')

stageAgent(agent, join(stage,'runtime/agent'))
if (!cross) {
  install(join(pluginRepo, 'plugins/dsh-pangea-acp'))
  install(host)
  installToolSidebar(host)
  installWaitFeedback(host)
  const modules = join(host, 'node_modules')
  for (const dir of [stage, root]) safeLink(modules, join(dir, 'node_modules'))
  for (const name of [...clients, 'dsh-pangea-acp', 'dsh-pangea-product']) {
    assert.equal(realpathSync(join(modules, name)), realpathSync(join(stage, 'plugins', name)))
  }
  assert.equal(manifest(join(modules, '@deepseek-ai/dsh/package.json')).version, versions.dsh)
  assert.ok(!existsSync(join(modules, '@deepseek-ai/dsh-subagent-acp')), 'Unexpected legacy ACP runtime')
}
for (const name of clients.slice(1)) {
  const cwd = join(pluginRepo, 'plugins', name)
  run(cwd, process.execPath, ['scripts/build-client.mjs'])
  run(cwd, process.execPath, ['--check', 'lib/client.js'])
}
console.log('Integration workspace ready with DSH ' + versions.dsh + ' and dsh-pangea-acp')
