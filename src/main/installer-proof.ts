// A standalone Setup carries a detached signed manifest after the NSIS image.
// Only the image described by that manifest is staged. No data from the
// appendix is executable or trusted before the normal signature/hash checks.
import { open } from 'node:fs/promises'
import { UpdateError } from './installed-update-network.ts'

const magic = Buffer.from('PANGEA-OFFLINE-1')
const signatureSize = 89 // Ed25519, base64 and one LF
const footerSize = signatureSize + 4 + magic.length

export async function readInstallerProof(path:string) {
  const file = await open(path, 'r')
  try {
    const {size} = await file.stat()
    const length = Math.min(size, 65536 + footerSize)
    const tail = Buffer.alloc(length)
    const {bytesRead} = await file.read(tail, 0, length, size-length)
    if (bytesRead !== length || length <= footerSize || !tail.subarray(-magic.length).equals(magic)) {
      throw new UpdateError('此安装包没有内嵌签名。请使用新版正式安装包，或将配套的 release.json 和 release.json.sig 放在安装包旁边再导入。')
    }
    const manifestSize = tail.readUInt32LE(length - magic.length - 4)
    const end = length - footerSize
    const payloadSize = size - footerSize - manifestSize
    if (!manifestSize || manifestSize > end || payloadSize <= 0) throw new UpdateError('安装包中的签名清单长度无效。')
    return {
      payloadSize,
      bytes:tail.subarray(end-manifestSize,end),
      signed:tail.subarray(end,end+signatureSize)
    }
  } finally { await file.close() }
}
