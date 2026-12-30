import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { buildCandidates } from '../build-candidates.js'
import { buildSkills, matchesBuildIdentity } from '../build-skill.js'
import { skillRows, writeSkill } from '../native-skills.js'

const sample = join(import.meta.dirname, '../../../../examples/intranet-build/skill')
const md = (name, body = '测试说明', flags = '') => '---\nname: ' + name + '\ndescription: 测试\n' + flags + '---\n' + body
const payload = map => Object.entries(map).map(([path, text]) => ({ path, data:Buffer.from(text).toString('base64') }))

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'build-candidates-')))
  const root = join(home, 'skills')
  const personal = join(home, 'local')
  const project = join(home, 'work')
  for (const dir of [root, personal, join(project, 'skills')]) await mkdir(dir, {recursive:true})
  t.after(() => rm(home, {recursive:true, force:true}))
  for (const [key, value] of Object.entries({DSH_HOME:home, PANGEA_LOCAL_SKILLS_ROOT:personal,
    PANGEA_DATA_ROOT:project, PANGEA_PYTHON:process.execPath})) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  }
  const get = async name => {
    for (const path of [join(root, name + '.md'), join(root, name, 'SKILL.md')]) {
      const text = await readFile(path, 'utf8').catch(() => '')
      if (text) return {name, path, description:'测试', content:text.split('---\n').at(-1).trim(), provider:'pangea-native',
        invocation:{modelInvocable:!text.includes('disable-model-invocation: true'), userInvocable:!text.includes('user-invocable: false')}}
    }
  }
  const list = async () => {
    const rows = await Promise.all((await readdir(root)).filter(item => !item.startsWith('.')).map(item => get(item.replace(/\.md$/, ''))))
    return [...rows.filter(Boolean), {name:'builtin', provider:'runtime'}, {name:'untrusted', provider:'pangea-native', path:join(home,'outside.md')}]
  }
  const ctx = {skills:{get, list}}
  const catalog = async () => skillRows(ctx, await list())
  const manage = async action => writeSkill(ctx, await catalog(), action)
  const query = name => buildCandidates(ctx, AbortSignal.timeout(5000), name)
  const find = async name => (await query(name)).find(row => row.descriptor.kind === 'skill')
  return {ctx, root, home, personal, project, query, manage, find, catalog}
}

test('single-file, directory, project and personal Skills use Agent mode with frozen resources and no public file paths', async t => {
  const {ctx, root, home, personal, project, query, manage, find} = await fixture(t)
  await manage({action:'install', text:md('manual','PRIVATE','disable-model-invocation: true\n')})
  await manage({action:'install-package', files:payload({
    'a/SKILL.md':md('internal-build','请执行 scripts/submit.sh'), 'a/scripts/submit.sh':'echo PRIVATE',
    'a/references/private.md':'PRIVATE', 'a/assets/bytes.bin':Buffer.from([0,1,255]),
    'a/pangea.json':'{"custom":true}',
  })})
  await mkdir(join(project, 'skills', '内部取包'))
  await writeFile(join(project, 'skills', '内部取包', 'SKILL.md'), '按任务号下载')
  await mkdir(join(root, 'private-build'))
  await writeFile(join(root, 'private-build', 'SKILL.md'), md('private-build'))
  await mkdir(join(root, 'private-build','scripts'))
  await writeFile(join(root, 'private-build','scripts/fetch.py'), 'print("ordinary")')
  const rows = await query()
  assert.deepEqual(rows.map(row => row.descriptor.name).sort(), ['internal-build','manual','private-build','内部取包'])
  for (const {descriptor} of rows) {
    assert.equal(descriptor.execution, 'agent')
    assert.equal(descriptor.fetch, true)
    assert.deepEqual(descriptor.tools, ['start','status','artifacts','cancel'])
    assert.match(descriptor.id, /^[a-f0-9]{64}$/)
  }
  assert.ok(!JSON.stringify(rows).includes(home))
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|scripts|submit\.sh|bytes\.bin/)
  ctx.skills.list = () => assert.fail('named lookup should not enumerate the registry')
  const single = await find('manual')
  assert.equal(single.descriptor.modelInvocable, false)
  assert.equal(single.agentSkill.content, 'PRIVATE')
  assert.equal(single.agentSkill.root, '')
  assert.deepEqual([...single.agentSkill.files.keys()], ['SKILL.md'])
  const local = await find('internal-build')
  const {files, path} = local.agentSkill
  assert.equal(local.descriptor.id, rows.find(row => row.descriptor.name === 'internal-build').descriptor.id)
  assert.equal(files.get('scripts/submit.sh').toString(), 'echo PRIVATE')
  assert.deepEqual(files.get('assets/bytes.bin'), Buffer.from([0,1,255]))
  assert.equal(path, join(personal,'internal-build','SKILL.md'))
  assert.equal((await find('内部取包')).agentSkill.content, '按任务号下载')
  const helper = join(dirname(path),'scripts','submit.sh')
  const before = await stat(helper)
  await writeFile(helper, 'echo CHANGED')
  await utimes(helper, before.atime, before.mtime)
  const updated = await find('internal-build')
  assert.notEqual(updated.descriptor.id, local.descriptor.id)
  assert.equal(files.get('scripts/submit.sh').toString(), 'echo PRIVATE')
  await utimes(helper, new Date(1), new Date(1))
  assert.equal((await find('internal-build')).descriptor.id, updated.descriptor.id)
  const bytecode = join(dirname(path),'scripts','__pycache__')
  await mkdir(bytecode)
  await writeFile(join(bytecode, 'demo.pyc'), 'temporary')
  const cached = await find('internal-build')
  assert.equal(cached.descriptor.id, updated.descriptor.id)
  assert.ok(!cached.agentSkill.files.has('scripts/__pycache__/demo.pyc'))
})

