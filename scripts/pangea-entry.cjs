// Node and "electron ." both enter through the same supervised PANGEA host.
const { join } = require('node:path')
const { existsSync } = require('node:fs')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const native = join(__dirname, '..', 'rc4', 'native')
const manifest = require('../rc4/components.json')
const electron = process.versions.electron && require('electron').app
function exit(code) {
  if (electron) electron.exit(code)
  else process.exitCode = code
}
function main() {
  const args = process.argv.slice(2)
  const check = args.length === 1 && args[0] === '--check-ui'
  if (!check && args.length) throw Error('仅支持 --check-ui 自检或无参数启动。')
  if (process.platform !== 'darwin') throw Error('请在 Windows 解包目录中运行 PANGEA.exe。')
  if (!existsSync(join(native, 'out/rc4-build.json'))) throw Error('请先构建 PANGEA。')
  const version = require(join(native,'node_modules/@deepseek-ai/dsh/package.json')).version
  if (manifest.profile !== 'fresh' || version !== manifest.dsh) throw Error('DSH 版本与 PANGEA 组件清单不符。')
  const bin = join(native, '../node/bin')
  const home = join(native, '.buildhome')
  const env = { HOME:home, PATH:bin+':/usr/bin:/bin', LANG:'en_US.UTF-8', GIT_LFS_SKIP_SMUDGE:'1' }
  if (!check && process.env.PANGEA_ACP_RUNTIME_CONFIG) env.PANGEA_ACP_RUNTIME_CONFIG = process.env.PANGEA_ACP_RUNTIME_CONFIG
  if (!check) Object.assign(env, require('../rc4/native/knowledge-env.cjs')(process.env))
  const flags = check ? ['--check-ui','--instance=check-'+randomUUID()] : ['--instance=workbench']
  const child = spawn(join(bin,'node'), [join(native,'launcher.mjs'),'--acp',...flags], {
    cwd:native, env, stdio:check ? 'inherit' : ['inherit','inherit','inherit','ipc'],
  })
  // The macOS development shell has an isolated HOME as well. Forward only
  // these two profiles over private IPC, never in a renderer/Agent environment.
  if (!check) child.once('message', message => {
    if (message?.kind !== 'request-workbench-profiles') return
    const select = keys => Object.fromEntries(keys.filter(k => typeof process.env[k] === 'string').map(k => [k,process.env[k]]))
    const projectGitProfile = select(['HOME','USERPROFILE','PATH','XDG_CONFIG_HOME',
      'SSH_AUTH_SOCK','SSH_AGENT_PID','SSH_ASKPASS','SSH_ASKPASS_REQUIRE','DISPLAY','GIT_SSH','GIT_SSH_COMMAND',
      'GIT_SSH_VARIANT','GIT_ASKPASS','GIT_CONFIG_GLOBAL','GIT_CONFIG_SYSTEM','GIT_CONFIG_NOSYSTEM',
      'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','GIT_SSL_CAINFO','GIT_SSL_CAPATH','SSL_CERT_FILE','SSL_CERT_DIR'])
    const codeHubProfile = select(['PANGEA_CODEHUB_TOKEN','PANGEA_CODEHUB_API_URL'])
    child.send({kind:'workbench-profiles',projectGitProfile,codeHubProfile})
  })
  for (const sig of ['SIGINT','SIGTERM']) process.once(sig, () => child.kill(sig))
  if (electron) {
    electron.on('window-all-closed', () => {})
    electron.once('before-quit', () => { if (child.exitCode === null) child.kill('SIGTERM') })
  }
  child.on('error', err => { console.error(err.message); exit(1) })
  child.once('exit', code => exit(code ?? 1))
}
try { main() } catch (err) { console.error(err.message); exit(1) }
