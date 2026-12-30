import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { displayPreferences } from '../../../src/main/display-preferences.ts'

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(),'pangea-display-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  return root
}

test('restores motion and isolated favorites after rapid taps, without persisting workspace paths', async t => {
  const root = await directory(t)
  const display = await displayPreferences(root)
  assert.equal(display.reduced, false)
  const a = '/work/私有项目/one', b = '/work/other'
  assert.deepEqual(await display.favorites(a), [])
  const writes = [display.setFavorites(a,['task-first']),display.setReduced(true),
    display.setFavorites(b,['task-independent']),display.setFavorites(a,['task-second','task-second'])]
  assert.deepEqual(await display.favorites(a), ['task-second'])
  assert.ok((await Promise.all(writes)).every(Boolean))
  const again = await displayPreferences(root)
  assert.equal(again.reduced,true)
  assert.deepEqual(await again.favorites(b), ['task-independent'])
  assert.deepEqual(await again.favorites(a), ['task-second'])
  await again.setFavorites(a,[])
  const next = await displayPreferences(root)
  assert.deepEqual(await next.favorites(a),[])
  assert.deepEqual(await next.favorites(b),['task-independent'])
  assert.deepEqual(await readdir(root),['pangea-display-v1.json'])
  assert.doesNotMatch(await readFile(join(root,'pangea-display-v1.json'),'utf8'),/work|私有项目|task-first|task-second/)
})

test('ignores invalid messages and leaves unrecognized files untouched', async t => {
  const root = await directory(t)
  const display = await displayPreferences(root)
  for (const scope of ['',{},null,'\0','a'.repeat(32769)]) {
    assert.equal(await display.setFavorites(scope,['task-one']),false)
    assert.equal(await display.favorites(scope),null)
  }
  for (const ids of ['task-one',['task-../x'],[null],['secret'],new Array(1),Array(2049).fill('task-one')]) {
    assert.equal(await display.setFavorites('a',ids),false)
  }
  assert.equal(await display.setReduced('1'),false)
  assert.deepEqual(await readdir(root),[])
  const file = join(root,'pangea-display-v1.json')
  for (const body of ['unreadable','{"version":2}', '{"version":1,"reduced":true,"favorites":{"bad":[]}}']) {
    await writeFile(file,body)
    const invalid = await displayPreferences(root)
    assert.equal(await invalid.favorites('work'),null)
    assert.equal(await invalid.setReduced(true),false)
    assert.equal(await readFile(file,'utf8'),body)
  }
})

test('does not follow a preference file symlink', {skip:process.platform==='win32'}, async t => {
  const root=await directory(t)
  await writeFile(join(root,'outsider'),'{"version":1,"reduced":true,"favorites":{}}')
  await symlink(join(root,'outsider'),join(root,'pangea-display-v1.json'))
  const display=await displayPreferences(root)
  assert.equal(display.reduced,false)
  assert.equal(await display.setReduced(true),false)
})

const look = {shape:'moon',speed:'normal',background:'rich',text:'sentence',hover:'light',transition:'fade',follow:'manual'}
test('motion is whitelisted, isolated from favorites and restored in tap order',async t=>{
  const root=await directory(t)
  const display=await displayPreferences(root)
  assert.equal(display.motion,null)
  for(const invalid of [null, [], {...look,shape:'toString'}, {...look,follow:'false'}, {...look,text:'raw'},
    {...look,background:'url()'}, {...look,cwd:'./private'}, {...look,hover:['light']}, Object.create(look)]) {
    assert.equal(await display.setMotion(invalid),false)
  }
  assert.deepEqual(await readdir(root),[])
  const writes=[display.setMotion(look),display.setReduced(true),display.setFavorites('one',['task-secret']),
    display.setMotion({...look,speed:'relaxed'}),display.setMotion({...look,shape:'orbit'})]
  assert.ok((await Promise.all(writes)).every(Boolean))
  display.motion.shape='rose'
  const again=await displayPreferences(root)
  assert.deepEqual(again.motion,{...look,shape:'orbit'})
  assert.deepEqual(display.motion,again.motion)
  assert.deepEqual(await again.favorites('one'),['task-secret'])
  assert.equal(again.reduced,true)
  assert.deepEqual(JSON.parse(await readFile(join(root,'pangea-motion-v1.json'),'utf8')),again.motion)
  assert.deepEqual((await readdir(root)).sort(),['pangea-display-v1.json','pangea-motion-v1.json'])
})
test('unsupported appearance preferences are preserved without disabling other settings',async t=>{
  const root=await directory(t), file=join(root,'pangea-motion-v1.json')
  for(const original of ['{','[]',JSON.stringify({...look,version:2}), ' '.repeat(2050)+JSON.stringify(look)]) {
    await writeFile(file,original)
    const display=await displayPreferences(root)
    assert.equal(display.motion,null)
    assert.equal(await display.setMotion(look),false)
    assert.equal(await display.setReduced(true),true)
    assert.equal(await readFile(file,'utf8'),original)
  }
})
test('appearance preferences never follow links', {skip:process.platform==='win32'},async t=>{
  const root=await directory(t), file=join(root,'pangea-motion-v1.json')
  const original=JSON.stringify({...look,shape:'rose'})
  await writeFile(join(root,'external'),original)
  await symlink(join(root,'external'),file)
  const display=await displayPreferences(root)
  assert.equal(display.motion,null)
  assert.equal(await display.setMotion(look),false)
  assert.equal(await readFile(file,'utf8'),original)
})
