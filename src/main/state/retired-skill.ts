import { createHash, randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

// pangea-agent 5c09d8a2, .agents/skills/private-house-code. Hash the full
// sorted path + NUL + bytes + NUL sequence, for Git's LF and CRLF checkouts.
const original = new Set([
  '1f8534f081e0811ce6e9b573a90d1cfe053da994dbe1a614a568de7515d42960',
  'a385b2bb01a7316dedb55f9c47ce593f4bf2c6f3569e105e75ff69b3d758d39f'
])
const examples = 'English Test Records and Test Cases'
const directories = ['', examples, `${examples}/references`]
const files = [`${examples}/references/calibration-examples.md`, 'LICENSE', 'SKILL.md', 'UPSTREAM.md']

async function isOriginal(root: string): Promise<boolean> {
  const hash = createHash('sha256')
  for (const dir of directories) {
    const path = join(root, dir)
    if (!(await lstat(path)).isDirectory()) return false
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const name = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.isDirectory() ? !directories.includes(name) : !entry.isFile() || !files.includes(name)) return false
    }
  }
  for (const file of files) {
    const path = join(root, file)
    const info = await lstat(path)
    if (!info.isFile() || info.size > 24 * 1024) return false
    hash.update(file).update('\0').update(await readFile(path)).update('\0')
  }
  return original.has(hash.digest('hex'))
}

// A trial's rollback snapshot contains only *new* package paths. Retire old
// content only after publication, or at the next ordinary startup.
export async function retireBundledCodeSkill(launchRoot: string): Promise<void> {
  const agents = join(launchRoot, '.agents')
  const skills = join(agents, 'skills')
  const source = join(skills, 'private-house-code')
  try {
    if (!(await lstat(agents)).isDirectory() || !(await lstat(skills)).isDirectory()) return
    if (!await isOriginal(source)) return
    const retired = join(agents, `.retired-${randomUUID()}`)
    await rename(source, retired)
    // If the directory changed between inspection and rename, put it back.
    if (!await isOriginal(retired).catch(() => false)) {
      await rename(retired, source)
      return
    }
    for (const file of files) await unlink(join(retired, file))
    for (const dir of [...directories].reverse()) await rmdir(join(retired, dir))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[desktop] 旧版编码技能清理未完成', error)
    }
  }
}
