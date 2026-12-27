// Check the version pin and default entry points without installing dependencies.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
const base = dirname(import.meta.dirname)
const read = name => readFileSync(join(base,name),'utf8')
const json = name => JSON.parse(read(name))
const meta = json('rc4/components.json')
const product = json('package.json')
const scripts = product.scripts
assert.equal(meta.profile,'fresh')
assert.equal(product.main,'./scripts/pangea-entry.cjs')
assert.equal(scripts.start,'node scripts/pangea-entry.cjs')
assert.equal(scripts.preview,scripts.start)
assert.equal(scripts.dev,'npm run build && '+scripts.start)
assert.match(scripts.build,/prepare-rc4\.mjs --build .*electron\.rc4\.config\.ts .*rc4-inputs\.mjs --record-build$/)
assert.match(read(product.main),/launcher\.mjs['"]\),'--acp'/)
assert.match(read(product.main),/--instance=workbench/)
assert.match(read('electron.vite.config.ts'),/electron\.rc4\.config/)
assert.ok(!scripts.postinstall && !product.build)
for (const key of ['package:win','package:dir','package:pangea:win','package:dev:dir','package:dev:win','package:rc4:win']) {
  assert.equal(scripts[key],'npm run build && python3 scripts/package-rc4-win.py',key)
}
const native = json('rc4/native/package.json')
const lock = json('rc4/native/package-lock.json').packages
assert.deepEqual(lock[''].dependencies,native.dependencies)
assert.equal(native.dependencies['@deepseek-ai/dsh'],meta.dsh)
assert.equal(native.dependencies['dsh-pangea-acp'],'file:../plugins/dsh-pangea-acp')
assert.equal(lock['node_modules/@deepseek-ai/dsh'].version,meta.dsh)
for (const [file,entry] of Object.entries(lock)) {
  if (/node_modules\/@deepseek-ai\/dsh(?:-|$)/.test(file)) {
    assert.equal(entry.version,meta.dsh,file)
    assert.ok(!file.endsWith('/dsh-subagent-acp'),file)
  }
}
for (const file of Object.keys(json('package-lock.json').packages)) {
  assert.ok(!file.includes('node_modules/@deepseek-ai/dsh'), 'Runtime belongs to the native host only: '+file)
}
for (const name of ['profile-upgrade.mjs','profile-upgrade-copy.mjs','profile-upgrade-verify.mjs','checks/upgrade-sample.json']) {
  assert.ok(!existsSync(join(base,'rc4/native',name)),name)
}
for (const file of readdirSync(join(base,'.github/workflows')).filter(f=>/\.ya?ml$/.test(f))) {
  const script=read('.github/workflows/'+file)
  assert.doesNotMatch(script,/^\s*(?:run:\s*)?(?:\.\\|\.\/)?scripts[\\/]build-pangea-desktop\.ps1(?:\s|$)/mi,file)
}
console.log('PANGEA fresh install, DSH '+meta.dsh+', native workbench and independent ACP')
