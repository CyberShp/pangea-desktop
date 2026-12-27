// The native menu reads a user-selected release on a mounted share. Never
// execute a path supplied by the share, the renderer, or the manifest.
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'

const manifest = 'release.json'
const signature = 'release.json.sig'
const versionPattern = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/
const installerLimit = 2 ** 31 - 1

export class UpdateError extends Error {}
type Packet = {name:string, size:number, sha256:string}
type Candidate = {directory:string, version:string, packet:Packet, bytes:Buffer, signed:Buffer}

function requireUpdate(condition:unknown, reason:string): asserts condition {
  if (!condition) throw new UpdateError(reason)
}

function versionParts(value:unknown) {
  requireUpdate(typeof value === 'string' && versionPattern.test(value), '版本号无效。')
  const parts = value.split('.').map(Number)
  requireUpdate(parts.every(n=>n <= 65535), '版本号超出 Windows 支持范围。')
  return parts
}

export function newerVersion(next:string, current:string) {
  const old = versionParts(current)
  for (const [i, value] of versionParts(next).entries()) {
    if (value !== old[i]) return value > old[i]!
  }
  return false
}

async function isFile(path:string, limit:number) {
  const st = await lstat(path)
  requireUpdate(st.isFile() && st.size > 0 && st.size <= limit, '文件类型或大小不符合要求。')
  return st.size
}

// Bound reads even if a shared file grows after the first stat.
async function smallFile(path:string) {
  const size = await isFile(path, 65536)
  const file = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const {bytesRead} = await file.read(bytes,offset,bytes.length-offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    requireUpdate(offset === size, '文件在读取过程中发生变化，请重试。')
    return bytes.subarray(0,size)
  } finally { await file.close() }
}

async function readFromShare(path:string) {
  // A disconnected UNC mount may block the OS file operation. An expired
  // read has no side effects and can never replace the saved source.
  let timer:NodeJS.Timeout | undefined
  const stale = new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(new UpdateError('更新源连接超时，请检查网络或重新选择更新源。')),20000)
  })
  try { return await Promise.race([smallFile(path),stale]) }
  catch(error) {
    if (error instanceof UpdateError) throw error
    throw new UpdateError('无法读取 '+path+'。请检查共享目录的连接、访问权限和文件。')
  } finally { clearTimeout(timer) }
}

async function localDirectory(path:string) {
  try { await mkdir(path, {mode:0o700}) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  requireUpdate((await lstat(path)).isDirectory() && !relative(path,await realpath(path)), '更新目录不能是链接或重定向目录。')
  return path
}

async function store(path:string, data:Buffer|string) {
  const temp = join(dirname(path),'.new-'+randomUUID())
  try {
    await writeFile(temp,data,{flag:'wx',mode:0o600,flush:true})
    await rename(temp,path)
  } finally { await unlink(temp).catch(()=>{}) }
}

export async function savedSource(home:string):Promise<string | undefined> {
  const root = await localDirectory(join(home,'updates'))
  try {
    const source = JSON.parse((await smallFile(join(root,'source.json'))).toString()).path
    if (typeof source === 'string' && isAbsolute(source) && basename(source) === manifest) return source
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new UpdateError('无法读取更新源，请重新选择 release.json。')
  }
}

export async function checkRelease(home:string, source:string, current:string, keyPath:string):Promise<Candidate | null> {
  requireUpdate(isAbsolute(source) && basename(source) === manifest, '请选择更新目录中的 release.json。')
  const directory = dirname(source)
  const [bytes, signed, pem] = await Promise.all([
    readFromShare(source), readFromShare(join(directory,signature)), smallFile(keyPath)
  ])
  const key = createPublicKey(pem)
  const encoded = signed.toString()
  requireUpdate(key.asymmetricKeyType === 'ed25519' && /^[A-Za-z0-9+/]{86}==\n$/.test(encoded)
    && verify(null,bytes,key,Buffer.from(encoded,'base64')), '更新清单签名无效，请联系发布人员。')
  const release = JSON.parse(bytes.toString())
  const {version, package:packet} = release
  requireUpdate(release.schema_version === 1 && release.product === 'PANGEA Desktop' &&
    release.channel === 'stable' && release.platform === 'win32' && release.arch === 'x64' &&
    release.profile === 'installed', '请选择 PANGEA Desktop Windows x64 安装版的正式更新。')
  const newer = newerVersion(version,current)
  requireUpdate(packet?.name === 'PANGEA-Desktop-Setup-'+version+'-x64.exe' &&
    Number.isSafeInteger(packet.size) && packet.size > 0 && packet.size <= installerLimit &&
    typeof packet.sha256 === 'string' && /^[\da-f]{64}$/.test(packet.sha256), '更新清单中的安装程序信息无效。')
  // A failed or unsigned selection must not displace a trusted source.
  const root = await localDirectory(join(home,'updates'))
  await store(join(root,'source.json'),JSON.stringify({path:source}))
  return newer ? {directory,version,packet,bytes,signed} : null
}

async function transfer(source:string, packet:Packet, progress:(fraction:number)=>void, temp?:string) {
  requireUpdate(await isFile(source,installerLimit) === packet.size, '安装包大小不符，请检查更新源。')
  let count = 0
  const hash = createHash('sha256')
  const stream = createReadStream(source)
  async function* chunks() {
    for await (const buffer of stream) {
      count += buffer.length
      requireUpdate(count <= packet.size, '安装包读取异常。')
      hash.update(buffer)
      progress(count/packet.size)
      yield buffer
    }
  }
  if (temp) await pipeline(chunks(), createWriteStream(temp,{flags:'wx',mode:0o600,flush:true}))
  else for await (const _ of chunks()) { /* verify a cached installer without rewriting it */ }
  requireUpdate(count === packet.size && hash.digest('hex') === packet.sha256, '安装包校验失败，未执行更新。')
}

export async function stageRelease(home:string, release:Candidate, progress:(fraction:number)=>void) {
  const {version, packet, directory, bytes, signed} = release
  const root = await localDirectory(join(home,'updates'))
  const target = await localDirectory(join(root,version))
  const installer = join(target,packet.name)
  // Reuse an already verified local copy after a busy rejection or cancellation.
  try { await transfer(installer,packet,progress) }
  catch {
    const temp = join(target,'.download-'+randomUUID())
    try {
      const source = join(directory,packet.name)
      try { await transfer(source,packet,progress,temp) }
      catch(error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new UpdateError('找不到签名清单指定的安装包，请检查共享目录中的 '+packet.name+'。')
        }
        throw error
      }
      await rename(temp,installer)
    } finally { await unlink(temp).catch(()=>{}) }
  }
  await store(join(target,manifest),bytes)
  await store(join(target,signature),signed)
}
