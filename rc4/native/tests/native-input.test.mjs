import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { selectNativeInput } from '../../../src/main/native-input.ts'

test('native choices outside work accept explicit user input without moving the source',async t=>{
  const root = await realpath(await mkdtemp(join(tmpdir(),'native-input-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const source=join(root,'工程 A'), work=join(root,'instance','work')
  await mkdir(source)
  await mkdir(work,{recursive:true})
  const sample=join(source,'源码.c')
  await writeFile(sample,'original')
  for (const [purpose,path] of [['repository',source],['workspace',source],['build-packages',source],[undefined,work],
    ['coverage',join(root,'结果.xlsx')],['dts-file',join(root,'dts.csv')]]) {
    const file=['coverage','dts-file'].includes(purpose)
    if (file) await writeFile(path,'sample')
    const kind=file?'openFile':'openDirectory'
    assert.equal(await selectNativeInput(kind,purpose,async options=>{
      assert.deepEqual(options.properties,[kind])
      assert.ok(options.title)
      if (file) assert.ok(options.filters[0].extensions.includes(path.split('.').pop()))
      return {canceled:false,filePaths:[path]}
    }),path)
  }
  assert.equal(await readFile(sample,'utf8'),'original')
  const pick = path=>async()=>({canceled:false,filePaths:[path]})
  await assert.rejects(selectNativeInput('openFile','coverage',pick(source)),/文件不可用/)
  await assert.rejects(selectNativeInput('openDirectory','repository',pick(sample)),/目录不可用/)
  await assert.rejects(selectNativeInput('openDirectory','repository',pick(join(root,'gone'))),/目录不可用/)
})

test('unknown purposes, cancellation and multiple results do not select anything',async()=>{
  for(const [kind,purpose] of [['openFile','repository'],['openDirectory','coverage'],['openFile',undefined]]) {
    assert.equal(await selectNativeInput(kind,purpose,async()=>assert.fail()),null)
  }
  for (const answer of [{canceled:true,filePaths:['x']},{canceled:false,filePaths:['x','y']}]) {
    assert.equal(await selectNativeInput('openDirectory','repository',async()=>answer),null)
  }
})
