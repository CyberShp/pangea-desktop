import { ZipArchive } from 'archiver'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertSupportedPortableUpgradeSource, MINIMUM_PORTABLE_UPGRADE_SOURCE } from '../src/main/update/portable-update'
import { stagePortablePackage } from '../src/main/update/portable-package-validator'
import { stagePortablePatch } from '../src/main/update/portable-patch-validator'

const roots: string[] = []
const keys = generateKeyPairSync('ed25519')
const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('portable upgrade source policy', () => {
  it('keeps the standalone signed helper aligned with the shared source boundary and UTF-8 BOM', async () => {
    const helperBytes = await readFile(path.join(process.cwd(), 'build/apply-portable-update.ps1'))
    expect([...helperBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const helper = helperBytes.toString('utf8')
    expect(helper.match(/\$MinimumSourceVersion\s*=\s*'([^']+)'/)?.[1]).toBe(MINIMUM_PORTABLE_UPGRADE_SOURCE)
  })

  it('checks the shared policy and UTF-8 BOM against the standalone helper before local build staging', async () => {
    const build = await readFile(path.join(process.cwd(), 'scripts/build-pangea-desktop.ps1'), 'utf8')
    expect(build).toContain("'build/portable-update-policy.json'")
    expect(build).toContain("throw 'Portable updater script must keep UTF-8 BOM for Windows PowerShell 5.1.'")
    expect(build).toContain('$HelperMinimum.Groups[1].Value -ne $MinimumUpgradeSource')
    expect(build).toContain("throw 'Portable updater minimum source version does not match the shared upgrade policy.'")
    expect(build.indexOf('$HelperMinimum =')).toBeLessThan(build.indexOf('function Get-ExactSource'))
  })

  it('accepts the 3.0.30 boundary and newer versions in both channels', () => {
    expect(MINIMUM_PORTABLE_UPGRADE_SOURCE).toBe('3.0.30')
    for (const version of ['3.0.30', '3.0.30-test.0.abcdef0', '3.0.31', '3.0.31-test.9.abcdef0', '3.1.0', '4.0.0']) {
      expect(() => assertSupportedPortableUpgradeSource(version)).not.toThrow()
    }
    for (const version of ['1.99.99', '2.0.0', '2.0.20', '2.1.0', '2.1.5', '2.1.6', '2.1.8', '2.1.9', '2.1.15', '2.1.15-test.1.abcdef0', '2.1.22', '2.1.22-test.9999.abcdef0', '2.1.23', '2.1.26-test.999.abcdef0', '2.99.99', '2.99.99-test.999.abcdef0', '3.0.0', '3.0.0-test.1.abcdef0', '3.0.1', '3.0.2', '3.0.2-test.999.abcdef0', '3.0.3', '3.0.3-test.999.abcdef0', '3.0.4', '3.0.4-test.999.abcdef0', '3.0.5', '3.0.5-test.999.abcdef0', '3.0.6', '3.0.6-test.999.abcdef0', '3.0.7', '3.0.7-test.999.abcdef0', '3.0.8', '3.0.8-test.999.abcdef0', '3.0.9', '3.0.9-test.999.abcdef0', '3.0.10', '3.0.10-test.999.abcdef0', '3.0.15', '3.0.15-test.999.abcdef0', '3.0.16', '3.0.16-test.999.abcdef0', '3.0.17', '3.0.17-test.999.abcdef0', '3.0.18', '3.0.18-test.999.abcdef0', '3.0.19', '3.0.19-test.999.abcdef0', '3.0.20', '3.0.20-test.999.abcdef0', '3.0.21', '3.0.21-test.999.abcdef0', '3.0.22', '3.0.22-test.999.abcdef0', '3.0.23', '3.0.23-test.999.abcdef0', '3.0.24', '3.0.24-test.999.abcdef0', '3.0.25', '3.0.25-test.999.abcdef0', '3.0.26', '3.0.26-test.999.abcdef0', '3.0.27', '3.0.27-test.999.abcdef0', '3.0.28', '3.0.28-test.999.abcdef0', '3.0.29', '3.0.29-test.999.abcdef0']) {
      expect(() => assertSupportedPortableUpgradeSource(version)).toThrow(/最低支持版本为 3\.0\.30/)
    }
  })

  for (const [kind, stage] of [['full', stagePortablePackage], ['patch', stagePortablePatch]] as const) {
    for (const version of ['2.0.20', '2.1.5', '2.1.6', '2.1.8', '2.1.9', '2.1.15', '2.1.15-test.1.abcdef0', '2.1.22', '2.1.22-test.9999.abcdef0', '2.1.23', '2.1.26-test.999.abcdef0', '2.99.99', '2.99.99-test.999.abcdef0', '3.0.0', '3.0.0-test.1.abcdef0', '3.0.1', '3.0.2', '3.0.2-test.999.abcdef0', '3.0.3', '3.0.3-test.999.abcdef0', '3.0.4', '3.0.4-test.999.abcdef0', '3.0.5', '3.0.5-test.999.abcdef0', '3.0.6', '3.0.6-test.999.abcdef0', '3.0.7', '3.0.7-test.999.abcdef0', '3.0.8', '3.0.8-test.999.abcdef0', '3.0.9', '3.0.9-test.999.abcdef0', '3.0.10', '3.0.10-test.999.abcdef0', '3.0.15', '3.0.15-test.999.abcdef0', '3.0.16', '3.0.16-test.999.abcdef0', '3.0.17', '3.0.17-test.999.abcdef0', '3.0.18', '3.0.18-test.999.abcdef0', '3.0.19', '3.0.19-test.999.abcdef0', '3.0.20', '3.0.20-test.999.abcdef0', '3.0.21', '3.0.21-test.999.abcdef0', '3.0.22', '3.0.22-test.999.abcdef0', '3.0.23', '3.0.23-test.999.abcdef0', '3.0.24', '3.0.24-test.999.abcdef0', '3.0.25', '3.0.25-test.999.abcdef0', '3.0.26', '3.0.26-test.999.abcdef0', '3.0.27', '3.0.27-test.999.abcdef0', '3.0.28', '3.0.28-test.999.abcdef0', '3.0.29', '3.0.29-test.999.abcdef0']) {
      it(`rejects ${kind} import from ${version} before reading or staging any package`, async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'pangea-retired-upgrade-'))
        roots.push(root)
        const destinationPath = path.join(root, 'import', 'package.zip')
        await expect(stage({
          currentVersion: version, publicKeyPem,
          sourcePath: path.join(root, 'not-read.zip'), destinationPath
        })).rejects.toThrow(/最低支持版本为 3\.0\.30/)
        await expect(stat(path.dirname(destinationPath))).rejects.toMatchObject({ code: 'ENOENT' })
      })
    }
  }

  for (const channel of ['stable', 'test'] as const) {
    it(`imports a real signed full package from the minimum ${channel} version`, async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'pangea-supported-upgrade-'))
      roots.push(root)
      const currentVersion = channel === 'stable' ? '3.0.30' : '3.0.30-test.1.abcdef0'
      const version = channel === 'stable' ? '3.0.31' : '3.0.31-test.2.abcdef0'
      const sourcePath = path.join(root, 'full.zip')
      await writeSignedFullPackage(sourcePath, version, channel)
      const staged = await stagePortablePackage({ sourcePath, destinationPath: path.join(root, 'import', 'full.zip'), currentVersion, publicKeyPem })
      expect(staged.manifest.version).toBe(version)
      expect(staged.manifest.channel).toBe(channel)
      expect(staged.packageSize).toBe((await stat(sourcePath)).size)
    })
  }
})

