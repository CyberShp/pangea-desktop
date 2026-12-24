import { ZipArchive } from 'archiver'
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, opendir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { verifyAgentAssets } from './product-agent-assets.mjs'

const appDirectory = path.resolve(required('--app-dir'))
const privateKeyPath = path.resolve(required('--private-key'))
const outputPath = path.resolve(required('--output'))
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const packageVersion = valueAfter('--version') ?? packageJson.version
const packageChannel = valueAfter('--channel') ?? 'stable'
const metadataDirectory = path.join(appDirectory, 'resources', 'update')
const manifestPath = path.join(metadataDirectory, 'pangea-package-manifest.json')
const signaturePath = `${manifestPath}.sig`
const publicKeyPath = path.join(metadataDirectory, 'pangea-update-public-key.pem')
const componentManifestPath = path.join(appDirectory, 'resources', 'pangea-manifest.json')

if (!['stable', 'test'].includes(packageChannel)) throw new Error(`Unsupported package channel: ${packageChannel}`)
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const testVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-test\.(0|[1-9]\d*)\.[0-9a-f]{7}$/
if (packageChannel === 'stable' ? !stableVersion.test(packageVersion) : !testVersion.test(packageVersion)) {
  throw new Error(`Package version ${packageVersion} is invalid for channel ${packageChannel}`)
}

const expectedName = `pangea-desktop-${packageVersion}-windows-x64-portable.zip`
if (path.basename(outputPath) !== expectedName) throw new Error(`Portable package must be named ${expectedName}`)
const outputRelativeToApp = path.relative(appDirectory, outputPath)
if (
  outputRelativeToApp === '' ||
  (
    outputRelativeToApp !== '..' &&
    !outputRelativeToApp.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(outputRelativeToApp)
  )
) {
  throw new Error('Portable package output must be outside the application directory')
}
verifyAgentAssets(path.join(appDirectory, 'resources', 'pangea-runtime'))
await rm(manifestPath, { force: true })
await rm(signaturePath, { force: true })

const privatePem = await readFile(privateKeyPath, 'utf8')
const privateKey = createPrivateKey({
  key: privatePem,
  format: 'pem',
  passphrase: process.env.PANGEA_UPDATE_KEY_PASSPHRASE
})
if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('The package signing key must use Ed25519')
const embeddedPublicKey = createPublicKey(await readFile(publicKeyPath, 'utf8'))
const signingPublicKey = createPublicKey(privateKey)
if (!embeddedPublicKey.equals(signingPublicKey)) {
  throw new Error('The embedded package public key does not match the signing key')
}

const componentManifest = JSON.parse((await readFile(componentManifestPath, 'utf8')).replace(/^\uFEFF/, ''))
if (componentManifest.product?.version !== packageVersion) {
  throw new Error('Component manifest and Desktop package versions differ')
}

const files = []
for (const filePath of await listFiles(appDirectory)) {
  const relativePath = path.relative(appDirectory, filePath).split(path.sep).join('/')
  const fileStat = await stat(filePath)
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) digest.update(chunk)
  files.push({ path: relativePath, size: fileStat.size, sha256: digest.digest('hex') })
}
files.sort((left, right) => left.path.localeCompare(right.path, 'en'))
const manifest = {
  schema_version: 1,
  product: 'PANGEA Desktop',
  channel: packageChannel,
  version: packageVersion,
  published_at: new Date().toISOString(),
  files,
  components: componentManifest.components
}
const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
const signature = sign(null, manifestBytes, privateKey).toString('base64')
await writeFile(manifestPath, manifestBytes)
await writeFile(signaturePath, `${signature}\n`, 'utf8')

await mkdir(path.dirname(outputPath), { recursive: true })
await rm(outputPath, { force: true })
await createZip(appDirectory, outputPath, [
  ...files.map((file) => file.path),
  'resources/update/pangea-package-manifest.json',
  'resources/update/pangea-package-manifest.json.sig'
])
// Publish a small signed discovery document beside the immutable full package.
const policy = JSON.parse(await readFile(new URL('../build/portable-update-policy.json', import.meta.url), 'utf8'))
const packageDigest = createHash('sha256')
for await (const chunk of createReadStream(outputPath)) packageDigest.update(chunk)
const onlineManifest = Buffer.from(`${JSON.stringify({
  schema_version: 1, product: 'PANGEA Desktop', version: packageVersion,
  channel: packageChannel, platform: 'win32', arch: 'x64',
  minimum_source_version: policy.minimum_source_version,
  components: componentManifest.components,
  package: { name: expectedName, size: (await stat(outputPath)).size, sha256: packageDigest.digest('hex') }
}, null, 2)}\n`)
const onlinePath = path.join(path.dirname(outputPath), 'pangea-desktop-update.json')
await writeFile(onlinePath, onlineManifest)
await writeFile(`${onlinePath}.sig`, `${sign(null, onlineManifest, privateKey).toString('base64')}\n`)
console.log(`Signed portable package created at ${outputPath}`)

async function listFiles(root) {
  const files = []
  async function visit(directory) {
    const entries = []
    const handle = await opendir(directory)
    for await (const entry of handle) entries.push(entry)
    entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
    for (const entry of entries) {
      // Python rewrites these caches on startup. Ship source, not mutable cache files.
      if (entry.isDirectory() && entry.name === '__pycache__') continue
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) await visit(entryPath)
      else if (entry.isFile()) files.push(entryPath)
      else throw new Error(`Portable package contains an unsupported filesystem entry: ${entryPath}`)
    }
  }
  await visit(root)
  return files
}

async function createZip(sourceDirectory, destination, relativePaths) {
  await new Promise((resolve, reject) => {
    const output = createWriteStream(destination, { flags: 'wx' })
    const archive = new ZipArchive({ zlib: { level: 9 } })
    output.once('close', resolve)
    output.once('error', reject)
    archive.once('error', reject)
    archive.pipe(output)
    for (const relative of relativePaths) {
      archive.file(path.join(sourceDirectory, ...relative.split('/')), { name: relative })
    }
    void archive.finalize()
  })
}

function valueAfter(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function required(name) {
  const value = valueAfter(name)
  if (!value) throw new Error(`${name} is required`)
  return value
}
