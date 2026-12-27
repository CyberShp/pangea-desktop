import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

const ids = ['pangea-nga', 'pangea-codeagent', 'pangea-opencode']
const windows = process.platform === 'win32'
const comparable = path => windows ? path.toLowerCase() : path
const inside = (root, path) => {
  const child = relative(root, path)
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep)
}

// Only the current isolated profile is an input. Upgrade import deliberately
// omits runtime commands. Never follow a redirected profile or a settings link.
function hasSettings(file) {
  for (const path of [dirname(file), file]) {
    const info = lstatSync(path, {throwIfNoEntry:false})
    if (!info) return false
    if ((path === file ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) ||
        comparable(realpathSync.native(path)) !== comparable(path)) throw Error('ISOLATION_PATH')
  }
  return true
}

async function resolveSaved(setting, env, backend) {
  const command = typeof setting?.command === 'string' ? setting.command.trim() : ''
  if (!command || setting.available === false) return {available:false}
  // Only restore editable fields. Re-resolve on every boot instead of trusting
  // a stale resolved_command, provider environment or login status from disk.
  const base = {command, args:setting.args, login_status:'not_checked', version_status:'not_checked'}
  try {
    if (windows && (/^[\\/]/.test(command) || /[:]/.test(command.slice(2)))) throw Error('INVALID_PATH')
    const file = await backend.resolveExecutable(command, {PATH:env.PATH, PATHEXT:env.PATHEXT})
    if ((windows && !/\.(?:exe|com|cmd|bat)$/i.test(file)) ||
        inside(env.HOME, file) || inside(env.HOME, realpathSync.native(file))) throw Error('INVALID_PATH')
    return {...base, available:true, resolved_command:file, resolution_status:'resolved',
      launcher_kind:windows && /\.(cmd|bat)$/i.test(file) ? 'windows-batch' : 'direct'}
  } catch {
    return {...base, available:false, resolution_status:'not_found',
      resolution_error:'请填写当前隔离实例目录以外、可执行的本机 Agent 启动命令绝对路径。'}
  }
}

// Called under the instance lock, after the host enters isolation. The ACP
// service snapshots providers before Companion registers the settings route.
export async function prepareAcpSettings(env) {
  if (env.PANGEA_ACP_RUNTIME_CONFIG?.trim()) return
  const providers = Object.fromEntries(ids.map(id => [id,{available:false}]))
  const filePath = join(env.DSH_HOME,'dsh-pangea-companion','acp-runtime-v1.json')
  if (hasSettings(filePath)) {
    const {createAcpSettingsStore} = await import('dsh-pangea-companion')
    const {createAcpProcessBackend} = await import('dsh-pangea-acp/process')
    let saved
    try {
      saved = await createAcpSettingsStore({filePath}).read()
    } catch {
      // Invalid JSON or a bad schema must not prevent access to the workbench.
      // Do not reflect parser output or edit the user's original file on boot.
      for (const id of ids) providers[id] = {available:false, resolution_status:'invalid_settings',
        resolution_error:'无法读取已保存的 Agent 配置，所有 Agent 已停用。请检查配置文件，或在高级启动设置中重新填写并保存。'}
    }
    if (saved) {
      const backend = createAcpProcessBackend()
      try {
        for (const id of ids) providers[id] = await resolveSaved(saved.providers[id], env, backend)
      } finally {
        await backend.dispose()
      }
    }
  }
  const encoded = JSON.stringify({version:1, providers})
  env.PANGEA_ACP_RUNTIME_CONFIG = encoded
  process.env.PANGEA_ACP_RUNTIME_CONFIG = encoded
}
