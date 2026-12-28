import { randomUUID } from 'node:crypto'
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Native selection grants access to this exact path. Reject redirected
// parents and junctions, even when the destination is a valid project.
async function checkedPrecisionInput(selected: string, file: boolean) {
  const path = await realpath(selected)
  if (!isAbsolute(selected) || relative(resolve(selected), path)) {
    throw new Error('请选择实际文件或目录，不要通过链接或重定向路径选择')
  }
  const info = await stat(path)
  if (file ? !info.isFile() || info.size > 4 * 1024 * 1024 : !info.isDirectory()) {
    throw new Error(file ? '请选择不超过 4 MiB 的普通 JSON 文件' : '请选择实际目录')
  }
  return path
}

// Only the main process can grant a selection. A renderer receives a short-lived
// ticket, never an API for requesting the contents of an arbitrary host path.
export async function selectPrecisionInputs(home: string, select: (
  title: string, file: boolean, base?: string
) => Promise<string | undefined>, allowCapture?: (project: string) => Promise<boolean | null>) {
  const path = await select('选择自动化工程根目录', false)
  if (!path) return null
  const project = await checkedPrecisionInput(path, false)
  const dir = await select('选择工程内的特性脚本目录', false, project)
  if (!dir) return null
  const scripts = relative(project, await checkedPrecisionInput(dir, false)) || '.'
  if (isAbsolute(scripts) || scripts.split(sep)[0] === '..') throw new Error('脚本目录必须位于选定工程内')
  const topology = await select('选择 Topo 文件（JSON）', true, project)
  if (!topology) return null
  const topo = await checkedPrecisionInput(topology, true)
  const reference = await select('选择原脚本对照文件（JSON），取消可跳过对照', true)
  const validation = reference ? await checkedPrecisionInput(reference, true) : undefined
  const trustedComparison = !validation && allowCapture ? await allowCapture(project) : false
  if (trustedComparison === null) return null
  const ticket = randomUUID()
  const folder = join(home, 'tickets')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await writeFile(join(folder, ticket + '.json'), JSON.stringify({
    project, scripts, topo, validation, trustedComparison, expires: Date.now() + 15 * 60_000
  }), { flag: 'wx', mode: 0o600 })
  return { ticket, project: basename(project), scripts, topo: basename(topo), trustedComparison, validation: validation && basename(validation) }
}