test('disabled and hidden Skills block binding while illustrative Markdown links are advisory', async t => {
  const {root, project, manage, query, find, catalog} = await fixture(t)
  await manage({action:'install', text:md('single')})
  await manage({action:'install-package', files:payload({'a/SKILL.md':md('download')})})
  await writeFile(join(root,'incomplete.md'), md('incomplete','[x](scripts/PRIVATE.py)'))
  await writeFile(join(root,'hidden.md'), md('hidden','PRIVATE','user-invocable: false\n'))
  const row = async name => (await catalog()).find(item => item.name === name)
  for (const name of ['single','download']) {
    await manage({action:'disable', id:(await row(name)).id})
    assert.equal(await find(name), undefined)
  }
  const rows = (await query()).map(row => row.descriptor)
  const issues = rows.filter(row => row.kind === 'issue')
  assert.equal(issues.length, 3)
  assert.ok(issues.every(row => row.kind === 'issue' && row.reason && !row.id))
  assert.equal(issues.filter(row => /停用/.test(row.reason)).length, 2)
  const example = rows.find(row => row.name === 'incomplete')
  assert.equal(example.execution, 'agent')
  assert.match(example.note, /提示/)
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/)
  assert.match(issues.find(row => row.name === 'hidden').reason, /user-invocable/)
  assert.doesNotMatch(JSON.stringify(issues), /PRIVATE/)
  await manage({action:'enable', id:(await row('download')).id})
  const local = await find('download')
  const folder = join(project, 'skills', 'download')
  await mkdir(folder)
  await writeFile(join(folder, 'SKILL.md'), md('download'))
  const both = await query('download')
  assert.equal(both.length, 2)
  assert.notEqual(both[0].descriptor.id, both[1].descriptor.id)
  const registered = (await catalog()).find(item => item.path === join(folder,'SKILL.md'))
  await manage({action:'disable', id:registered.id})
  assert.equal((await find('download')).descriptor.id, local.descriptor.id)
  await manage({action:'delete', id:(await row('download')).id})
  assert.equal((await query('download')).length, 1)
})

test('protocol IDs distinguish execution changes from documentation while Agent prompts remain versioned', async t => {
  const {root, find} = await fixture(t)
  for (const name of ['company-build', 'company-fetch']) {
    await cp(join(sample, name), join(root, name), {recursive:true})
    const path = join(root, name, 'SKILL.md')
    const a = (await find(name)).descriptor
    const before = {provider_id:a.legacy_id}
    const migrated = {...before, protocol_id:a.id}
    assert.equal(matchesBuildIdentity(a, before), true)
    await writeFile(path, (await readFile(path, 'utf8')) + '\n说明补充\n')
    const b = (await find(name)).descriptor
    assert.equal(a.id, b.id)
    assert.notEqual(a.legacy_id, b.legacy_id)
    assert.equal(matchesBuildIdentity(b, before), false)
    assert.equal(matchesBuildIdentity(b, migrated), true)
    await writeFile(path, md(name, '说明补充', 'disable-model-invocation: ' + a.modelInvocable + '\n'))
    const changed = (await find(name)).descriptor
    assert.notEqual(changed.id, a.id)
    assert.equal(matchesBuildIdentity(changed, migrated), false)
    await writeFile(path, md(name, '说明补充', 'user-invocable: false\n'))
    assert.equal(await find(name), undefined)
  }
  const doc = join(root,'ordinary.md')
  await writeFile(doc, md('ordinary','执行 A'))
  const first = (await find('ordinary')).descriptor
  await writeFile(doc, md('ordinary','执行 B'))
  assert.notEqual((await find('ordinary')).descriptor.id, first.id)
})

