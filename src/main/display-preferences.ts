import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// The renderer uses an in-memory partition and a different loopback port on
// every launch. Persist only visual preferences, outside the task database.
type DisplayState = { version: 1, reduced: boolean, favorites: Record<string, string[]> }
const MAX_BYTES = 256 * 1024
// Keep the v1 favorites file usable by earlier installers. No workspace,
// task, message, asset or arbitrary CSS value may enter the motion profile.
const motionOptions = {
  shape: ['rose', 'moon', 'ripple', 'orbit'],
  speed: ['relaxed', 'normal', 'brisk'],
  background: ['off', 'subtle', 'normal', 'rich'],
  text: ['fade', 'sentence', 'direct'],
  hover: ['off', 'soft', 'light'],
  transition: ['shared', 'fade', 'off'],
  follow: ['auto', 'manual'],
} as const
type MotionProfile = { [K in keyof typeof motionOptions]: typeof motionOptions[K][number] }
function motionProfile(input: unknown): MotionProfile | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const entries = Object.entries(motionOptions)
  if (Object.keys(input).length !== entries.length) return null
  const values: Record<string, string> = {}
  for (const [key, options] of entries) {
    if (!Object.hasOwn(input, key)) return null
    const value = (input as Record<string, unknown>)[key]
    if (typeof value !== 'string' || !(options as readonly string[]).includes(value)) return null
    values[key] = value
  }
  return values as MotionProfile
}

async function visualProfile(directory: string) {
  const file = join(directory, 'pangea-motion-v1.json')
  let value: MotionProfile | null = null
  let writable = true
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > 2048) throw Error('Unknown motion preferences')
    value = motionProfile(JSON.parse(await readFile(file, 'utf8')))
    writable = !!value
  } catch (e) {
    writable = (e as NodeJS.ErrnoException)?.code === 'ENOENT'
  }
  let pending = Promise.resolve(true)
  return {
    read: () => value && { ...value },
    save(input: unknown) {
      const next = motionProfile(input)
      if (!next || !writable) return Promise.resolve(false)
      pending = pending.then(async () => {
        const temp = file + '.' + randomUUID()
        try {
          await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
          await rename(temp, file)
          value = next
          return true
        } catch {
          await unlink(temp).catch(() => {})
          return false
        }
      })
      return pending
    },
  }
}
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
  const motion = await visualProfile(directory)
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
    get motion() { return motion.read() },
    setMotion: motion.save,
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