async function writeSignedFullPackage(destination: string, version: string, channel: 'stable' | 'test'): Promise<void> {
  const files: Record<string, string> = {
    'PANGEA Desktop.exe': 'fixture executable',
    'resources/pangea-manifest.json': JSON.stringify({ product: { version } }),
    'resources/update/pangea-update.json': JSON.stringify({ schema_version: 1, enabled: true }),
    'resources/update/pangea-update-public-key.pem': publicKeyPem,
    'resources/update/apply-portable-update.ps1': 'Write-Host fixture'
  }
  const manifest = Buffer.from(JSON.stringify({
    schema_version: 1, product: 'PANGEA Desktop', channel, version,
    published_at: '2026-10-20T00:00:00.000Z',
    files: Object.entries(files).map(([path, value]) => ({ path, size: Buffer.byteLength(value), sha256: createHash('sha256').update(value).digest('hex') }))
  }))
  files['resources/update/pangea-package-manifest.json'] = manifest.toString()
  files['resources/update/pangea-package-manifest.json.sig'] = sign(null, manifest, keys.privateKey).toString('base64')
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(destination)
    const archive = new ZipArchive({ zlib: { level: 1 } })
    output.once('close', resolve)
    output.once('error', reject)
    archive.once('error', reject)
    archive.pipe(output)
    for (const [name, content] of Object.entries(files)) archive.append(content, { name })
    void archive.finalize()
  })
}
