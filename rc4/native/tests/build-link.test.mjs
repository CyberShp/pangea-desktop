import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openBuildLink } from '../../../src/main/build-link.ts'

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
