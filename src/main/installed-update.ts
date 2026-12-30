// All sources share the same signed release checks. The launcher executes
// only a re-verified local copy, never the selected file or a remote path.
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { readInstallerProof } from './installer-proof.ts'
import { downloadInstaller, onlineSource, readMetadata, UpdateError, type UpdateFetch } from './installed-update-network.ts'

export { DEFAULT_UPDATE_SOURCE, UpdateError, type UpdateFetch } from './installed-update-network.ts'

const manifest = 'release.json'
const signature = 'release.json.sig'
const versionPattern = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/
const installerLimit = 2 ** 31 - 1

type Packet = {name:string, size:number, sha256:string}
export type Candidate = {
  version:string, packet:Packet, bytes:Buffer, signed:Buffer,
  file:string, payloadSize?:number, imported?:boolean
}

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
    if (typeof source === 'string') {
      if (isAbsolute(source) && basename(source) === manifest) return source
      onlineSource(source)
      return source
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new UpdateError('无法读取更新源，请重新选择。')
  }
}

function parseDocument(bytes:Buffer) {
  try {
    const data = JSON.parse(bytes.toString())
    if (data && typeof data === 'object') return data
  } catch { /* report a single actionable format error */ }
  throw new UpdateError('更新源未返回有效的 JSON 清单，请核对地址和访问权限。')
}

async function verifiedRelease(bytes:Buffer, signed:Buffer, keyPath:string, current:string) {
  const pem = await smallFile(keyPath)
  const key = createPublicKey(pem)
  // Accept the text file with no final newline, LF or CRLF. The manifest
  // passed to verify must remain byte-for-byte identical to the release.
  const encoded = signed.toString().replace(/\r?\n$/, '')
  requireUpdate(key.asymmetricKeyType === 'ed25519' && /^[A-Za-z0-9+/]{86}==$/.test(encoded)
    && verify(null,bytes,key,Buffer.from(encoded,'base64')), '更新清单签名无效，请联系发布人员。')
  const release = parseDocument(bytes)
  const {version, package:packet} = release
  requireUpdate(release.schema_version === 1 && release.product === 'PANGEA Desktop' &&
    release.channel === 'stable' && release.platform === 'win32' && release.arch === 'x64' &&
    release.profile === 'installed', '请选择 PANGEA Desktop Windows x64 安装版的正式更新。')
  const newer = newerVersion(version,current)
  requireUpdate(packet?.name === 'PANGEA-Desktop-Setup-'+version+'-x64.exe' &&
    Number.isSafeInteger(packet.size) && packet.size > 0 && packet.size <= installerLimit &&
    typeof packet.sha256 === 'string' && /^[\da-f]{64}$/.test(packet.sha256), '更新清单中的安装程序信息无效。')
  return {version:version as string,packet:packet as Packet,bytes,signed,newer}
}

function transport(fetcher?:UpdateFetch) {
  requireUpdate(fetcher,'内网更新服务不可用，请重试。')
  return fetcher
}

export async function checkRelease(home:string, source:string, current:string, keyPath:string,
  fetcher?:UpdateFetch, remember=true):Promise<Candidate | null> {
  let candidate:Candidate & {newer:boolean}
  if (isAbsolute(source)) {
    requireUpdate(basename(source) === manifest, '请选择更新目录中的 release.json。')
    const directory = dirname(source)
    const [bytes,signed]=await Promise.all([readFromShare(source),readFromShare(join(directory,signature))])
    const result = await verifiedRelease(bytes,signed,keyPath,current)
    candidate = {...result,file:join(directory,result.packet.name)}
  } else {
    const {index,file} = onlineSource(source)
    const get = transport(fetcher)
    const {version} = parseDocument(await readMetadata(get,index))
    versionParts(version)
    const [bytes,signed] = await Promise.all([
      readMetadata(get,file(version,manifest)),readMetadata(get,file(version,signature))
    ])
    const result = await verifiedRelease(bytes,signed,keyPath,current)
    requireUpdate(result.version === version,'内网索引与签名清单的版本不一致。')
    candidate = {...result,file:file(version,result.packet.name).href}
  }
  // Save the stable entry point, not a version-specific location.
  if (remember) {
    const root = await localDirectory(join(home,'updates'))
    await store(join(root,'source.json'),JSON.stringify({path:source}))
  }
  return candidate.newer ? candidate : null
}

async function sidecarPresent(path:string) {
  try { await lstat(path); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw new UpdateError('无法检查同目录中的 '+basename(path)+'，请核对文件访问权限。')
  }
}

async function readSidecar(path:string) {
  try { return await readFromShare(path) }
  catch (error) {
    const reason = error instanceof UpdateError ? error.message : '请检查文件权限。'
    throw new UpdateError('读取 '+basename(path)+' 失败。'+reason)
  }
}

