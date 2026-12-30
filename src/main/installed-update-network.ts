// Transport for signed Windows Setup releases. The small index can suggest
// a version, never a URL, installer name, digest or key.
import { lstat, open, realpath } from 'node:fs/promises'
import { relative } from 'node:path'

export const DEFAULT_UPDATE_SOURCE = 'https://pangea.rnd.huawei.com/api/tools/27/files/download?path=stable/installed-latest.json'
export type UpdateFetch = (url:string, init:RequestInit)=>Promise<Response>
export class UpdateError extends Error {}

function httpsURL(input:string, base?:URL) {
  let url:URL
  try { url = new URL(input,base) }
  catch { throw new UpdateError('内网更新地址无效，请填写完整的 HTTPS 地址。') }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      /[\\\x00-\x1f\x7f]/.test(input) || (base && url.origin !== base.origin)) {
    throw new UpdateError('只允许使用同源 HTTPS 地址，不能包含用户名、密码或片段。')
  }
  return url
}

// A mounted store uses ?path=stable/installed-latest.json. An ordinary
// HTTPS file server can expose /stable/installed-latest.json directly.
export function onlineSource(source:string) {
  if (!/^https:\/\/[^/]/i.test(source)) throw new UpdateError('请填写完整的 HTTPS 更新地址。')
  const index = httpsURL(source)
  const paths = index.searchParams.getAll('path')
  const path = paths[0] ?? index.pathname
  if (paths.length > 1 || /[\\\x00-\x1f]/.test(path) || !/[^/]\.json$/.test(path) ||
      path.split('/').some(part=>part === '.' || part === '..')) {
    throw new UpdateError('请指定安装版的 HTTPS 更新索引，例如 stable/installed-latest.json。')
  }
  const root = path.slice(0,path.lastIndexOf('/')+1)
  function file(version:string, name:string) {
    const url = new URL(index)
    const asset = root+version+'/'+name
    if (paths.length) url.searchParams.set('path',asset)
    else url.pathname = asset
    return url
  }
  return {index,file}
}

type Consume = (response:Response, read:(write:(chunk:Uint8Array)=>Promise<void>)=>Promise<void>)=>Promise<void>

// Chromium can reject an unexpected content coding before exposing any headers.
function transferError(error:unknown, fallback:string) {
  if (error instanceof Error && error.message.includes('ERR_CONTENT_DECODING_FAILED')) {
    return new UpdateError('内网更新响应解码失败 (ERR_CONTENT_DECODING_FAILED)。请检查下载服务的编码设置，关闭安装包压缩后重试。')
  }
  return new UpdateError(fallback)
}

// Bound *idle* time, not total transfer time. A slowly progressing installer
// download on the intranet should not hit a fixed request deadline.
async function request(fetcher:UpdateFetch, url:URL, extraHeaders:Record<string,string>, consume:Consume) {
  const controller = new AbortController()
  let timer:NodeJS.Timeout
  const touch = () => {
    clearTimeout(timer)
    timer=setTimeout(()=>controller.abort(),60000)
  }
  const headers = {'Cache-Control':'no-cache', ...extraHeaders}
  touch()
  try {
    for (let redirects=0; redirects<=5; redirects++) {
      let response:Response
      try {
        response = await fetcher(url.href,{
          redirect:'manual', credentials:'omit', signal:controller.signal, headers
        })
      } catch (error) {
        throw transferError(error,'无法连接内网更新源，请检查网络、系统代理和证书。')
      }
      try {
        if (response.url) httpsURL(response.url,url)
        if ([301,302,303,307,308].includes(response.status)) {
          const location = response.headers.get('location')
          if (!location) throw new UpdateError('更新源重定向缺少目标地址。')
          url = httpsURL(location,url)
          continue
        }
        const read = async (write:(chunk:Uint8Array)=>Promise<void>)=>{
          if (!response.body) throw new UpdateError('内网更新响应为空。')
          const reader = response.body.getReader()
          try {
            for (;;) {
              touch()
              const {value,done} = await reader.read().catch(error=>{
                throw transferError(error,'连接中断，请重试。已下载的安装包片段会保留。')
              })
              if (done) return
              await write(value)
            }
          } finally { reader.releaseLock() }
        }
        return await consume(response,read)
      } finally { await response.body?.cancel().catch(()=>{}) }
    }
    throw new UpdateError('内网更新源重定向次数过多。')
  } catch(error) {
    if (controller.signal.aborted) throw new UpdateError('内网更新源连接超时，请稍后重试。')
    throw error
  } finally { clearTimeout(timer!) }
}

