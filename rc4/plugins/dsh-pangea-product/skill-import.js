import { buffer } from 'node:stream/consumers'
import { crc32 } from 'node:zlib'
import { posix } from 'node:path'
import { parse } from 'yaml'
import { fromBufferPromise } from 'yauzl'

export class ExtensionError extends Error {
  constructor(message, status = 400) { super(message); this.status = status }
}

const maxBytes = 32 * 1024 * 1024
export const maxFiles = 4096
const tooLarge = () => new ExtensionError('技能包解压前后均不得超过 32 MiB 或 4096 个文件。', 413)
const invalid = () => new ExtensionError('请检查技能包内的文件名、路径和文件内容。')

// Validate before discarding a folder prefix. Treat case aliases and Windows
// device names identically on all hosts, including macOS development builds.
function checkPath(path) {
  if (typeof path !== 'string' || path.length > 1024 || path.split('/').some(part =>
    !part || part.length > 255 || /[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw invalid()
}

function decode(value) {
  if (typeof value !== 'string' || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value) ||
      value.slice(0, -2).includes('=') || /=.$/.test(value) && !value.endsWith('==')) throw invalid()
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > maxBytes) throw tooLarge()
  return bytes
}

async function unzip(data, add) {
  let archive
  try {
    // Windows archives can use backslashes. yauzl converts them to "/" before
    // validating, so traversal checks and duplicate detection use the same path.
    archive = await fromBufferPromise(decode(data), { strictFileNames: false })
    if (archive.entryCount > maxFiles * 2) throw tooLarge()
    let size = 0
    for await (const entry of archive.eachEntry()) {
      const directory = entry.fileName.endsWith('/')
      checkPath(directory ? entry.fileName.slice(0, -1) : entry.fileName)
      const type = (entry.externalFileAttributes >>> 16) & 0xf000
      if (entry.isEncrypted() || type && type !== (directory ? 0x4000 : 0x8000)) {
        throw new ExtensionError('ZIP 中含加密文件、符号链接或特殊文件。')
      }
      if (directory) continue
      size += entry.uncompressedSize
      if (size > maxBytes) throw tooLarge()
      // yauzl enforces the declared uncompressed length while streaming.
      const bytes = await buffer(await archive.openReadStreamPromise(entry))
      if (bytes.length !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) throw invalid()
      add(entry.fileName, bytes)
    }
  } catch (error) {
    if (error instanceof ExtensionError) throw error
    throw new ExtensionError('ZIP 无法解压，请检查压缩包格式、路径和完整性。')
  } finally { archive?.close() }
}

function skillName(bytes, folder) {
  if (bytes.length > 1024 * 1024) throw new ExtensionError('目录包中的 SKILL.md 不得超过 1 MiB。')
  let name
  try {
    const raw = new TextDecoder('utf-8', { fatal:true }).decode(bytes)
    if (!raw.trim() || raw.includes('\0')) throw invalid()
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/)
    if (match) {
      const header = parse(match[1], { maxAliasCount:0 })
      name = header?.name
      if (!match[2].trim() || header?.description !== undefined && typeof header.description !== 'string') throw invalid()
    } else if (/^---\r?\n/.test(raw)) throw invalid()
    // Legacy directory packages with no name are addressed by folder name.
    name ??= posix.basename(folder)
    if (typeof name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,99}$/u.test(name)) throw invalid()
    checkPath(name)
    return name
  } catch {
    throw new ExtensionError('请检查 ' + (folder || '根目录') + '/SKILL.md 的 UTF-8 编码、名称、YAML 文件头和正文。')
  }
}

// Parse every package before touching a live directory. A parent folder can
// include unrelated files and several independent skill subdirectories.
export async function readPackages({ files, zip }, { build = false } = {}) {
  const paths = new Set()
  const items = []
  const packages = new Map()
  const names = new Set()
  let size = 0
  function add(path, bytes) {
    checkPath(path)
    size += bytes.length
    if (size > maxBytes || paths.size >= maxFiles) throw tooLarge()
    const key = path.normalize('NFC').toLowerCase()
    if (paths.has(key)) throw new ExtensionError('技能包中存在重名文件，请检查大小写。')
    paths.add(key)
    if (path.split('/').includes('__MACOSX') || posix.basename(path) === '.DS_Store') return
    const folder = path.slice(0, path.lastIndexOf('/') + 1)
    if (posix.basename(path).toLowerCase() === 'skill.md') {
      const name = skillName(bytes, folder)
      if (names.has(name.toLowerCase())) throw new ExtensionError('本次选择了多个同名技能：' + name)
      names.add(name.toLowerCase())
      packages.set(folder, { name, files:new Map([['SKILL.md', bytes]]) })
    } else items.push({path, folder, bytes})
  }
  if (zip !== undefined && files === undefined) await unzip(zip, add)
  else if (Array.isArray(files) && zip === undefined) {
    if (files.length > maxFiles) throw tooLarge()
    for (const file of files) add(file?.path, decode(file?.data))
  } else throw invalid()
  if (!packages.size) throw new ExtensionError('所选文件夹或 ZIP 中没有找到 SKILL.md。')
  for (let {path, folder, bytes} of items) {
    while (folder && !packages.has(folder)) folder = folder.slice(0, folder.lastIndexOf('/', folder.length - 2) + 1)
    const pkg = packages.get(folder)
    if (pkg) pkg.files.set(path.slice(folder.length), bytes)
  }
  if (build) return [...packages.values()] // The dedicated installer validates the complete build declaration.
  for (const pkg of packages.values()) {
    const manifest = pkg.files.get('pangea.json')
    if (manifest) {
      let config
      try { config = JSON.parse(manifest.toString('utf8')) } catch { /* custom metadata */ }
      if (config?.capability === 'build' || config?.capability === 'fetch' || config?.protocol === 'pangea-build-v1') {
        throw new ExtensionError(pkg.name + ' 需要专用安装入口，请选择「安装为构建或取包技能」。')
      }
    }
  }
  return [...packages.values()]
}
