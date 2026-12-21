import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export interface PreparedCandidate {
  candidateId: string
  installRoot: string
  activeRoot: string
  generation: number
}

interface SavedCandidate extends PreparedCandidate {
  archiveFolder: string
  packageSha256: string
  sourceVersion: string
}

function bookmark(updates: string, installRoot: string): string {
  const key = createHash('sha256').update(installRoot.toLowerCase()).digest('hex')
  return join(updates, `prepared-${key}.json`)
}

/** This is only a locator for a previously selected ZIP. Never use this
 * unsigned file as a source of an executable, manifest or installation path. */
export async function findPreparedCandidate(
  updates: string, layout: Omit<PreparedCandidate, 'candidateId'>, sourceVersion: string
): Promise<{ packagePath: string; packageSha256: string; candidateId: string } | undefined> {
  try {
    const path = bookmark(updates, layout.installRoot)
    const info = await lstat(path)
    if (!info.isFile() || info.size > 16_384) return
    const saved: SavedCandidate = JSON.parse(await readFile(path, 'utf8'))
    if (saved?.installRoot !== layout.installRoot || saved.activeRoot !== layout.activeRoot ||
      saved.generation !== layout.generation || saved.sourceVersion !== sourceVersion ||
      typeof saved.candidateId !== 'string' || !/^v[0-9a-f]{12}$/.test(saved.candidateId) ||
      typeof saved.archiveFolder !== 'string' || !/^(import|online)-[A-Za-z0-9]{6}$/.test(saved.archiveFolder) ||
      typeof saved.packageSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(saved.packageSha256)) return
    const folder = join(updates, saved.archiveFolder)
    const packagePath = join(folder, 'pangea-desktop.zip')
    if (!(await lstat(folder)).isDirectory() || !(await lstat(packagePath)).isFile()) return
    return { packagePath, packageSha256: saved.packageSha256, candidateId: saved.candidateId }
  } catch { return undefined }
}

export async function rememberPreparedCandidate(
  updates: string, candidate: PreparedCandidate, sourceVersion: string, packagePath: string, packageSha256: string
): Promise<void> {
  const path = bookmark(updates, candidate.installRoot)
  const temp = path + '.' + randomUUID() + '.tmp'
  const saved: SavedCandidate = {
    ...candidate, sourceVersion, archiveFolder: basename(dirname(packagePath)), packageSha256
  }
  await writeFile(temp, JSON.stringify(saved), { flag: 'wx' })
  try { await rename(temp, path) } finally { await rm(temp, { force: true }) }
}

// Forget only the locator. Never delete an archive based on unsigned JSON.
export async function forgetPreparedCandidate(updates: string, installRoot: string): Promise<void> {
  await rm(bookmark(updates, installRoot), { force: true })
}
