import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

// Only an explicit action in the product window can request a browser hand-off.
// Do not allow embedded credentials, OS handlers or an untrusted frame to open it.
export async function openBuildLink(value: unknown, open: (url: string) => Promise<void>) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/\\]/i.test(value) ||
      /[\u0000-\u001f\u007f\\]/.test(value)) return 'invalid'
  const url = URL.parse(value)
  if (!url?.hostname || url.username || url.password) return 'invalid'
  try {
    await open(url.href)
    return 'opened'
  } catch {
    return 'failed'
  }
}

// Never pass the package itself, a URL, shortcut, network location or a
// redirected directory to the platform's default file handler.
export async function openBuildDirectory(value: unknown, open: (directory: string) => Promise<string>) {
  const win = process.platform === 'win32'
  if (typeof value !== 'string' || !isAbsolute(value) || /^(?:[\\/]{2})|[\x00-\x1f\x7f]/.test(value) ||
      (win && !/^[a-z]:\\[^:]*$/i.test(value)) ||
      (process.platform === 'darwin' && /\.(app|workflow|bundle|pkg)$/i.test(value))) return 'blocked'
  try {
    const path = await realpath(value)
    if ((win ? path.toLowerCase() !== value.toLowerCase() : path !== value) ||
        !(await lstat(path)).isDirectory()) return 'blocked'
    return await open(path) ? 'failed' : 'opened'
  } catch { return 'failed' }
}
