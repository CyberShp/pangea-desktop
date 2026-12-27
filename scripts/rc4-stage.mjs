import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function agentInputs(repo) {
  const names = (...args) => execFileSync('git', ['ls-files', '-z', ...args], {
    cwd:repo, encoding:'utf8', maxBuffer:16*1024*1024,
  }).split('\0').filter(Boolean)
  // Do not silently omit a new module or ship unreviewed files from the checkout.
  assert.equal(names('--others','--exclude-standard').length, 0, 'Untracked Agent inputs. Review and stage the intended sources first.')
  const files = names('--cached')
  assert.ok(files.includes('src/pangea_agent/__init__.py'), 'Incomplete Agent checkout')
  for (const path of files) {
    const file = join(repo,path)
    assert.ok(lstatSync(file).isFile() && realpathSync(file) === file, 'Unsupported Agent input: '+path)
  }
  return files
}

function matches(repo, target, files) {
  if (!lstatSync(target, {throwIfNoEntry:false})?.isDirectory()) return false
  const remaining = new Set(files)
  function visit(dir) {
    for (const name of readdirSync(join(target,dir))) {
      const path = dir ? dir+'/'+name : name
      const file = join(target,path)
      const info = lstatSync(file)
      if (info.isDirectory()) {
        if (!visit(path)) return false
      } else if (!info.isFile() || !remaining.delete(path) || !readFileSync(file).equals(readFileSync(join(repo,path)))) {
        return false
      }
    }
    return true
  }
  return visit('') && !remaining.size
}

export function checkAgent(repo, target) {
  assert.equal(realpathSync(dirname(target)), dirname(target))
  assert.ok(matches(repo, target, agentInputs(repo)), 'Agent runtime does not match the reviewed sources. Rebuild before packaging.')
}

export function stageAgent(repo, target) {
  const files = agentInputs(repo)
  const parent = dirname(target)
  assert.equal(realpathSync(parent), parent)
  const existing = lstatSync(target, {throwIfNoEntry:false})
  if (existing) {
    assert.ok(existing.isDirectory(), 'Unexpected Agent runtime link or file')
    if (matches(repo, target, files)) return
  }
  // Build privately, then swap. Never recursively delete a previous tree or
  // follow a link in it. Only runtime/agent is a build input, never a profile.
  const temp = mkdtempSync(join(parent, '.stage-'))
  const next = join(temp,'next')
  for (const path of files) {
    const dest = join(next,path)
    mkdirSync(dirname(dest),{ recursive:true })
    copyFileSync(join(repo,path), dest, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
  }
  checkAgent(repo, next)
  const previous = join(temp,'previous')
  if (existing) renameSync(target, previous)
  try {
    renameSync(next,target)
  } catch (error) {
    if (existing && !lstatSync(target,{throwIfNoEntry:false})) renameSync(previous,target)
    throw error
  }
  if (existing) console.log('Previous Agent staging copy preserved at',previous)
  else rmdirSync(temp)
}
