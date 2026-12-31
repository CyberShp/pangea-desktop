import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, realpath, mkdir, rm, readFile, writeFile, readdir, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { skillRows, writeSkill } from '../native-skills.js'
import { readPackages } from '../skill-import.js'
import { prepareAnalysisExtensions } from '../analysis-extensions.js'
import { POLICY } from '../native-extensions.js'
import { catalogKeys, liveGrants } from '../flow-bindings.js'

const md = (name, text = '示例脚本 [执行](scripts/main.py)') =>
  '---\nname: ' + name + '\ndescription: 示例 ' + name + '\n---\n' + text
const b64 = data => Buffer.from(data).toString('base64')
const files = map => Object.entries(map).map(([path,data]) => ({ path, data:b64(data) }))
const zip = map => b64(zipSync(Object.fromEntries(Object.entries(map).map(([k,v]) => [k,Buffer.from(v)]))))
const absent = path => assert.rejects(readFile(path), {code:'ENOENT'})

async function fixture(t, external = false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'packages-')))
  const home = join(dir, 'dsh')
  const root = join(home,'skills')
  const personal = join(dir, external ? 'mounted' : 'local-skills')
  const project = join(dir,'work','pangea-data')
  for (const path of [root, personal, join(project,'skills')]) await mkdir(path,{recursive:true})
  for (const [name, value] of Object.entries({ DSH_HOME:home,PANGEA_LOCAL_SKILLS_ROOT:personal,PANGEA_DATA_ROOT:project })) {
    const prev = process.env[name]
    t.after(() => { if (prev === undefined) delete process.env[name]; else process.env[name] = prev })
    process.env[name] = value
  }
  t.after(() => rm(dir,{recursive:true,force:true}))
  const lookup = async name => {
    for (const path of [join(root,name+'.md'), join(root,name,'SKILL.md')]) {
      const raw = await readFile(path,'utf8').catch(() => '')
      if (raw) return {name, path, description:'示例 '+name, content:raw.split('---\n').at(-1),
        provider:'pangea-native', invocation:{modelInvocable:true}}
    }
  }
  const ctx = {
    skills:{ get:lookup, async list() {
      const all = await Promise.all((await readdir(root)).map(file => lookup(file.replace(/\.md$/, ''))))
      return all.filter(Boolean)
    } },
    settings:{ describe: () => [{ns:POLICY,value:{requiredMcp:[]}}] }, get:()=>undefined
  }
  const list = async () => skillRows(ctx, await ctx.skills.list())
  const act = async input => { await writeSkill(ctx, await list(),input); return list() }
  const add = (map,extra) => act({action:'install-package',files:files(map),...extra})
  const change = (action, row) => act({action,id:row?.id})
  return {root,personal,project,ctx,list,act,add,change}
}

test('folder import keeps all resources and distinguishes missing references from optional dependency manifests', async t => {
  const { add, personal, list, change, ctx } = await fixture(t)
  const data = Buffer.from([0,255,128])
  const map = {
    'wrapped/demo-v2/skill.md':md('demo','[脚本](scripts/main.py) 和 [文档](references/说明.md) [缺失](docs/absent.md)'),
    'wrapped/demo-v2/scripts/main.py':'print("demo")', 'wrapped/demo-v2/references/说明.md':'内容',
    'wrapped/demo-v2/assets/logo.bin':data,'wrapped/demo-v2/requirements.txt':'pkg',
    'wrapped/test-two/SKILL.md':md('test-two','hello'), 'wrapped/README.md':'outside'
  }
  const [row, second] = await add(map)
  assert.deepEqual([row.name,second.name],['demo','test-two'])
  assert.equal(row.description,'示例 demo')
  assert.deepEqual(row.scripts,['scripts/main.py'])
  assert.deepEqual(row.dependencies,['requirements.txt'])
  assert.deepEqual(row.warnings,['缺少引用文件 docs/absent.md'])
  assert.equal(row.fileCount,5)
  assert.equal(row.updatable,true)
  assert.deepEqual(await readFile(join(personal,'demo','assets','logo.bin')),data)
  await absent(join(personal,'README.md'))
  const selection = (await prepareAnalysisExtensions([row.id,second.id], ctx)).selection
  assert.ok(selection.includes(row.id))
  await writeFile(join(personal,'demo','scripts','main.py'),'new content')
  const [current] = await list()
  assert.notEqual(row.id,current.id)
  await assert.rejects(change('delete', row), {status:409})
  assert.deepEqual((await prepareAnalysisExtensions(selection, ctx)).selection, [second.id])
})

