import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { checkAgent } from './rc4-stage.mjs'
import { fileURLToPath } from 'node:url'

const desktop = dirname(import.meta.dirname)
const root = dirname(desktop)
const manifest = join(desktop, 'rc4', 'components.json')
const sources = { desktop, dshPangea:join(root,'dsh-pangea'), pangeaAgent:join(root,'pangea-agent') }
export const verifyParts = ['bin','skills','src','tools']

// Byte hashes distinguish different migration snapshots on the same upstream
// commit. Include names and sizes, and never dereference a link in a payload.
function fingerprint(base, paths) {
  const hash = createHash('sha256')
  for (const path of paths.sort()) {
    const file = join(base, path)
    assert.ok(lstatSync(file).isFile(), 'Unsupported build input: '+path)
    const bytes = readFileSync(file)
    hash.update(JSON.stringify([path,bytes.length])).update(bytes)
  }
  return hash.digest('hex')
}
export function verifyDigest(base) {
  const files = []
  function collect(path) {
    const target = join(base,path)
    if (!lstatSync(target).isDirectory()) {
      files.push(path)
      return
    }
    for (const name of readdirSync(target)) collect(path+'/'+name)
  }
  for (const path of verifyParts) {
    assert.ok(lstatSync(join(base,path)).isDirectory())
    collect(path)
  }
  return fingerprint(base,files)
}
export function inputHashes() {
  const result={}
  for (const [name,repo] of Object.entries(sources)) {
    const paths=execFileSync('git',['ls-files','-z','--cached','--others','--exclude-standard'],{cwd:repo,encoding:'utf8',maxBuffer:16*1024*1024})
      .split('\0').filter(p=>p && !(name==='desktop' && p==='rc4/components.json'))
    result[name]=fingerprint(repo, paths)
  }
  result.pangeaVerify=verifyDigest(join(root,'runtime','verify'))
  return result
}
if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const lock=JSON.parse(readFileSync(manifest,'utf8'))
  const hashes=inputHashes()
  if (process.argv.includes('--print')) console.log(JSON.stringify(hashes))
  else {
    checkAgent(sources.pangeaAgent,join(desktop,'rc4/runtime/agent'))
    const out = join(desktop,'rc4/native/out')
    const stamp = join(out,'rc4-build.json')
    const build = { inputs:hashes, electron:fingerprint(out,['main/index.js','preload/index.cjs']) }
    if (process.argv.includes('--record-build')) {
      writeFileSync(stamp, JSON.stringify(build)+'\n', {mode:0o600})
      process.exit(0)
    }
    assert.deepEqual(JSON.parse(readFileSync(stamp,'utf8')), build, 'Stale Electron build. Run build:rc4 first.')
    assert.deepEqual(hashes,lock.inputSha256,'RC4 source inputs differ from the reviewed snapshot')
    assert.equal(verifyDigest(join(sources.dshPangea,'plugins/dsh-pangea-companion/vendor/pangea-verify')),hashes.pangeaVerify)
    console.log('RC4 source fingerprints match')
  }
}
