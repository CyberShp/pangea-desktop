import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// The renderer uses an in-memory partition and a different loopback port on
// every launch. Persist only visual preferences, outside the task database.
type DisplayState = { version: 1, reduced: boolean, favorites: Record<string, string[]> }
const MAX_BYTES = 256 * 1024
const taskIds = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length <= 2048 &&
  Array.from(ids).every(id => typeof id === 'string' && /^task-[a-zA-Z0-9_-]{1,128}$/.test(id))
function scopeId(workspace: unknown): string | null {
  if (typeof workspace !== 'string' || !workspace.trim() || workspace.length > 32768 || workspace.includes('\0')) return null
  return createHash('sha256').update(process.platform === 'win32' ? workspace.toLowerCase() : workspace).digest('hex')
}
function valid(data: unknown): data is DisplayState {
  if (!data || typeof data !== 'object') return false
  const state = data as DisplayState
  return state.version === 1 && typeof state.reduced === 'boolean' &&
    !!state.favorites && typeof state.favorites === 'object' && !Array.isArray(state.favorites) &&
    Object.keys(state).every(k => ['version','reduced','favorites'].includes(k)) &&
    Object.entries(state.favorites).every(([key,ids]) => /^[0-9a-f]{64}$/.test(key) && taskIds(ids))
}

export async function displayPreferences(directory: string) {
  const file = join(directory, 'pangea-display-v1.json')
  let saved: DisplayState = { version: 1, reduced: false, favorites: {} }
  let writable = true
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > MAX_BYTES) throw Error('invalid display preferences')
    const data: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!valid(data)) throw Error('unknown display preferences')
    saved = data
  } catch (error) {
    // Do not replace an unreadable or newer preference format.
    writable = (error as NodeJS.ErrnoException)?.code === 'ENOENT'
  }

  // One window owns this instance. Serialize successive taps, and let reads
  // during a route change observe all preceding operations in the same order.
  let pending = Promise.resolve(true)
  const edit = (change: (next: DisplayState) => void) => {
    pending = pending.then(async () => {
      if (!writable) return false
      const next = { ...saved, favorites: { ...saved.favorites } }
      change(next)
      const json = JSON.stringify(next)
      if (Buffer.byteLength(json) > MAX_BYTES) return false
      const temp = file + '.' + randomUUID()
      try {
        await writeFile(temp, json, { flag: 'wx', mode: 0o600 })
        await rename(temp, file)
        saved = next
        return true
      } catch {
        await unlink(temp).catch(() => {})
        return false
      }
    })
    return pending
  }
  return {
    get reduced() { return saved.reduced },
    setReduced(value: unknown) {
      if (typeof value !== 'boolean') return Promise.resolve(false)
      return edit(next => { next.reduced = value })
    },
    async favorites(workspace: unknown) {
      const key = scopeId(workspace)
      if (!key || !writable) return null
      await pending
      return [...(saved.favorites[key] ?? [])]
    },
    setFavorites(workspace: unknown, value: unknown) {
      const key = scopeId(workspace)
      if (!key || !taskIds(value)) return Promise.resolve(false)
      const ids = [...new Set(value)]
      return edit(next => {
        if (ids.length) next.favorites[key] = ids
        else delete next.favorites[key]
      })
    },
  }
}
