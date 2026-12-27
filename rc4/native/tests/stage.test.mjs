import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkAgent, stageAgent } from '../../../scripts/rc4-stage.mjs'

test('a rebuild drops retired Agent sources and rejects unstaged additions and tampered payloads', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'rc4-stage-'))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  const repo = join(root,'repo')
  const target = join(root,'agent')
  const filename = 'src/pangea_agent/__init__.py'
  const git = (...args) => execFileSync('git',args,{cwd:repo})
  mkdirSync(join(repo,'src/pangea_agent'), {recursive:true})
  git('init','-q')
  writeFileSync(join(repo,filename),'first')
  writeFileSync(join(repo,'src/old.py'),'old')
  git('add','src')
  stageAgent(repo,target)
  checkAgent(repo,target)
  git('rm','-q','-f','src/old.py')
  writeFileSync(join(repo,'src/new.py'),'new')
  assert.throws(() => stageAgent(repo,target), /Untracked Agent/)
  assert.equal(readFileSync(join(target,'src/old.py'),'utf8'),'old')
  git('add','src/new.py')
  assert.throws(() => checkAgent(repo,target), /does not match/)
  stageAgent(repo,target)
  stageAgent(repo,target)
  checkAgent(repo,target)
  assert.equal(existsSync(join(target,'src/old.py')), false)
  assert.equal(readFileSync(join(target,'src/new.py'),'utf8'),'new')
  assert.equal(readdirSync(root).filter(s => s.startsWith('.stage-')).length,1)
  writeFileSync(join(target,filename),'tampered')
  assert.throws(() => checkAgent(repo,target), /does not match/)
  symlinkSync(repo,join(target,'foreign'),'dir')
  stageAgent(repo,target)
  assert.equal(readFileSync(join(target,filename),'utf8'),'first')
  assert.equal(existsSync(join(target,'foreign')),false)
  symlinkSync(repo,join(root,'alias'),'dir')
  assert.throws(() => stageAgent(repo,join(root,'alias')), /Unexpected Agent runtime/)
})
