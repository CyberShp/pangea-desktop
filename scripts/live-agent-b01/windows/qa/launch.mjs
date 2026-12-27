import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const app = path.join(root, 'win-unpacked')
const data = path.join(root, 'data')
const local = (...segments) => path.join(data,...segments)
const mode = process.argv[2]
const id = 'LV-20261228-B01'
const file = p => path.join(root,p)
const win = process.platform === 'win32'
const read = p => JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,''))
function requireDirectory(p, make = false) {
  if (make && !fs.existsSync(p)) fs.mkdirSync(p,{mode:0o700})
  const stat = fs.lstatSync(p,{throwIfNoEntry:false})
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(p,fs.realpathSync(p)))) throw Error('Unexpected redirect or non-directory: '+p)
  if (!stat && make) throw Error('Directory missing: '+p)
}
const buffer=Buffer.allocUnsafe(256*1024)
function hash(p) {
  const fd = fs.openSync(p,'r')
  const h = createHash('sha256')
  try {
    let n
    while ((n=fs.readSync(fd,buffer,0,buffer.length,null)) > 0) h.update(buffer.subarray(0,n))
    return h.digest('hex')
  } finally { fs.closeSync(fd) }
}
function verify() {
  assert(mode==='check'||mode==='desktop','Use 01-Check.cmd or 02-Desktop.cmd')
  assert(!win || (path.isAbsolute(root) && /^[a-z]:\\/i.test(root) && root.length<=50 && !root.includes(';')), 'Extract to a short local path such as D:\\QA\\B01')
  if (win) assert(!path.relative(process.execPath,path.join(app,'resources/app/node_modules/node/bin/node.exe')),'Use the bundled Node.js')
  requireDirectory(app)
  for (const name of ['.pangea-switch','versions']) assert(!fs.lstatSync(path.join(app,name),{throwIfNoEntry:false}),'Managed installs are unsupported')
  for (const name of ['launch-root','local-skills','launch-root/pangea-data']) requireDirectory(path.join(app,name))
  const manifest = read(file('integrity.json'))
  assert.equal(manifest.id,id)
  assert(Object.keys(manifest.files).length>=25102)
  console.log(id,mode==='check'?'Checking all shipped files...':'Checking runtime components...')
  let count = 0
  for (const [name, expected] of Object.entries(manifest.files)) {
    if (mode==='desktop' && !expected.critical) continue
    assert(!name.includes('\\') && !name.includes(':') && !name.startsWith('/') && !name.split('/').includes('..'))
    const p=file(name)
    const stat=fs.lstatSync(p)
    if (!stat.isFile() || stat.size!==expected.size || path.relative(p,fs.realpathSync(p)) || hash(p)!==expected.sha256)
      throw Error('Integrity check failed: '+name)
    count++
  }
  assert(count>=100,'Incomplete runtime verification')
  assert.equal(read(file('BASELINE.json')).id,id)
  assert.equal(read(path.join(app,'resources/update/pangea-update.json')).enabled,false)
  return count
}
function sandbox() {
  for (const d of ['', 'profile','profile/logs','profile/session','profile/crashes','profile/harness','temp','home','roaming','local','cache','codex','tools','reports']) requireDirectory(local(d),true)
  const env = {}
  for (const key of ['SystemRoot','WINDIR','COMSPEC','PATHEXT','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS','OS','COMPUTERNAME','USERNAME','USERDOMAIN','LANG','TZ','ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData','CommonProgramFiles','PUBLIC']) {
    if (process.env[key]) env[key]=process.env[key]
  }
  const bin=path.join(app,'resources/app/node_modules/node/bin')
  const sys=env.SystemRoot||env.WINDIR
  const search=win?[path.join(sys,'System32'),sys,path.join(sys,'System32/Wbem'),path.join(sys,'System32/WindowsPowerShell/v1.0'),bin,local('tools')]:[path.dirname(process.execPath),'/usr/bin','/bin']
  return {...env,PATH:search.join(path.delimiter),HOME:local('home'),USERPROFILE:local('home'),
    APPDATA:local('roaming'),LOCALAPPDATA:local('local'),TMP:local('temp'),TEMP:local('temp'),TMPDIR:local('temp'),
    PANGEA_USER_DATA_DIR:local('profile'),DSH_HOME:local('profile/harness'),PANGEA_B01:id,
    PANGEA_CASE_SEMANTIC_CACHE:local('cache'),CODEX_HOME:local('codex'),PYTHONNOUSERSITE:'1'}
}
function policy(env) {
  const p=local('approved.json')
  if (!fs.existsSync(p)) return
  assert(fs.lstatSync(p).isFile() && fs.statSync(p).size<=65536 && !path.relative(p,fs.realpathSync(p)),'Invalid approved.json')
  const settings=read(p)
  assert(settings && typeof settings==='object' && !Array.isArray(settings))
  assert(Object.keys(settings).every(k=>['readGrants','semanticCli','semanticModel','modelBin'].includes(k)), 'Unknown key in approved.json')
  if (settings.modelBin) {
    assert(path.isAbsolute(settings.modelBin) && !settings.modelBin.includes(';') && fs.statSync(settings.modelBin).isDirectory(),'Expected absolute modelBin directory')
    env.PATH+=path.delimiter+settings.modelBin
  }
  if (settings.readGrants) {
    assert(Array.isArray(settings.readGrants) && settings.readGrants.every(g=>
      /^[0-9a-f]{64}$/.test(g.skillDigest) && g.target==='host' && Array.isArray(g.objectScope) && g.objectScope.length && g.objectScope.every(s=>typeof s==='string'&&s.trim()&&s!=='all') &&
      Number.isInteger(g.port) && g.port>=1 && g.port<=65535 && [g.environmentId,g.user,g.host,g.version,g.domain].every(s=>typeof s==='string' && s.trim())), 'Expected scoped, reviewed host grants')
    env.PANGEA_LIVE_READ_GRANTS=JSON.stringify(settings.readGrants)
  }
  if (settings.semanticCli || settings.semanticModel) {
    assert(settings.readGrants?.length && typeof settings.semanticModel==='string' && /^[\w][\w.-]{0,95}$/.test(settings.semanticModel)
      && path.isAbsolute(settings.semanticCli) && /\.exe$/i.test(settings.semanticCli) && fs.statSync(settings.semanticCli).isFile(), 'Incomplete semantic model approval')
    env.PANGEA_CASE_SEMANTIC_CLI=settings.semanticCli
    env.PANGEA_CASE_SEMANTIC_MODEL=settings.semanticModel
  }
  console.log('Local deployment settings in use. Host grants:',settings.readGrants?.length||0,'Semantic model:',Boolean(settings.semanticModel))
}
function main(){
  const count=verify()
  const env=sandbox()
  const report=spawnSync(process.execPath,[file('qa/self-check.mjs'),app],{env,cwd:data,encoding:'utf8',timeout:120000,windowsHide:true})
  if (report.error || report.status!==0) throw Error('Offline test failed. '+(report.error?.message||report.stderr||report.status))
  const r=JSON.parse(report.stdout)
  assert(r.status==='PASS' && r.gateway==='vendor/probe_readonly' && r.prewarms===8 && r.cache_hits===16 && r.verified_first_reads===16 && r.state_changes===8,'Unexpected self-test results')
  const result={baseline:id,time:new Date().toISOString(),checked_files:count,mode,offline:r}
  const saved=local('reports','check-'+Date.now()+'-'+process.pid+'.json')
  fs.writeFileSync(saved,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600})
  console.log(JSON.stringify(result,null,2))
  console.log('PASS - offline simulation only. Report:',saved)
  if (mode==='check') return
  assert(win && process.arch==='x64','The desktop launcher requires Windows x64')
  policy(env)
  console.log('Starting isolated Desktop. Only use an approved lab account and a test device.')
  const child=spawnSync(path.join(app,'PANGEA Desktop.exe'),['--user-data-dir='+env.PANGEA_USER_DATA_DIR,'--disable-background-networking','--disable-component-update'],{env,cwd:app,stdio:'inherit'})
  if (child.error || child.status!==0) throw Error('Desktop failed: '+(child.error?.message||child.status))
}
try { main() } catch(e) { console.error('B01 STOP:', e.message); process.exitCode=1 }

