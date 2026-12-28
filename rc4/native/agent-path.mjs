import { execFile } from 'node:child_process'
import path, { delimiter, isAbsolute, win32 } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const marker = '__PANGEA_AGENT_PATHS__'
const configPaths = [
  'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME',
  'NGA_HOME','NGA_CONFIG','NGA_CONFIG_DIR','NGA_CONFIG_PATH',
  'CODEAGENT_HOME','CODEAGENT_CONFIG','CODEAGENT_CONFIG_DIR','CODEAGENT_CONFIG_PATH',
  'CODEAGENT3_HOME','CODEAGENT3_CONFIG','CODEAGENT3_CONFIG_DIR','CODEAGENT3_CONFIG_PATH',
  'OPENCODE_HOME','OPENCODE_CONFIG','OPENCODE_CONFIG_DIR','OPENCODE_DATA_DIR',
]

// Re-read installed paths on a manual rescan (the GUI process's PATH is a
// startup snapshot). A profile may add a version manager or a CLI shim. Only
// request executable and config paths, never the entire shell environment.
async function windowsShellPaths(env, profile) {
  // A profile without an interactive user may only use its supplied paths.
  if (!profile.USERNAME || !profile.USERPROFILE) return ''
  const root = env.SystemRoot
  const shell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = [
    '$ErrorActionPreference="SilentlyContinue"',
    'if (Test-Path -LiteralPath $PROFILE) { try { . $PROFILE *> $null } catch {} }',
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    '$paths=@($env:PATH,[Environment]::GetEnvironmentVariable("Path","Machine"),[Environment]::GetEnvironmentVariable("Path","User"))',
    '$result=@{PATH=[Environment]::ExpandEnvironmentVariables(($paths -join ";"))}',
    'foreach ($key in @("'+configPaths.join('","')+'")) { $result[$key]=[Environment]::GetEnvironmentVariable($key) }',
    '[Console]::Write("'+marker+'"+(ConvertTo-Json -InputObject $result -Compress))',
  ].join('; ')
  const paths = Object.fromEntries(configPaths.filter(key => profile[key]).map(key => [key,profile[key]]))
  try {
    const {stdout} = await run(shell, ['-NoLogo','-NonInteractive','-NoProfile','-Command',script], {
      windowsHide:true, timeout:3000, maxBuffer:256*1024, cwd:root,
      env:{...paths, SystemRoot:root, WINDIR:root, ComSpec:env.ComSpec, PATHEXT:env.PATHEXT,
        TEMP:env.TEMP, TMP:env.TMP, USERPROFILE:profile.USERPROFILE, HOME:profile.HOME,
        APPDATA:profile.APPDATA, LOCALAPPDATA:profile.LOCALAPPDATA, PATH:profile.PATH,
        HOMEDRIVE:profile.HOMEDRIVE, HOMEPATH:profile.HOMEPATH, USERNAME:profile.USERNAME},
    })
    return stdout
  } catch {
    // The launcher still has the user's PATH on locked-down desktops.
    return ''
  }
}

export function windowsAgentProfile(home, profile, stdout) {
  let shell = {}
  const start = stdout.lastIndexOf(marker)
  if (start >= 0) {
    try { shell = JSON.parse(stdout.slice(start+marker.length)) ?? {} } catch { /* use the launch snapshot */ }
  }
  const result = {...profile, PATH:windowsAgentPath(home,profile,typeof shell.PATH === 'string' ? shell.PATH : '')}
  for (const key of configPaths) {
    const value = shell[key]
    if (typeof value === 'string' && /^[a-z]:[\\/]/i.test(value) &&
        !/[\0\r\n"]/.test(value) && outside(home,value,win32)) result[key] = value
  }
  return result
}

export function windowsAgentPath(home, profile, livePath) {
  const entries = [livePath, profile.PATH,
    profile.APPDATA && win32.join(profile.APPDATA,'npm'),
    profile.USERPROFILE && win32.join(profile.USERPROFILE,'.opencode','bin'),
    profile.USERPROFILE && win32.join(profile.USERPROFILE,'.local','bin'),
    profile.LOCALAPPDATA && win32.join(profile.LOCALAPPDATA,'Microsoft','WinGet','Links')]
  const seen = new Set()
  return entries.filter(Boolean).join(';').split(';').map(entry => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(entry => {
      if (!/^[a-z]:[\\/]/i.test(entry) || /[\0\r\n"]/.test(entry)) return false
      const key = win32.normalize(entry).toLowerCase()
      if (seen.has(key) || !outside(home, entry, win32)) return false
      seen.add(key)
      return true
    }).join(';')
}

function outside(home, entry, paths) {
  const rel = paths.relative(home,entry)
  return paths.isAbsolute(rel) || rel === '..' || rel.startsWith('..'+paths.sep)
}

export async function agentSearchProfile(env, profile) {
  if (!profile) return
  if (process.platform === 'win32') return windowsAgentProfile(env.HOME,profile,await windowsShellPaths(env,profile))
  const PATH = (profile.PATH || '').split(delimiter).filter(entry => isAbsolute(entry) &&
    outside(env.HOME, entry, path)).join(delimiter)
  return {...profile, PATH}
}