test('ZIP and folder batch updates require current matching IDs, back up the full old package, and remove obsolete files', async t => {
  const { act, add, personal, list } = await fixture(t)
  const [first] = await act({action:'install-package',zip:zip({'SKILL.md':md('demo'), 'scripts/run.py':'old'})})
  const map = { 'demo/SKILL.md':md('demo'),'demo/scripts/main.py':'new','group/extra/SKILL.md':md('extra') }
  await assert.rejects(add(map), error => {
    assert.equal(error.status,409)
    assert.deepEqual(error.conflicts,[{name:'demo',id:first.id}])
    return true
  })
  assert.equal((await list()).length,1)
  await assert.rejects(add(map,{replacements:['wrong']}), {status:409})
  const [fresh, extra] = await add(map,{replacements:[first.id]})
  assert.notEqual(fresh.id,first.id)
  assert.deepEqual(fresh.warnings,[])
  assert.equal(extra.name,'extra')
  const backups = join(personal,'.pangea-skills','backups')
  const [backup] = await readdir(backups)
  assert.equal(await readFile(join(backups,backup,'demo/scripts/run.py'),'utf8'),'old')
  await absent(join(personal,'demo/scripts/run.py'))
  await assert.rejects(add({'bad/SKILL.md':md('other')},{id:fresh.id}),{status:409})
  await add({'demo/SKILL.md':md('demo','new')},{id:fresh.id})
  assert.equal((await list())[0].fileCount,1)
})

test('failure publishing a stale second entry restores the first and preserves concurrent edits', async t => {
  const { ctx, add, personal, list } = await fixture(t)
  const map = { 'a/SKILL.md':md('one'), 'b/SKILL.md':md('two') }
  const rows = await add(map)
  await writeFile(join(personal,'two/SKILL.md'), md('two','manual edit'))
  await assert.rejects(writeSkill(ctx,rows,{action:'install-package',files:files({
    'a/SKILL.md':md('one','new'), 'b/SKILL.md':md('two','new')
  }),replacements:rows.map(row => row.id)}),{status:409})
  assert.equal(await readFile(join(personal,'one/SKILL.md'),'utf8'), md('one'))
  assert.equal(await readFile(join(personal,'two/SKILL.md'),'utf8'), md('two','manual edit'))
  assert.equal((await list()).length,2)
})

test('an imported coverage-query is actually unavailable to the Python query path during disable and after deletion', async t => {
  const { add, change, personal } = await fixture(t)
  const map = {'coverage/SKILL.md':md('coverage-query','coverage'),'coverage/scripts/coverage_query.py':'query'}
  const file = join(personal,'coverage-query/scripts/coverage_query.py')
  const [row] = await add(map)
  assert.ok(row.eligible)
  const [off] = await change('disable', row)
  assert.equal(off.enabled,false)
  assert.equal(off.liveKey,undefined)
  await absent(file)
  const [updated] = await add(map,{id:off.id})
  assert.equal(updated.enabled,false)
  await absent(file)
  const [on] = await change('enable', updated)
  assert.equal(on.enabled,true)
  assert.equal(await readFile(file,'utf8'),'query')
  assert.deepEqual(await change('delete', on), [])
  await absent(file)
})

test('examples only warn while a missing built-in coverage entry still prevents dispatch', async t => {
  const { add, ctx, list, personal } = await fixture(t)
  const [coverage, demo] = await add({
    'coverage/SKILL.md':md('coverage-query','查覆盖率'),
    'demo/SKILL.md':md('demo','示例 `scripts/missing.py`，按需另行提供')
  })
  assert.deepEqual(coverage.warnings,['缺少脚本 scripts/coverage_query.py'])
  assert.deepEqual(demo.warnings,['缺少引用文件 scripts/missing.py'])
  assert.ok(coverage.missingScript && !coverage.eligible && !coverage.liveKey)
  assert.ok(!demo.missingScript && demo.eligible && demo.liveKey)
  const entries = [coverage, demo]
  catalogKeys(entries)
  assert.deepEqual(liveGrants({entries, policy:{value:{}}}), [demo.liveKey])
  assert.deepEqual((await prepareAnalysisExtensions([coverage.id,demo.id], ctx)).selection, [demo.id])
  assert.deepEqual((await prepareAnalysisExtensions(undefined, ctx, {scenario:'risk-analysis'})).selection, [])
  assert.deepEqual((await prepareAnalysisExtensions(undefined, ctx, {scenario:'module-analysis'})).selection, [])
  for (const [name,script] of [['coverage-query','coverage_query.py'],['demo','missing.py']]) {
    await mkdir(join(personal,name,'scripts'))
    await writeFile(join(personal,name,'scripts',script),'# test')
  }
  assert.ok((await list()).every(item => item.eligible && item.liveKey && !item.warnings.length))
})

