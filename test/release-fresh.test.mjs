import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const name = 'pangea-desktop-4.0.0-windows-x64-portable.zip'
const unsigned = 'PANGEA-windows-x64-unsigned.zip'
const manifest = 'pangea-desktop-release.json'
const version = '4.0.0'
const commit = 'a'.repeat(40)
const payload = Buffer.from('synthetic candidate archive')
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

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pangea-fresh-test-'))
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
  writeFileSync(join(dir, 'candidate', unsigned), payload)
  writeFileSync(join(dir, 'candidate/SHA256SUMS'), `${digest}  ${unsigned}\n`)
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
  const prepare = (failure, secrets = env, v = version) => run(['prepare', v, commit, 'candidate', out], secrets, failure)
  const check = (failure, sha = commit) => run(['verify', version, sha, out], {}, failure)
  return { dir, out, env, lock, components, publicKey, prepare, check }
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
  assert.equal(release.channel, 'stable')
  assert.equal(release.version, version)
  assert.deepEqual(release.components, components)
  assert.deepEqual(release.package, { name, size: payload.length, sha256: digest })
  prepare(/already exists/)
  check()
})

test('refuses unsigned, wrongly keyed, mismatched or prerelease candidates without exposing secrets', t => {
  const { env, dir, out, prepare } = fixture(t)
  prepare(/stable/, env, '4.0.0-test.1.abcdef0')
  prepare(/stable/, env, '04.0.0')
  prepare(/required/, {})
  prepare(/unlock/, { ...env, PANGEA_UPDATE_KEY_PASSPHRASE: 'invalid-passphrase' })
  prepare(/does not match/, ephemeralSigner().env)
  writeFileSync(join(dir, 'candidate', unsigned), 'wrong candidate')
  prepare(/checksum mismatch/)
  assert.equal(existsSync(out), false)
})

test('rejects altered assets, a different commit and changed component pins', t => {
  const { out, prepare, check, components, lock } = fixture(t)
  prepare()
  check(/metadata or archive/, 'd'.repeat(40))
  for (const [asset, expected] of [[name, /metadata or archive/], [name + '.sha256', /sidecar/],
    [manifest, /signature verification/], [manifest + '.sig', /signature verification/]]) {
    const file = join(out, asset)
    const original = readFileSync(file)
    writeFileSync(file, 'tampered')
    check(expected)
    writeFileSync(file, original)
  }
  writeFileSync(lock, JSON.stringify({ ...components, pangeaAgent: 'e'.repeat(40) }))
  check(/metadata or archive/)
  writeFileSync(lock, JSON.stringify({ ...components, profile: 'integration' }))
  check(/component lock/)
})
