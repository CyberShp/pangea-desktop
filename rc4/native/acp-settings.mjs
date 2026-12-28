import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { agentSearchProfile } from './agent-path.mjs'

const commands = {'pangea-nga':'nga','pangea-codeagent':'codeagent','pangea-opencode':'opencode'}
const ids = Object.keys(commands)
const windows = process.platform === 'win32'
const comparable = path => windows ? path.toLowerCase() : path
const inside = (root, path) => {
  const child = relative(root, path)
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep)
}

// Saved overrides belong to this instance. Never follow a redirected profile or settings link.
function hasSettings(file) {
  for (const path of [dirname(file), file]) {
    const info = lstatSync(path, {throwIfNoEntry:false})
    if (!info) return false
    if ((path === file ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) ||
        comparable(realpathSync.native(path)) !== comparable(path)) throw Error('ISOLATION_PATH')
  }
  return true
}

async function resolveProvider(id, setting, env, backend, profile) {
  const saved = typeof setting?.command === 'string' ? setting.command.trim() : ''
  const command = saved || (profile && commands[id])
  if (!command || setting?.available === false) return {available:false}
  // Only restore editable fields. Re-resolve on every boot instead of trusting
  // a stale resolved_command, provider environment or login status from disk.
  const base = {command, args:setting?.args ?? ['acp'], login_status:'not_checked', version_status:'not_checked'}
  try {
    if (windows && (/^[\\/]/.test(command) || /[:]/.test(command.slice(2)))) throw Error('INVALID_PATH')
    const file = await backend.resolveExecutable(command, {PATH:profile?.PATH ?? env.PATH, PATHEXT:env.PATHEXT})
    if ((windows && !/\.(?:exe|com|cmd|bat)$/i.test(file)) ||
        inside(env.HOME, file) || inside(env.HOME, realpathSync.native(file))) throw Error('INVALID_PATH')
    return {...base, available:true, resolved_command:file, resolution_status:'resolved',
      launcher_kind:windows && /\.(cmd|bat)$/i.test(file) ? 'windows-batch' : 'direct'}
  } catch {
    return {...base, available:false, resolution_status:'not_found',
      resolution_error:'未找到可用的本机 Agent 命令。请确认该程序已安装并加入当前用户 PATH，然后重新检测。'}
  }
}

// An explicit integration config owns the complete session. A normal desktop
// launch can discover missing providers. Self-tests never use a login profile.
async function discoverAgents(env, input) {
  const profile = await agentSearchProfile(env, input)
  const providers = Object.fromEntries(ids.map(id => [id,{available:false}]))
  const filePath = join(env.DSH_HOME,'dsh-pangea-companion','acp-runtime-v1.json')
  let settings = {}, invalid = new Set()
  try {
    if (hasSettings(filePath)) {
      const {createAcpSettingsStore} = await import('dsh-pangea-companion')
      const saved = await createAcpSettingsStore({filePath}).readForDiscovery(ids)
      settings = saved.providers
      invalid = saved.invalid
    }
  } catch {
    // An unreadable or redirected settings file must never supply commands.
    // Keep the workbench available for viewing history and retrying discovery.
    for (const id of ids) providers[id] = {available:false, resolution_status:'invalid_settings',
      resolution_error:'无法读取 acp-runtime-v1.json，请检查配置文件及路径后重新检测。'}
    return {version:1, providers, profile}
  }
  for (const id of invalid) providers[id] = {available:false, resolution_status:'invalid_provider',
    resolution_error:'此 Agent 的配置无效，请检查 acp-runtime-v1.json 后重新检测。'}
  if (profile || Object.keys(settings).length) {
    const {createAcpProcessBackend} = await import('dsh-pangea-acp/process')
    const backend = createAcpProcessBackend()
    try {
      await Promise.all(ids.map(async id => {
        if (!invalid.has(id)) providers[id] = await resolveProvider(id, settings[id], env, backend, profile)
      }))
    } finally {
      await backend.dispose()
    }
  }
  return {version:1, providers, profile}
}

// Recheck the user's PATH and saved command at the time of consent. An
// explicit learning executable takes priority and gets identical path checks.
async function precisionLauncher(env, discover) {
  const id = 'pangea-opencode'
  const {profile, providers} = await discover()
  let provider = providers[id]
  const command = env.PANGEA_PRECISION_OPENCODE?.trim()
  if (command) {
    const {createAcpProcessBackend} = await import('dsh-pangea-acp/process')
    const backend = createAcpProcessBackend()
    try { provider = await resolveProvider(id, {command}, env, backend, profile) }
    finally { await backend.dispose() }
  }
  if (!provider?.available) throw Error('未找到可用的 OpenCode，请检查本机安装、用户 PATH 和 OpenCode 命令设置后重试')
  const {desktopOpenCodeLauncher} = await import('dsh-pangea-acp/desktop')
  return desktopOpenCodeLauncher(profile, provider, env)
}

// This runs under the instance lock, before the product ACP service starts.
// Keep the profile private even when the client requests a fresh snapshot.
export async function prepareAcpSettings(env, agentProfile) {
  const discover = () => discoverAgents(env, agentProfile)
  if (agentProfile) {
    const {installDesktopUserProfile} = await import('dsh-pangea-companion/desktop-user')
    installDesktopUserProfile(agentProfile, () => precisionLauncher(env, discover))
  }
  if (env.PANGEA_ACP_RUNTIME_CONFIG?.trim()) return
  const {version, providers, profile} = await discover()
  if (profile) {
    const {installDesktopAgents} = await import('dsh-pangea-acp/desktop')
    installDesktopAgents({profile, discover})
  }
  const encoded = JSON.stringify({version, providers})
  env.PANGEA_ACP_RUNTIME_CONFIG = encoded
  process.env.PANGEA_ACP_RUNTIME_CONFIG = encoded
}