test('project and mounted originals remain untouched, even after unregister and restore', async t => {
  const { project, personal, list, add, change } = await fixture(t,true)
  const folders = [join(project,'skills','project'), join(personal,'remote')]
  for (const folder of folders) {
    await mkdir(folder)
    await writeFile(join(folder,'SKILL.md'),'reference')
  }
  const rows = await list()
  assert.ok(rows.every(r => r.unregisterOnly && !r.updatable))
  await assert.rejects(add({'SKILL.md':md('remote')},{id:rows[1].id}),{status:409})
  const [off] = await change('disable', rows[0])
  assert.equal(off.eligible,false)
  const [on] = await change('enable', off)
  const hidden = await change('delete', on)
  assert.equal(hidden.canRestorePackages,true)
  assert.equal(hidden.length,1)
  assert.equal((await change('delete',rows[1])).length,0)
  assert.equal((await change('restore-packages')).length,2)
  for (const folder of folders) assert.equal(await readFile(join(folder,'SKILL.md'),'utf8'),'reference')
  const imported = (await add({'SKILL.md':md('imported')})).find(r => r.name === 'imported')
  assert.equal(imported.unregisterOnly,false)
  await change('delete', imported)
  await absent(join(personal,'imported','SKILL.md'))
})

test('single-file removal handles enabled, disabled, updated and migrated skills', async t => {
  const { act, add, change, root } = await fixture(t)
  const single = () => act({action:'install',text:md('demo')})
  const [row] = await single()
  const [updated] = await act({action:'update',text:md('demo','hi'),id:row.id})
  await assert.rejects(change('delete',row),{status:409})
  assert.deepEqual(await change('delete',updated),[])
  const [again] = await single()
  const [disabled] = await change('disable',again)
  assert.deepEqual(await change('delete',disabled),[])
  const [last] = await single()
  const [pkg] = await add({'SKILL.md':md('demo'),'scripts/main.py':'sample'},{replacements:[last.id]})
  assert.equal(pkg.package,true)
  await absent(join(root,'demo.md'))
  await assert.rejects(single(),{status:409})
})

test('native directory packages support deactivation, reactivation and removal without gaining analysis access', async t => {
  const {root,list,change} = await fixture(t)
  await mkdir(join(root,'builder'))
  await writeFile(join(root,'builder/SKILL.md'), md('builder'))
  const [row] = await list()
  assert.ok(row.native && !row.eligible && !row.updatable && row.removable)
  const [off] = await change('disable',row)
  assert.equal(off.enabled,false)
  const [on] = await change('enable',off)
  assert.equal(on.eligible,false)
  assert.deepEqual(await change('delete',on),[])
})

test('Windows ZIP paths preserve subdirectories without letting alternate separators bypass validation', async t => {
  const { act, personal } = await fixture(t)
  const install = map => act({action:'install-package',zip:zip({'demo\\SKILL.md':md('demo'), ...map})})
  for (const path of ['..\\bad', 'demo\\..\\bad', 'C:\\bad', '\\\\host\\bad']) {
    await assert.rejects(install({[path]:'unsafe'}), {status:400})
  }
  await assert.rejects(install({'demo\\scripts\\main.py':'a','demo/scripts/main.py':'b'}), {status:400})
  const [installed] = await install({'demo\\scripts\\main.py':'saved'})
  assert.deepEqual(installed.scripts,['scripts/main.py'])
  assert.equal(await readFile(join(personal,'demo','scripts','main.py'),'utf8'),'saved')
})

test('reject unsafe ZIP and file inputs without publishing a partially valid package', async t => {
  const { add, list, act } = await fixture(t)
  await assert.rejects(add({'demo/SKILL.md':md('ok'),'a\\evil':'unsafe'}),{status:400})
  for (const path of ['../bad','/oops','C:/temp/e','bad/./file','bad/NUL.txt','bad//x']) {
    const map = {'demo/SKILL.md':md('ok'),[path]:'unsafe'}
    await assert.rejects(add(map),{status:400})
    await assert.rejects(act({action:'install-package',zip:zip(map)}),{status:400})
  }
  for (const map of [
    {'doc.md':'missing'},
    {'a/SKILL.md':md('same'),'b/SKILL.md':md('same')},
    {'a/SKILL.md':md('demo'),'a/assets/a':'1','a/assets/A':'2'},
    {'a/SKILL.md':md('demo'),'b/SKILL.md':md('../bad')},
    {'a/SKILL.md':md('demo'),'a/pangea.json':'{"capability":"build"}'},
  ]) await assert.rejects(add(map), {status:400})
  await assert.rejects(readPackages({files:[{path:'SKILL.md',data:'%%%'}]}), {status:400})
  await assert.rejects(readPackages({zip:b64('unreadable')}),{status:400})
  await assert.rejects(readPackages({files:Array(4097).fill({path:'test',data:''})}),{status:413})
  assert.deepEqual(await list(),[])
})

test('symlinked staging cannot redirect an install outside the personal root', async t => {
  const {personal, project, add} = await fixture(t)
  await symlink(project,join(personal,'.pangea-skills'),process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(add({'SKILL.md':md('demo')}),{status:409})
  assert.deepEqual(await readdir(project),['skills'])
})
