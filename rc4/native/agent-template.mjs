import { createHash, randomUUID } from 'node:crypto'
import {
  constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

// All pre-manifest builds used the same marker, including builds with different
// rules. These are the only differing files in the shipped integration seeds.
// An old marker by itself never authorizes replacement of an arbitrary file.
const legacy = new Map([
  ['src/pangea_agent/assets.py', [
    '9632380c62a27696155c2b819db37a9a19bfd388639f0430f23131ef791b8045',
    '62d5b2c4b8ab9e227a2990b5333ba52e8de7b61a6f448a8fa88a9efcc676b7dd',
  ]],
  ['src/pangea_agent/rubrics/builtin/scene_flow.md', [
    '783c36ce97ef2c3913d09ee5071ad7296f28220c7258aeafc782b5b803e22407',
    '992fa132a175510b457c047d62fdf26e27ec0bb7c359bd516bc6c8953dc71054',
    '2232140149d7c5f680c638243548148c6efd207c555388b15237de79ffdb4d9c',
    'ea037d0899b3411e8390f22ec2977cae4ccd86ce8c3b9892e776db9764e24769',
  ]],
  ['src/pangea_agent/rubrics/builtin/scene_common_generation.md', [
    '8315d41f52914eb7b78a35a6f86d00a8d9c8b0e079eb7fb865026498a92c9f9e',
  ]],
])

const stat = path => lstatSync(path, {throwIfNoEntry:false})
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
function check(ok, code='AGENT_TEMPLATE_PATH') {
  if (!ok) throw new Error(code)
}
function read(path) {
  const s = stat(path)
  if (!s) return null
  check(s.isFile() && s.nlink === 1)
  return readFileSync(path)
}
function hash(path) {
  const data = read(path)
  return data && digest(data)
}
function validSegment(name) {
  return !!name && !/[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name) &&
    !['pangea-data','.git','.env','node_modules','__pycache__'].includes(name.toLowerCase())
}
function managedPath(rel) {
  return rel === 'pyproject.toml' || (
    /^(?:src|schemas|docs|\.agents|\.opencode)\//.test(rel) &&
    !/^\.opencode\/package(?:-lock)?\.json$/i.test(rel))
}
// A retired template may have no parent in the new bundle. Validate its
// entire path independently, without following a link into a user's data.
function destination(work, rel) {
  const parts = rel.split('/')
  check(parts.every(validSegment))
  let dir = work
  for (const name of parts.slice(0,-1)) {
    dir = join(dir,name)
    const info = stat(dir)
    if (!info) break
    check(info.isDirectory())
  }
  return join(work,rel)
}
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function previous(bytes) {
  if (bytes === null) return {}
  if (bytes.toString() === 'pangea-agent 5c09d8a\n') return {legacy:true}
  let value
  try { value = JSON.parse(bytes) } catch {}
  check(value?.version === 1 && value.files && typeof value.files === 'object' &&
    !Array.isArray(value.files) && digest(JSON.stringify(value.files)) === value.sha256,
    'AGENT_TEMPLATE_MARKER')
  for (const [rel,sha] of Object.entries(value.files)) {
    check(managedPath(rel) && rel.split('/').every(validSegment) && isDigest(sha),'AGENT_TEMPLATE_MARKER')
  }
  return {files:value.files}
}

// The journal only describes hashes, never executable content. It can be
// replayed in either direction using the bundle selected by the launcher.
function interrupted(bytes, markerHash) {
  if (bytes === null) return {}
  let record
  try { record = JSON.parse(bytes) } catch {}
  const tx = record?.tx
  check(tx?.version === 1 && (tx.base === null || isDigest(tx.base)) && isDigest(tx.target) &&
    tx.allowed && typeof tx.allowed === 'object' && !Array.isArray(tx.allowed) &&
    digest(JSON.stringify(tx)) === record.sha256,'AGENT_TEMPLATE_JOURNAL')
  if (tx.base !== markerHash) {
    // The last rename committed, but cleanup was interrupted.
    check(tx.target === markerHash,'AGENT_TEMPLATE_JOURNAL')
    return {}
  }
  for (const [rel,hashes] of Object.entries(tx.allowed)) {
    check(managedPath(rel) && rel.split('/').every(validSegment) && Array.isArray(hashes) &&
      hashes.length >= 1 && hashes.length <= 2 && hashes.every(isDigest),'AGENT_TEMPLATE_JOURNAL')
  }
  return tx.allowed
}

// Reject unshipped modules in the two code directories. OpenCode's generated
// package files and node_modules are outside these directories.
function checkImports(work, files, sub, executable, conflicts) {
  const dir = destination(work,sub)
  if (!stat(dir)) return false
  check(stat(dir).isDirectory())
  let hasCache = false
  for (const item of readdirSync(dir,{withFileTypes:true})) {
    const rel = sub + '/' + item.name
    check(!item.isSymbolicLink())
    if (item.isDirectory()) {
      if (item.name === '__pycache__' || checkImports(work,files,rel,executable,conflicts)) hasCache = true
    } else if (executable.test(item.name)) {
      if (!Object.hasOwn(files,rel)) {
        const current = hash(destination(work,rel))
        check(current !== null,'AGENT_TEMPLATE_CHANGED')
        conflicts.push({path:rel,code:'AGENT_TEMPLATE_UNMANAGED_CODE',current})
      }
    }
  }
  return hasCache
}

// Called under the instance lock and before loading any service. The installed
// tree supplies all new content. The last committed marker and pending journal
// authorize only replacement or retirement of unchanged managed files.
function planTemplate(source, home) {
  const conflicts = []
  const work = join(home,'work')
  const marker = join(home,'.seeded')
  check(stat(home)?.isDirectory() && stat(work)?.isDirectory() && stat(source)?.isDirectory())
  const before = read(marker)
  const old = previous(before)
  const base = before && digest(before)
  const journal = join(home,'.seeded.pending')
  const pending = read(journal)
  const allowed = interrupted(pending,base)
  const trusted = (rel,current) => old.files?.[rel] === current ||
    allowed[rel]?.includes(current) || (old.legacy && legacy.get(rel)?.includes(current))
  const files = Object.create(null)
  const updates = []
  const dirs = []
  function visit(sub) {
    const root = join(source,sub)
    for (const name of readdirSync(root).sort()) {
      check(validSegment(name))
      const rel = sub ? sub+'/'+name : name
      const src = join(source,rel)
      const dest = join(work,rel)
      const info = stat(src)
      if (info.isDirectory()) {
        const dir = stat(dest)
        if (dir) check(dir.isDirectory())
        else dirs.push(dest)
        visit(rel)
        continue
      }
      check(info.isFile())
      // OpenCode can rewrite its own package files. Development builds also
      // ship examples and test tools. These ancillary files are seed-only.
      const managed = managedPath(rel)
      if (!managed && stat(dest)) continue
      const wanted = digest(readFileSync(src))
      if (managed) files[rel] = wanted
      const current = hash(dest)
      if (current === wanted) continue
      if (current !== null && !trusted(rel,current)) {
        conflicts.push({path:rel,code:'AGENT_TEMPLATE_LOCAL_CHANGES',current})
      }
      updates.push({rel,src,wanted,current})
    }
  }
  visit('')
  check(Object.hasOwn(files,'src/pangea_agent/__init__.py'),'AGENT_TEMPLATE_INCOMPLETE')
  const known = {...files}
  const keys = new Set(Object.keys(files).map(name => name.toLowerCase()))
  for (const rel of new Set([...Object.keys(old.files ?? {}), ...Object.keys(allowed)])) {
    if (Object.hasOwn(files,rel)) continue
    // Never retire a case alias of a live file on a Windows volume.
    check(!keys.has(rel.toLowerCase()))
    const current = hash(destination(work,rel))
    if (current === null) continue
    if (!trusted(rel,current)) conflicts.push({path:rel,code:'AGENT_TEMPLATE_LOCAL_CHANGES',current})
    known[rel] = current
    updates.push({rel,current,wanted:null})
  }
  const hasPythonCache = checkImports(work,known,'src',/\.(?:pyw?|pyc|pyo|pyd|so|pth|zip)$/i,conflicts)
  checkImports(work,known,'.opencode/plugins',/\.(?:[cm]?[jt]s|node)$/i,conflicts)
  const sha256 = digest(JSON.stringify(files))
  const after = JSON.stringify({version:1,sha256,files})+'\n'
  conflicts.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const revision = digest(JSON.stringify([source,home,base,pending && digest(pending),sha256,conflicts]))
  return {work,marker,base,journal,pending,files,updates,dirs,hasPythonCache,sha256,after,conflicts,revision}
}

// Only expose work-relative paths and a token bound to the actual bytes.
// Even the conflict list is recomputed, never used as caller-supplied paths.
export function preflightAgentTemplate(source, home) {
  const {conflicts,revision} = planTemplate(source, home)
  return {conflicts:conflicts.map(({path,code}) => ({path,code})),revision}
}

export function restoreAgentTemplate(source, home, review) {
  const {work,conflicts,revision} = planTemplate(source, home)
  check(review?.revision === revision && conflicts.length > 0,'AGENT_TEMPLATE_CHANGED')
  const root = join(home,'template-backups')
  const backupDir = join(root,randomUUID())
  const copies = join(backupDir,'files')
  const staged = []
  // Complete and verify every backup before touching even one file under work.
  try {
    if (!stat(root)) mkdirSync(root,{mode:0o700})
    check(stat(root).isDirectory())
    mkdirSync(backupDir,{mode:0o700})
    mkdirSync(copies,{mode:0o700})
    for (const {path,current} of conflicts) {
      const prior = read(destination(work,path))
      check(prior && digest(prior) === current,'AGENT_TEMPLATE_CHANGED')
      const target = destination(copies,path)
      mkdirSync(dirname(target),{recursive:true,mode:0o700})
      writeFileSync(target,prior,{flag:'wx',mode:0o600,flush:true})
      check(hash(target) === current,'AGENT_TEMPLATE_BACKUP_FAILED')
    }
    writeFileSync(join(backupDir,'manifest.json'), JSON.stringify({version:1,revision,conflicts},null,2),
      {flag:'wx',mode:0o600,flush:true})
  } catch (error) {
    if (error.message === 'AGENT_TEMPLATE_CHANGED') throw error
    throw new Error('AGENT_TEMPLATE_BACKUP_FAILED',{cause:error})
  }
  check(planTemplate(source,home).revision === revision,'AGENT_TEMPLATE_CHANGED')
  try {
    for (const {path,current} of conflicts) {
      const original = destination(work,path)
      const tmp = join(backupDir,'.original-'+randomUUID())
      check(hash(destination(copies,path)) === current && hash(original) === current,'AGENT_TEMPLATE_CHANGED')
      renameSync(original,tmp)
      staged.push({path,tmp})
      check(hash(tmp) === current,'AGENT_TEMPLATE_CHANGED')
    }
    // The normal installer remains the only writer of active template data.
    // Quarantined code never becomes a trusted hash in the update journal.
    const result = installAgentTemplate(source,home)
    for (const {tmp} of staged) {
      try { unlinkSync(tmp) } catch { /* The verified backup is already durable. */ }
    }
    return {...result,backupDir}
  } catch (error) {
    for (const {path,tmp} of staged.reverse()) {
      try {
        const original = destination(work,path)
        copyFileSync(tmp,original,constants.COPYFILE_EXCL)
        unlinkSync(tmp)
      } catch { /* Never overwrite a concurrent edit. Keep both originals in the backup. */ }
    }
    throw error
  }
}

export function installAgentTemplate(source, home) {
  const {work,marker,base,journal,pending,files,updates,dirs,hasPythonCache,sha256,after,conflicts} = planTemplate(source,home)
  if (conflicts.length) throw new Error(conflicts[0].code)
  for (const path of dirs) mkdirSync(path,{mode:0o700})
  // Stage outside work so a kill never leaves importable fragments there.
  function replace(dest, expected, write) {
    const tmp = join(home,'.seed-'+randomUUID())
    try {
      write(tmp)
      check(hash(dest) === expected,'AGENT_TEMPLATE_CHANGED')
      renameSync(tmp,dest)
    } finally {
      if (stat(tmp)) unlinkSync(tmp)
    }
  }
  const write = (path,data) => writeFileSync(path,data,{flag:'wx',mode:0o600,flush:true})
  const target = digest(after)
  let journalHash = pending && digest(pending)
  if (updates.length || (pending && target !== base)) {
    // Carry forward the actual preimages, including any partly applied third
    // version. A second crash during rollback must be recoverable too.
    const hashes = Object.fromEntries(Object.entries(files).map(([rel,sha])=>[rel,[sha]]))
    for (const {rel,current} of updates) {
      if (current !== null) (hashes[rel] ??= []).push(current)
    }
    const tx = {version:1,base,target,allowed:hashes}
    const data = JSON.stringify({tx,sha256:digest(JSON.stringify(tx))})
    replace(journal,journalHash,tmp=>write(tmp,data))
    journalHash = digest(data)
  }
  const undo = []
  try {
    for (const {rel,src,wanted,current} of updates) {
      const dest = destination(work,rel)
      const prior = read(dest)
      check((prior && digest(prior)) === current,'AGENT_TEMPLATE_CHANGED')
      if (wanted === null) unlinkSync(dest)
      else replace(dest,current,tmp=>{
        copyFileSync(src,tmp,constants.COPYFILE_EXCL | (process.platform === 'win32' ? 0 : constants.COPYFILE_FICLONE))
        check(hash(tmp) === wanted,'AGENT_TEMPLATE_CHANGED')
      })
      undo.push({rel,prior,wanted})
    }
    if (target !== base) replace(marker,base,tmp=>write(tmp,after))
  } catch (error) {
    // Revert an ordinary I/O failure immediately. If a file is locked or
    // was edited concurrently, leave its bytes and the journal for recovery.
    for (const {rel,prior,wanted} of undo.reverse()) {
      const dest = destination(work,rel)
      check(hash(dest) === wanted,'AGENT_TEMPLATE_CHANGED')
      if (prior === null) unlinkSync(dest)
      else replace(dest,wanted,tmp=>write(tmp,prior))
    }
    throw error
  }
  if (journalHash !== null) {
    check(hash(journal) === journalHash,'AGENT_TEMPLATE_CHANGED')
    unlinkSync(journal)
  }
  return {sha256,updated:updates.length,hasPythonCache}
}