// A one-off import never replaces the user's online or mounted source.
// If either sidecar is present require both; do not bypass a bad signature.
export async function checkInstaller(path:string, current:string, keyPath:string,
  onVerifiedManifest?:(detail:string)=>void):Promise<Candidate | null> {
  requireUpdate(isAbsolute(path) && /\.exe$/i.test(path), '请选择 PANGEA Desktop 安装程序。')
  const selected = basename(path).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'�')
  const source = join(dirname(path),manifest)
  const sig = join(dirname(path),signature)
  let origin = '未能确定', version:string|undefined
  // Only show versions from a verified manifest. A filename may be arbitrary.
  const detail = () => '所选安装包　'+selected+'\n校验来源　'+origin+'\n清单版本　'+(version ?? '未确认')
  try {
    const [hasManifest,hasSignature] = await Promise.all([sidecarPresent(source),sidecarPresent(sig)])
    const external = hasManifest || hasSignature
    origin = external ? '同目录的 release.json 和 release.json.sig' : '安装包内嵌清单与签名'
    const actual = await isFile(path,installerLimit)
    let bytes:Buffer, signed:Buffer, payloadSize:number|undefined
    if (external) {
      requireUpdate(hasManifest && hasSignature,
        '同目录中已有 '+(hasManifest ? manifest : signature)+'，缺少 '+(hasManifest ? signature : manifest)+'。请核对配套文件，未改用内嵌签名。')
      ;[bytes,signed] = await Promise.all([readSidecar(source),readSidecar(sig)])
    } else {
      const proof = await readInstallerProof(path)
      bytes=proof.bytes
      signed=proof.signed
      payloadSize=proof.payloadSize
    }
    const result = await verifiedRelease(bytes,signed,keyPath,current)
    version = result.version
    requireUpdate(!external || basename(path) === result.packet.name,
      '所选安装程序的文件名与签名清单不符。清单要求 '+result.packet.name+'，请核对是否混放了不同版本。')
    requireUpdate((payloadSize ?? actual) === result.packet.size,
      '所选安装程序的大小与签名清单不符。清单要求 '+result.packet.size+' 字节，实际为 '+(payloadSize ?? actual)+' 字节。')
    onVerifiedManifest?.(detail())
    return result.newer ? {...result,file:path,payloadSize,imported:true} : null
  } catch (error) {
    const reason = error instanceof UpdateError ? error.message : '无法读取安装包或校验公钥，请检查文件和访问权限。'
    throw new UpdateError(reason+'\n\n'+detail())
  }
}

async function transfer(source:string, packet:Packet, progress:(fraction:number)=>void, temp?:string, payloadSize?:number) {
  // A remote file stat on a mounted share may itself take a while.
  if (temp) progress(0)
  const total = await isFile(source,installerLimit)
  requireUpdate(payloadSize === undefined ? total === packet.size : payloadSize === packet.size && total > payloadSize,
    '安装包大小不符，请检查更新源。')
  // Only report cache verification when a plausible cached installer exists.
  if (!temp) progress(0)
  let count = 0
  const hash = createHash('sha256')
  const stream = createReadStream(source,{end:packet.size-1})
  async function* chunks() {
    for await (const buffer of stream) {
      count += buffer.length
      requireUpdate(count <= packet.size, '安装包读取异常。')
      hash.update(buffer)
      if (count < packet.size) progress(count/packet.size)
      yield buffer
    }
  }
  if (temp) await pipeline(chunks(), createWriteStream(temp,{flags:'wx',mode:0o600,flush:true}))
  else for await (const _ of chunks()) { /* verify a cached installer without rewriting it */ }
  requireUpdate(count === packet.size, '安装包读取长度与签名清单不符，未执行更新。')
  requireUpdate(hash.digest('hex') === packet.sha256, '安装包 SHA-256 校验失败，未执行更新。')
  progress(1)
}

export type StagePhase = 'download' | 'verify' | 'copy' | 'import'

// Each phase has its own byte count. Copy/import hash the input in the same
// pass. An HTTPS download needs a separate pass covering any resumed prefix.
export async function stageRelease(home:string, release:Candidate,
  progress:(fraction:number, phase:StagePhase)=>void, fetcher?:UpdateFetch) {
  const report = (phase:StagePhase) => (fraction:number) => progress(fraction,phase)
  const {version, packet, file, bytes, signed} = release
  const root = await localDirectory(join(home,'updates'))
  const target = await localDirectory(join(root,version))
  const installer = join(target,packet.name)
  // A retry can reuse a valid cache. For an explicit import verify the
  // actual selected file every time, even when a prior copy is available.
  if (!release.imported) {
    try {
      await transfer(installer,packet,report('verify'))
      await store(join(target,manifest),bytes)
      await store(join(target,signature),signed)
      return
    } catch (error) {
      if (!(error instanceof UpdateError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  if (!isAbsolute(file)) {
    const temp=join(target,'.download-'+packet.sha256)
    await downloadInstaller(transport(fetcher),new URL(file),temp,packet.size,report('download'))
    // Hash the whole file, including all bytes from previous attempts.
    try { await transfer(temp,packet,report('verify')) }
    catch (error) {
      // Keep the completed transport on interruption. A retry rechecks all
      // bytes; a proven mismatch must be removed before a fresh download.
      if (error instanceof UpdateError) await unlink(temp).catch(()=>{})
      throw error
    }
    await rename(temp,installer)
  } else {
    const temp = join(target,'.download-'+randomUUID())
    try {
      try { await transfer(file,packet,report(release.imported ? 'import' : 'copy'),temp,release.payloadSize) }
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
