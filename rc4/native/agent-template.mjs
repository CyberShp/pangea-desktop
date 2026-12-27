import { createHash, randomUUID } from 'node:crypto'
import {
  constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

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
function previous(bytes) {
  if (bytes === null) return {}
  if (bytes.toString() === 'pangea-agent 5c09d8a\n') return {legacy:true}
  let value
  try { value = JSON.parse(bytes) } catch {}
  check(value?.version === 1 && value.files && typeof value.files === 'object' &&
    !Array.isArray(value.files) && digest(JSON.stringify(value.files)) === value.sha256,
    'AGENT_TEMPLATE_MARKER')
  return {files:value.files}
}

// Reject unshipped modules in the two code directories. OpenCode's generated
// package files and node_modules are outside these directories.
function checkImports(work, files, sub, executable) {
  const dir = join(work,sub)
  if (!stat(dir)) return false
  check(stat(dir).isDirectory())
  let hasCache = false
  for (const item of readdirSync(dir,{withFileTypes:true})) {
    const rel = sub + '/' + item.name
    check(!item.isSymbolicLink())
    if (item.isDirectory()) {
      if (item.name === '__pycache__' || checkImports(work,files,rel,executable)) hasCache = true
    } else if (executable.test(item.name)) {
      check(Object.hasOwn(files,rel),'AGENT_TEMPLATE_UNMANAGED_CODE')
    }
  }
  return hasCache
}

// Called under the instance lock and before loading any service. Only the
// installed tree supplies paths and bytes. An interrupted copy can leave a
// mixture of previous and new hashes, both accepted until the marker commits.
export function installAgentTemplate(source, home) {
  const work = join(home,'work')
  const marker = join(home,'.seeded')
  check(stat(home)?.isDirectory() && stat(work)?.isDirectory() && stat(source)?.isDirectory())
  const before = read(marker)
  const old = previous(before)
  const files = Object.create(null)
  const updates = []
  const dirs = []
  function visit(sub) {
    const root = join(source,sub)
    for (const name of readdirSync(root).sort()) {
      check(!/[\\:]/.test(name))
      const rel = sub ? sub+'/'+name : name
      check(!['pangea-data','.git','.env','node_modules'].includes(name.toLowerCase()))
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
      const managed = rel === 'pyproject.toml' || (
        /^(?:src|schemas|docs|\.agents|\.opencode)\//.test(rel) &&
        !/^\.opencode\/package(?:-lock)?\.json$/.test(rel))
      if (!managed && stat(dest)) continue
      const wanted = digest(readFileSync(src))
      if (managed) files[rel] = wanted
      const current = hash(dest)
      if (current === wanted) continue
      const trusted = old.legacy ? legacy.get(rel)?.includes(current) : old.files?.[rel] === current
      check(current === null || trusted,'AGENT_TEMPLATE_LOCAL_CHANGES')
      updates.push({src,dest,wanted,current})
    }
  }
  visit('')
  check(Object.hasOwn(files,'src/pangea_agent/__init__.py'),'AGENT_TEMPLATE_INCOMPLETE')
  const hasPythonCache = checkImports(work,files,'src',/\.(?:pyw?|pyc|pyo|pyd|so|pth|zip)$/i)
  checkImports(work,files,'.opencode/plugins',/\.(?:[cm]?[jt]s|node)$/i)
  const sha256 = digest(JSON.stringify(files))
  const after = JSON.stringify({version:1,sha256,files})+'\n'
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
  for (const {src,dest,wanted,current} of updates) {
    replace(dest,current,tmp=>{
      copyFileSync(src,tmp,constants.COPYFILE_EXCL | (process.platform === 'win32' ? 0 : constants.COPYFILE_FICLONE))
      check(hash(tmp) === wanted,'AGENT_TEMPLATE_CHANGED')
    })
  }
  if (before?.toString() !== after) {
    replace(marker,before && digest(before),tmp=>writeFileSync(tmp,after,{flag:'wx',mode:0o600,flush:true}))
  }
  return {sha256,updated:updates.length,hasPythonCache}
}