test('native protocol bindings retain the original ID, no fallback for broken declarations or missing scripts', async t => {
  const {ctx, root, query, find} = await fixture(t)
  for (const name of ['company-build','company-fetch']) {
    await cp(join(sample,name),join(root,name),{recursive:true})
  }
  const expected = await buildSkills(ctx, AbortSignal.timeout(5000))
  assert.deepEqual((await query()).map(item => item.descriptor), expected.map(item => item.descriptor))
  const skill = join(root, 'company-build')
  const manifest = join(skill, 'pangea.json')
  const original = JSON.parse(await readFile(manifest,'utf8'))
  const reject = async pattern => {
    const rows = (await query()).map(item => item.descriptor)
    const item = rows.find(row => row.name === 'company-build')
    assert.equal(item.kind, 'issue')
    assert.match(item.reason, pattern)
    assert.doesNotMatch(JSON.stringify(item), /PRIVATE|test-machine/)
    assert.equal(await find('company-build'), undefined)
    assert.equal(rows.find(row => row.name === 'company-fetch').fetch_only, true)
  }
  await writeFile(manifest, '{"PRIVATE":')
  await reject(/JSON/)
  await writeFile(manifest, JSON.stringify({...original, protocol:'PRIVATE'}))
  await reject(/protocol/)
  await writeFile(manifest, JSON.stringify({...original, actions:{...original.actions, start:'scripts/PRIVATE.py'}}))
  await reject(/start.*脚本/)
  await rm(manifest)
  await reject(/缺少 pangea.json/)
  await writeFile(manifest, JSON.stringify(original))
  await rm(join(skill,'scripts','status.py'))
  await reject(/status.*脚本/)
  await writeFile(join(skill,'scripts','PRIVATE.txt'),'test-machine')
  await reject(/scripts/)
})

test('one defective module or unrelated provider failure does not hide usable personal Skills', async t => {
  const {ctx, manage, query, personal} = await fixture(t)
  await manage({action:'install-package',files:payload({'a/SKILL.md':md('usable'), 'b/SKILL.md':md('broken')})})
  await writeFile(join(personal,'broken','pangea.json'),'{"capability":"build"}')
  ctx.skills.list = async () => { throw new Error('PRIVATE') }
  const rows = await query()
  assert.equal(rows.find(row => row.descriptor.name === 'usable').descriptor.kind, 'skill')
  assert.match(rows.find(row => row.descriptor.name === 'broken').descriptor.reason, /安装为构建或取包技能/)
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/)
  if (process.platform !== 'win32') {
    await symlink(join(personal,'broken','SKILL.md'),join(personal,'usable','link.md'))
    assert.equal((await query('usable'))[0].descriptor.kind, 'issue')
  }
})

test('unavailable Agent and MCP discovery failures explain both lists without exposing private errors',async t=>{
  const {ctx,manage,root} = await fixture(t)
  await manage({action:'install',text:md('ordinary')})
  await cp(join(sample,'company-build'),join(root,'company-build'),{recursive:true})
  const handlers = new Map()
  const {installBuildProviders} = await import('../build-providers.js')
  installBuildProviders(Object.assign(ctx,{
    on:(name,handler)=>handlers.set(name,handler),effect:fn=>fn(),agents:{list:()=>[]},
    get:()=>{throw Error('PRIVATE_UNAVAILABLE')},
  }))
  const lookup = handlers.get('pangea/build-providers')
  const rows = await lookup()
  assert.match(rows.find(r=>r.name==='ordinary' && r.kind==='issue').reason,/外部 Agent/)
  assert.ok(rows.some(r=>r.name==='MCP' && r.kind==='issue' && r.scope==='build'))
  assert.ok(rows.some(r=>r.name==='company-build' && r.kind==='skill'))
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE_UNAVAILABLE/)
  assert.deepEqual(await lookup({fetch_provider:'ordinary'}),[])
})
