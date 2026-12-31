// Maintainer integration check. Requires the Desktop project and prepared dependencies.
// No real account, network, running host, user profile or build is used.
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const kit = resolve(import.meta.dirname, '..')
const repo = resolve(process.argv[2] || join(kit, '../..'))
const load = name => import(pathToFileURL(join(repo, 'rc4/plugins/dsh-pangea-product', name)))
const { readPackages } = await load('skill-import.js')
const { buildDeclaration } = await load('build-skill.js')
const { catalogKeys, bindingPatch, resolveCoverage } = await load('flow-bindings.js')
const { forwardingReason } = await load('native-extensions.js')
const read = async path => JSON.parse(await readFile(path, 'utf8'))
const baseline = await read(join(kit, 'baseline.json'))
const components = await read(join(repo, 'pangea.components.json'))
for (const [key, sha] of Object.entries(baseline.components)) {
  assert.equal(components[key].commit, sha, 'Review changed component ' + key)
}
assert.equal((await read(join(repo, 'package.json'))).version, baseline.version,
  'Review the applicability of the manual for this version')

async function walk(dir, sub = '') {
  const files = []
  for (const file of await readdir(join(dir, sub), {withFileTypes: true})) {
    if (file.name === '__pycache__' || file.name === '.DS_Store') continue
    const path = sub + file.name
    if (file.isDirectory()) files.push(...await walk(dir, path + '/'))
    else if (file.isFile()) files.push({path, data: (await readFile(join(dir, path))).toString('base64')})
    else throw Error('Unexpected file ' + path)
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

const demo = 'examples/intranet-build'
assert.deepEqual(await walk(join(kit, demo)), await walk(join(repo, demo)),
  'Sync canonical examples/intranet-build into the kit before packaging')
for (const path of ['templates/extensions/triage-note', 'examples/extensions/link-summary',
    'templates/analysis/coverage-demo', 'templates/build/agent-ci', 'examples/live/linkcheck',
    'templates/live/linkcheck', demo + '/skill/company-build', demo + '/skill/company-fetch']) {
  const build = path.startsWith(demo)
  const folder = join(kit, path)
  const payload = {files: (await walk(folder)).map(f => ({...f, path: basename(path) + '/' + f.path}))}
  const [pkg] = await readPackages(payload, {build})
  assert.equal(pkg.name, basename(path))
  if (build) {
    await assert.rejects(readPackages(payload))
    const body = new Map([...pkg.files].filter(([name]) => !['SKILL.md','pangea.json'].includes(name)))
    const shape = buildDeclaration(pkg.name, pkg.files.get('pangea.json'), body)
    assert.ok(shape.fetch)
    if (!shape.fetchOnly) {
      const dynamic = await readFile(join(kit, demo, 'pangea.parameters.example.json'))
      assert.ok(buildDeclaration(pkg.name, dynamic, body).parameters)
      body.delete('scripts/start.py')
      assert.throws(() => buildDeclaration(pkg.name, pkg.files.get('pangea.json'), body))
    }
  }
  if (pkg.name === 'coverage-demo') {
    const row = {kind:'skill', id:'fixture', enabled:true, package:true, version:'demo',
      name:pkg.name, path:join(folder,'SKILL.md'), scripts:[...pkg.files.keys()]}
    catalogKeys([row])
    assert.ok(row.coverage)
    const value = bindingPatch({flow:'coverage-query', binding:{skill:row.key}}, [row], {})
    assert.equal(resolveCoverage({entries:[row], policy:{value}, unavailable:{}}).root, folder)
    for (const flow of ['module-analysis', 'branch-analysis', 'coverage-analysis', 'risk-analysis']) {
      assert.throws(() => bindingPatch({flow, binding:{skills:[row.key], mcp:[], required:[]}}, [row], {}))
    }
  }
  console.log('Checked', path)
}
const raw = {serverName:'ticket-demo', command:'python', args:['-I', '-B', join(kit,'templates/extensions/mcp_stdio.py')], transport:'stdio'}
const row = {name:raw.serverName, state:'on', raw}
assert.equal(forwardingReason(row), '')
const service = {kind:'mcp',name:row.name,id:'demo-id',eligible:true,enabled:true}
catalogKeys([service])
const flow = 'risk-analysis'
const binding = {dts:service.key, codehub:''}
const saved = bindingPatch({flow,binding},[service],{}).flowBindings[0]
assert.equal(saved.dts, service.id)
assert.equal(saved.codehub, '')
assert.throws(() => bindingPatch({flow, binding:{...binding,mcp:[service.key]}},[service],{}))
assert.ok(forwardingReason({...row, raw:{...raw, cwd:kit}}))
console.log('Source checks passed. No platform or device calls.')
