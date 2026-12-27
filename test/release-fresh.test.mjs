import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const version = '5.0.0'
const name = `PANGEA-Desktop-Setup-${version}-x64.exe`
const manifest = 'release.json'
const commit = 'a'.repeat(40)
const payload = Buffer.from('synthetic candidate installer')
const digest = createHash('sha256').update(payload).digest('hex')

function ephemeralSigner() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const passphrase = randomBytes(32).toString('hex')
  const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase })
  return {
    publicKey,
    env: { PANGEA_UPDATE_PRIVATE_KEY_B64: Buffer.from(encrypted).toString('base64'), PANGEA_UPDATE_KEY_PASSPHRASE: passphrase },
  }
}

function fixture(t, buildVersion = version) {
  const installerName = `PANGEA-Desktop-Setup-${buildVersion}-x64.exe`
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pangea-setup-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const sub of ['scripts', 'rc4', 'build', 'candidate']) mkdirSync(join(dir, sub))
  // Run an isolated copy with its own public key. Never override the repository trust anchor.
  copyFileSync(new URL('../scripts/release-fresh.mjs', import.meta.url), join(dir, 'scripts/release-fresh.mjs'))
  const { publicKey, env } = ephemeralSigner()
  writeFileSync(join(dir, 'build/pangea-update-public-key.pem'), publicKey.export({ type: 'spki', format: 'pem' }))
  const components = { schemaVersion: 1, profile: 'fresh', dsh: '0.3.0-rc.5', node: '24.24.0', electron: '43.4.0', inputSha256: {} }
  for (const id of ['desktop', 'dshPangea', 'pangeaAgent', 'pangeaVerify']) {
    components[id] = 'b'.repeat(40)
    components.inputSha256[id] = 'c'.repeat(64)
  }
  const lock = join(dir, 'rc4/components.json')
  writeFileSync(lock, JSON.stringify(components))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: buildVersion }))
  writeFileSync(join(dir, 'candidate', installerName), payload)
  writeFileSync(join(dir, 'candidate/SHA256SUMS'), `${digest}  ${installerName}\n`)
  const out = join(dir, 'result')
  const run = (args, secrets = {}, failure) => {
    const result = spawnSync(process.execPath, ['scripts/release-fresh.mjs', ...args], {
      cwd: dir, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, ...secrets },
    })
    assert.ifError(result.error)
    for (const credential of Object.values(secrets)) {
      if (credential) assert.equal((result.stdout + result.stderr).includes(credential), false)
    }
    assert.equal(result.status, failure ? 1 : 0, result.stderr)
    if (failure) {
      assert.match(result.stderr, failure)
      assert.equal(result.stdout, '')
      assert.doesNotMatch(result.stderr, /\n\s+at |BEGIN .*KEY|openssl/i)
    } else assert.equal(JSON.parse(result.stdout).sha256, digest)
  }
  const prepare = (failure, secrets = env, v = buildVersion) => run(['prepare', v, commit, 'candidate', out], secrets, failure)
  const check = (failure, sha = commit) => run(['verify', buildVersion, sha, out], {}, failure)
  return { dir, out, env, lock, components, publicKey, prepare, check, installerName }
}

test('signs the accepted bytes, verifies without secrets and refuses to overwrite output', t => {
  const { out, prepare, check, publicKey, components } = fixture(t)
  prepare()
  assert.deepEqual(readdirSync(out).sort(), [name, name + '.sha256', manifest, manifest + '.sig'].sort())
  assert.deepEqual(readFileSync(join(out, name)), payload)
  assert.equal(readFileSync(join(out, name + '.sha256'), 'utf8'), `${digest}  ${name}\n`)
  const bytes = readFileSync(join(out, manifest))
  assert.ok(verify(null, bytes, publicKey, Buffer.from(readFileSync(join(out, manifest + '.sig'), 'utf8'), 'base64')))
  const release = JSON.parse(bytes)
  assert.equal(release.desktop_sha, commit)
  assert.equal(release.schema_version, 1)
  assert.equal(release.product, 'PANGEA Desktop')
  assert.equal(release.channel, 'stable')
  assert.equal(release.platform, 'win32')
  assert.equal(release.arch, 'x64')
  assert.equal(release.profile, 'installed')
  assert.equal(release.version, version)
  assert.deepEqual(release.components, components)
  assert.deepEqual(release.package, { name, size: payload.length, sha256: digest })
  prepare(/already exists/)
  check()
})

