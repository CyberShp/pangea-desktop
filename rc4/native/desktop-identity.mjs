import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const revision = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value : null
const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) ? value : null

// Each version directory carries its own manifest. Do not look at 'latest',
// the user's environment, the old base checkout or a previous import marker.
export function readDesktopIdentity(nativeRoot) {
  const file = join(nativeRoot, '..', '..', 'versions.json')
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > 256 * 1024) return null
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    if (manifest.profile !== 'installed' || manifest.schemaVersion !== 1 || !version(manifest.version)) return null
    const components = Object.freeze({
      dshPangea: revision(manifest.dshPangea), pangeaAgent: revision(manifest.pangeaAgent),
      pangeaVerify: revision(manifest.pangeaVerify),
      dsh: typeof manifest.dsh === 'string' && /^[0-9a-z.-]{1,48}$/i.test(manifest.dsh) ? manifest.dsh : null,
    })
    const main = readFileSync(join(nativeRoot, 'out', 'main', 'index.js'))
    return Object.freeze({version:manifest.version, commit:revision(manifest.buildCommit), components,
      main_sha256:createHash('sha256').update(main).digest('hex')})
  } catch { return null }
}

export function identityEnvironment(identity) {
  return identity ? { PANGEA_DESKTOP_VERSION: identity.version,
    PANGEA_DESKTOP_PROVENANCE: JSON.stringify(identity) } : {}
}