function statusError(response:Response) {
  return new UpdateError('内网更新请求失败 (HTTP '+response.status+')，请检查共享文件是否已发布及访问权限。')
}

export async function readMetadata(fetcher:UpdateFetch, url:URL) {
  const chunks:Uint8Array[] = []
  let size = 0
  await request(fetcher,url,{},async(response,read)=>{
    if (response.status !== 200) throw statusError(response)
    if (Number(response.headers.get('content-length')) > 65536) throw new UpdateError('内网更新清单过大。')
    await read(async chunk=>{
      size += chunk.byteLength
      if (size > 65536) throw new UpdateError('内网更新清单过大。')
      chunks.push(chunk)
    })
  })
  if (!size) throw new UpdateError('内网更新清单为空。')
  return Buffer.concat(chunks)
}

// The partial filename is keyed by the signed digest. Never append to a
// symlink or hardlink, and never publish this file until a full SHA-256 pass.
async function partialFile(path:string) {
  try { return await open(path,'wx',0o600) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const st = await lstat(path)
  if (!st.isFile() || st.nlink !== 1 || relative(path,await realpath(path))) {
    throw new UpdateError('安装包缓存不能是链接或重定向文件。')
  }
  const file = await open(path,'r+')
  try {
    const opened = await file.stat()
    if (opened.dev !== st.dev || opened.ino !== st.ino || opened.nlink !== 1) {
      throw new UpdateError('安装包缓存已被替换。')
    }
    return file
  } catch (error) { await file.close(); throw error }
}

function checkInstallerHeaders(response:Response, expected:number) {
  const length=response.headers.get('content-length')
  const encoding=response.headers.get('content-encoding')
  const compressed=encoding && encoding.toLowerCase() !== 'identity'
  if (!compressed && (length === null || Number(length) === expected)) return

  const detail='HTTP '+response.status+'，预期 '+expected+' 字节，Content-Length '+(length?.slice(0,32) ?? '未提供')+
    '，Content-Encoding '+(encoding?.slice(0,64) || '未提供')+'。'
  if (compressed) throw new UpdateError('内网安装包编码不支持。'+detail+'请关闭下载服务对安装包的压缩。')
  throw new UpdateError('内网安装包响应长度不符。'+detail+'请核对更新源中的安装包和签名清单。')
}

export async function downloadInstaller(fetcher:UpdateFetch, url:URL, path:string, size:number, progress:(fraction:number)=>void) {
  const file = await partialFile(path)
  try {
    let offset = (await file.stat()).size
    async function restart() {
      await file.truncate(0)
      offset=0
      progress(0)
    }
    if (offset > size) await restart()
    else progress(offset/size)
    while (offset < size) {
      // Both signed sizes and resume offsets refer to the uncompressed EXE.
      const headers:Record<string,string> = {'Accept-Encoding':'identity'}
      if (offset) headers.Range = 'bytes='+offset+'-'
      await request(fetcher,url,headers,async(response,read)=>{
        // If a proxy strips Range, a 200 response is a full replacement.
        if (response.status === 416 && offset) return restart()
        let end=size
        if (response.status === 206 && offset) {
          const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
          if (!match || Number(match[1]) !== offset || Number(match[3]) !== size ||
              Number(match[2]) < offset || Number(match[2]) >= size) {
            throw new UpdateError('内网更新源返回的续传范围有误。')
          }
          end=Number(match[2])+1
          checkInstallerHeaders(response,end-offset)
        } else if (response.status === 200) {
          // Keep a usable prefix if the replacement is compressed or the wrong size.
          checkInstallerHeaders(response,size)
          if (offset) await restart()
        } else throw statusError(response)
        await read(async chunk=>{
          if (offset+chunk.byteLength > end) throw new UpdateError('内网安装包超过预期大小。')
          let used=0
          while (used < chunk.byteLength) {
            const {bytesWritten}=await file.write(chunk,used,chunk.byteLength-used,offset)
            if (!bytesWritten) throw new UpdateError('无法写入安装包缓存。')
            used+=bytesWritten
            offset+=bytesWritten
          }
          progress(offset/size)
        })
        if (offset !== end) throw new UpdateError('安装包下载未完成，请重试以继续下载。')
      })
    }
    await file.sync()
  } finally { await file.close() }
}