test('the installed client accepts and stages the release signer’s exact output', async t => {
  const { checkRelease, stageRelease } = await import('../src/main/installed-update.ts')
  const newer = '5.3.0'
  const { dir, out, prepare, installerName } = fixture(t, newer)
  prepare()
  const key = join(dir, 'build/pangea-update-public-key.pem')
  const candidate = await checkRelease(dir, join(out, manifest), version, key)
  assert.equal(candidate?.version, newer)
  await stageRelease(dir, candidate, () => {})
  for (const asset of [installerName, manifest, manifest + '.sig']) {
    assert.deepEqual(readFileSync(join(dir, 'updates', newer, asset)), readFileSync(join(out, asset)))
  }
})

test('refuses unsigned, wrongly keyed, mismatched or prerelease candidates without exposing secrets', t => {
  const { env, dir, out, prepare } = fixture(t)
  prepare(/stable/, env, '4.0.0-test.1.abcdef0')
  prepare(/stable/, env, '04.0.0')
  prepare(/Invalid Windows installer version/, env, '4.0.0')
  prepare(/Invalid Windows installer version/, env, '5.65536.0')
  prepare(/match package.json/, env, '5.0.1')
  prepare(/required/, {})
  prepare(/unlock/, { ...env, PANGEA_UPDATE_KEY_PASSPHRASE: 'invalid-passphrase' })
  prepare(/does not match/, ephemeralSigner().env)
  writeFileSync(join(dir, 'candidate', name), 'wrong candidate')
  prepare(/checksum mismatch/)
  assert.equal(existsSync(out), false)
})

test('rejects altered assets, a different commit and changed component pins', t => {
  const { out, prepare, check, components, lock } = fixture(t)
  prepare()
  check(/metadata or installer/, 'd'.repeat(40))
  for (const [asset, expected] of [[name, /metadata or installer/], [name + '.sha256', /sidecar/],
    [manifest, /signature verification/], [manifest + '.sig', /signature verification/]]) {
    const file = join(out, asset)
    const original = readFileSync(file)
    writeFileSync(file, 'tampered')
    check(expected)
    writeFileSync(file, original)
  }
  writeFileSync(lock, JSON.stringify({ ...components, pangeaAgent: 'e'.repeat(40) }))
  check(/metadata or installer/)
  writeFileSync(lock, JSON.stringify({ ...components, profile: 'integration' }))
  check(/component lock/)
})

test('both draft and published assets must match the four installer files for the exact tag', t => {
  const { out, prepare } = fixture(t)
  prepare()
  const assets = readdirSync(out).map(file => {
    const bytes = readFileSync(join(out, file))
    return { name: file, size: bytes.length, state: 'uploaded',
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') }
  })
  const remote = (phase, overrides = {}, tag = 'v' + version) => {
    const release = { tag_name: tag, target_commitish: commit, draft: phase === 'draft',
      prerelease: false, assets, ...overrides }
    const result = spawnSync('python3', [join(import.meta.dirname, '../scripts/check-release-assets.py'), out, phase, tag, commit],
      { input: JSON.stringify(release), encoding: 'utf8' })
    assert.ifError(result.error)
    return result.status
  }
  assert.equal(remote('draft'), 0)
  assert.equal(remote('published'), 0)
  assert.equal(remote('published', {draft: true}), 1)
  assert.equal(remote('draft', {}, 'v5.0.1'), 1)
  assert.equal(remote('draft', {assets: [...assets, {name: 'patch.zip', state: 'pending'}]}), 1)
  assert.equal(remote('draft', {assets: assets.map(a => a.name === name ? {...a, digest: 'sha256:' + '0'.repeat(64)} : a)}), 1)
})
