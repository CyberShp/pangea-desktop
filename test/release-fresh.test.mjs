import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const version = '5.0.0'
const name = `PANGEA-Desktop-Setup-${version}-x64.exe`
const manifest = 'release.json'
const index = 'installed-latest.json'
const commit = 'a'.repeat(40)
const payload = Buffer.from('synthetic candidate installer')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = hash(payload)

function ephemeralSigner() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const passphrase = randomBytes(32).toString('hex')
  const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase })
  return {
    publicKey,
    signForTest: bytes => sign(null,bytes,privateKey).toString('base64')+'\n',
    env: { PANGEA_UPDATE_PRIVATE_KEY_B64: Buffer.from(encrypted).toString('base64'), PANGEA_UPDATE_KEY_PASSPHRASE: passphrase },
  }
}

function fixture(t, buildVersion = version) {
  const installerName = `PANGEA-Desktop-Setup-${buildVersion}-x64.exe`
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pangea-setup-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const sub of ['scripts', 'rc4', 'build', 'candidate']) mkdirSync(join(dir, sub))
  // Run an isolated copy with its own public key. Never override the repository trust anchor.
  mkdirSync(join(dir,'src/main'), {recursive:true})
  for (const path of ['scripts/release-fresh.mjs','src/main/installer-proof.ts','src/main/installed-update-network.ts']) {
    copyFileSync(new URL('../'+path, import.meta.url), join(dir,path))
  }
  const { publicKey, env, signForTest } = ephemeralSigner()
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
  const run = (args, secrets = {}, failure, expected=digest) => {
    const result = spawnSync(process.execPath, ['scripts/release-fresh.mjs', ...args], {
      cwd: dir, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, EXPECTED: expected, ...secrets },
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
    } else assert.equal(JSON.parse(result.stdout).sha256, hash(readFileSync(join(out,installerName))))
  }
  const prepare = (failure, secrets = env, v = buildVersion, expected) => run(['prepare',v,commit,'candidate',out],secrets,failure,expected)
  const check = (failure, sha = commit, expected) => run(['verify',buildVersion,sha,out],{},failure,expected)
  return { dir, out, env, lock, components, publicKey, prepare, check, installerName, signForTest }
}

test('signs the accepted bytes, verifies without secrets and refuses to overwrite output', t => {
  const { out, prepare, check, publicKey, components } = fixture(t)
  prepare()
  assert.deepEqual(readdirSync(out).sort(), [name, name + '.sha256', manifest, manifest + '.sig',index].sort())
  const setup = readFileSync(join(out, name))
  assert.deepEqual(setup.subarray(0,payload.length), payload)
  assert.deepEqual(JSON.parse(readFileSync(join(out,index))),{schema_version:1,version})
  assert.equal(readFileSync(join(out, name + '.sha256'), 'utf8'), `${hash(setup)}  ${name}\n`)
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
  assert.deepEqual(release.package, { name, size:setup.length, sha256:hash(setup) })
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
  prepare(/acceptance digest/,env,version,'')
  prepare(/acceptance digest/,env,version,'0'.repeat(64))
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
  check(/acceptance digest/,commit,'0'.repeat(64))
  for (const [asset, expected] of [[index,/index mismatch/],[name, /metadata or installer/], [name + '.sha256', /sidecar/],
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

test('both draft and published assets must match the five installer files for the exact tag', t => {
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

test('signed installer transfers over the HTTPS API and imports as a single EXE without replacing the online source',async t=>{
  const {checkInstaller,checkRelease,DEFAULT_UPDATE_SOURCE,savedSource,stageRelease}=await import('../src/main/installed-update.ts')
  const newer='5.3.0'
  const {dir,out,prepare,check,installerName}=fixture(t,newer)
  prepare()
  check()
  const key=join(dir,'build/pangea-update-public-key.pem')
  const downloaded=join(dir,'updates',newer,installerName)
  const get=async input=>{
    const location=new URL(input).searchParams.get('path')
    const assets=[installerName,manifest,manifest+'.sig']
    const asset=assets.find(file=>location==='stable/'+newer+'/'+file)
    if (location==='stable/'+index) return new Response(readFileSync(join(out,index)))
    if (!asset) return new Response(null,{status:404})
    return new Response(readFileSync(join(out,asset)))
  }
  const online=await checkRelease(dir,DEFAULT_UPDATE_SOURCE,version,key,get)
  await stageRelease(dir,online,()=>{},get)
  assert.deepEqual(readFileSync(downloaded),readFileSync(join(out,installerName)))
  assert.equal(await savedSource(dir),DEFAULT_UPDATE_SOURCE)
  const standalone=join(dir,'Setup.exe')
  copyFileSync(downloaded,standalone)
  const offline=await checkInstaller(standalone,version,key)
  assert.equal(offline.payloadSize,payload.length)
  assert.deepEqual(offline.packet,{name:installerName,size:payload.length,sha256:digest})
  assert.equal(await checkInstaller(standalone,newer,key),null)
  await stageRelease(dir,offline,()=>{})
  assert.deepEqual(readFileSync(downloaded),payload)
  assert.deepEqual(readFileSync(join(dir,'updates',newer,manifest)),offline.bytes)
  const imported=await checkRelease(dir,join(dir,'updates',newer,manifest),version,key,undefined,false)
  assert.deepEqual(imported.packet,offline.packet)
  assert.equal(await savedSource(dir),DEFAULT_UPDATE_SOURCE)
  const damaged=readFileSync(standalone)
  damaged[0]^=1
  writeFileSync(standalone,damaged)
  await assert.rejects(stageRelease(dir,await checkInstaller(standalone,version,key),()=>{}),/校验失败/)
  assert.deepEqual(readFileSync(downloaded),payload)
  damaged[payload.length]^=1
  writeFileSync(standalone,damaged)
  await assert.rejects(checkInstaller(standalone,version,key),/签名/)
  writeFileSync(standalone,payload)
  await assert.rejects(checkInstaller(standalone,version,key),/签名/)
})

test('release checks independently bind the embedded proof and the Windows receipt even with a freshly signed outer manifest',t=>{
  const {out,prepare,check,signForTest}=fixture(t)
  prepare()
  const exe=join(out,name)
  const setup=readFileSync(exe)
  const release=JSON.parse(readFileSync(join(out,manifest)))
  for(const [offset,pattern] of [[0,/payload mismatch/],[payload.length,/signature verification/],[setup.length-1,/malformed offline/]]) {
    const corrupted=Buffer.from(setup)
    corrupted[offset]^=1
    const sha=hash(corrupted)
    release.package.sha256=sha
    const bytes=Buffer.from(JSON.stringify(release,null,2)+'\n')
    writeFileSync(exe,corrupted)
    writeFileSync(join(out,name+'.sha256'),sha+'  '+name+'\n')
    writeFileSync(join(out,manifest),bytes)
    writeFileSync(join(out,manifest+'.sig'),signForTest(bytes))
    check(pattern)
  }
})
