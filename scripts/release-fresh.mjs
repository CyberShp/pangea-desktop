// Sign the exact installer that passed Windows acceptance. Never repack it or
// use a key supplied by the candidate as the trust anchor.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const manifest = 'release.json'
const signature = manifest + '.sig'
const sha1 = /^[0-9a-f]{40}$/
const sha256 = /^[0-9a-f]{64}$/
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

class ReleaseError extends Error {}
function check(ok, message) {
  if (!ok) throw new ReleaseError(message)
}

async function regularFile(file, limit = Number.MAX_SAFE_INTEGER) {
  const info = await lstat(file)
  check(info.isFile() && info.size > 0 && info.size <= limit, 'Missing, empty or invalid release file.')
}

async function smallFile(file) {
  await regularFile(file, 65536)
  return readFile(file)
}

async function trustedKey() {
  try {
    const pem = await smallFile(join(root, 'build/pangea-update-public-key.pem'))
    check(pem.toString().startsWith('-----BEGIN PUBLIC KEY-----'), 'Expected a public key.')
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType === 'ed25519') return key
  } catch { /* Do not log file or parser diagnostics. */ }
  throw new ReleaseError('Missing or invalid trusted Ed25519 public key.')
}

function signManifest(bytes, trusted) {
  const encoded = process.env.PANGEA_UPDATE_PRIVATE_KEY_B64?.replace(/[\r\n]/g, '')
  const passphrase = Buffer.from(process.env.PANGEA_UPDATE_KEY_PASSPHRASE ?? '')
  delete process.env.PANGEA_UPDATE_PRIVATE_KEY_B64
  delete process.env.PANGEA_UPDATE_KEY_PASSPHRASE
  const pem = Buffer.from(encoded ?? '', 'base64')
  try {
    check(encoded && passphrase.length, 'Both PANGEA signing secrets are required.')
    check(pem.toString('base64') === encoded && pem.indexOf('-----BEGIN ENCRYPTED PRIVATE KEY-----') === 0,
      'Expected a base64-encoded encrypted PKCS#8 signing key.')
    const key = createPrivateKey({ key: pem, format: 'pem', passphrase })
    check(key.asymmetricKeyType === 'ed25519' && createPublicKey(key).equals(trusted),
      'Signing key does not match the trusted Ed25519 public key.')
    const signed = sign(null, bytes, key)
    check(verify(null, bytes, trusted, signed), 'Signing self-check failed.')
    return signed.toString('base64') + '\n'
  } catch (error) {
    if (error instanceof ReleaseError) throw error
    throw new ReleaseError('Cannot unlock or use the signing key.')
  } finally {
    pem.fill(0)
    passphrase.fill(0)
  }
}

async function metadata(version, desktopSHA) {
  const components = JSON.parse(await smallFile(join(root, 'rc4/components.json')))
  check(components.schemaVersion === 1 && components.profile === 'fresh' &&
    /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(components.dsh) &&
    semver.test(components.node) && semver.test(components.electron) &&
    ['desktop', 'dshPangea', 'pangeaAgent', 'pangeaVerify'].every(id =>
      sha1.test(components[id]) && sha256.test(components.inputSha256?.[id])),
  'Invalid fresh installation component lock.')
  // components.desktop records the upstream baseline, desktop_sha the build commit.
  return {
    schema_version: 1, product: 'PANGEA Desktop', version, channel: 'stable',
    platform: 'win32', arch: 'x64', profile: 'installed', dsh: components.dsh,
    desktop_sha: desktopSHA, components,
  }
}

async function describe(directory, name) {
  const file = join(directory, name)
  await regularFile(file, 2 ** 31 - 1)
  const digest = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(file)) {
    digest.update(chunk)
    size += chunk.length
  }
  return { name, size, sha256: digest.digest('hex') }
}

const checksum = (digest, name) => Buffer.from(`${digest}  ${name}\n`)
const document = (meta, installer) => Buffer.from(JSON.stringify({ ...meta, package: installer }, null, 2) + '\n')

async function prepare(source, out, name, meta, trusted) {
  check((await lstat(source)).isDirectory(), 'Expected a package directory.')
  await regularFile(join(source, name))
  const receipt = await smallFile(join(source, 'SHA256SUMS'))
  // Reserve an entirely new destination. Never clean or overwrite a previous release.
  await mkdir(out)
  try {
    await copyFile(join(source, name), join(out, name), constants.COPYFILE_EXCL)
    const installer = await describe(out, name)
    check(receipt.equals(checksum(installer.sha256, name)), 'Candidate installer checksum mismatch.')
    const bytes = document(meta, installer)
    const signed = signManifest(bytes, trusted)
    await writeFile(join(out, name + '.sha256'), checksum(installer.sha256, name), { flag: 'wx' })
    await writeFile(join(out, manifest), bytes, { flag: 'wx' })
    await writeFile(join(out, signature), signed, { flag: 'wx' })
    return installer
  } catch (error) {
    await rm(out, { recursive: true, force: true })
    throw error
  }
}

async function verifyRelease(out, name, meta, trusted) {
  check((await lstat(out)).isDirectory(), 'Expected a release directory.')
  const files = await readdir(out)
  check(files.length === 4 && [name, name + '.sha256', manifest, signature].every(file => files.includes(file)),
    'Expected exactly four release assets.')
  const bytes = await smallFile(join(out, manifest))
  const encoded = (await smallFile(join(out, signature))).toString('utf8')
  check(/^[A-Za-z0-9+/]{86}==\n$/.test(encoded) && verify(null, bytes, trusted, Buffer.from(encoded, 'base64')),
    'Release manifest signature verification failed.')
  const installer = await describe(out, name)
  check(document(meta, installer).equals(bytes), 'Signed metadata or installer does not match this release.')
  check((await smallFile(join(out, name + '.sha256'))).equals(checksum(installer.sha256, name)),
    'Release checksum sidecar mismatch.')
  return installer
}

async function main(args) {
  const [action, version, desktopSHA, directory, destination] = args
  check((action === 'prepare' && args.length === 5) || (action === 'verify' && args.length === 4),
    'Usage: release-fresh.mjs prepare <version> <desktopSHA> <packageDir> <freshOutputDir> or verify <version> <desktopSHA> <freshOutputDir>')
  check(semver.test(version) && sha1.test(desktopSHA), 'Expected a stable x.y.z version and a full lowercase Desktop commit SHA.')
  const parts = version.split('.').map(Number)
  check(parts[0] >= 5 && parts.every(value => value <= 65535), 'Invalid Windows installer version.')
  const product = JSON.parse(await smallFile(join(root, 'package.json')))
  check(product.version === version, 'Release version must match package.json exactly.')
  const name = `PANGEA-Desktop-Setup-${product.version}-x64.exe`
  const meta = await metadata(version, desktopSHA)
  const trusted = await trustedKey()
  const installer = action === 'prepare'
    ? await prepare(resolve(directory), resolve(destination), name, meta, trusted)
    : await verifyRelease(resolve(directory), name, meta, trusted)
  console.log(JSON.stringify({ action, ...installer }))
}

main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof ReleaseError ? error.message :
    error.code === 'EEXIST' ? 'Release output already exists.' : 'Cannot read or write release inputs or assets.')
  process.exitCode = 1
})
