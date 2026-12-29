import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBuildDirectory, openBuildLink } from '../../../src/main/build-link.ts'

test('open a saved pipeline or build only through a browser, never a custom handler', async () => {
  const calls=[]
  const browser=async value=>{ calls.push(value) }
  for(const url of [null,{},'file:///foo','custom://service','http://','//ci/build','https://me:secret@ci/',
    'https://token@ci/', 'http://ci/\nfile:','https://ci\\project', 'https:///local']) {
    assert.equal(await openBuildLink(url,browser),'invalid')
  }
  assert.deepEqual(calls,[])
  for (const url of ['http://ci:8888/build?id=1#log','https://ci/job/驱动 测试']) {
    assert.equal(await openBuildLink(url,browser),'opened')
    assert.equal(calls.at(-1),new URL(url).href)
  }
  assert.equal(await openBuildLink('https://ci/build',async()=>{throw Error('private command')}),'failed')
})

test('open only direct local build directories, never the package or an arbitrary URL', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), '构建 包-')))
  t.after(() => rm(dir, { recursive:true, force:true }))
  const file = join(dir,'setup.exe')
  await writeFile(file,'')
  const blocked = [file, null, 'folder', 'file:///tmp', 'https://ci/', '\\\\server\\share', '//server/share']
  if (process.platform !== 'win32') {
    const link = join(dir,'redirect')
    await symlink(dir,link)
    blocked.push(link)
  }
  const calls = []
  const open = async path => { calls.push(path); return '' }
  for (const path of blocked) assert.equal(await openBuildDirectory(path,open),'blocked')
  assert.equal(await openBuildDirectory(join(dir,'gone'),open),'failed')
  assert.equal(await openBuildDirectory(dir,open),'opened')
  assert.deepEqual(calls,[dir])
  assert.equal(await openBuildDirectory(dir,async ()=>'unavailable'),'failed')
})
