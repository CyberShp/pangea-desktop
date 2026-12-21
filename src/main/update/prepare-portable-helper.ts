import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** The preparing child is owned by Desktop. It cannot request a handoff or
 * change active files, so interrupting it never requires a Desktop restart. */
export async function preparePortableHelper(helperPath: string, planPath: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  try {
    await execFileAsync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', helperPath, '-PlanPath', planPath, '-PrepareOnly'
    ], {
      cwd: dirname(planPath),
      windowsHide: true,
      signal,
      timeout: 60 * 60_000,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'))
    })
  } catch (error) {
    signal.throwIfAborted()
    // The console's code page can differ from UTF-8 on Windows PowerShell 5.1.
    const detail = (await readFile(`${planPath}.prepare-error`, 'utf8').catch(() => '')).replace(/^\uFEFF/, '').trim()
    if (detail.startsWith('PATCH_BASE_UNAVAILABLE:')) {
      throw Object.assign(new Error(`${detail.slice('PATCH_BASE_UNAVAILABLE:'.length).trim()} 请改用目标版本的完整包。`), { code: 'PATCH_BASE_UNAVAILABLE' })
    }
    const reason = detail || (error instanceof Error ? error.message : String(error))
    throw new Error(`新版准备失败：${reason}\n升级日志目录：${dirname(planPath)}`)
  }
}
