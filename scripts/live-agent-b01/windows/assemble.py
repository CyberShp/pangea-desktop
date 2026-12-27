"""Assemble LV-20261228-B01 on a clean extraction of Windows 3.0.41 in a private build directory."""
import json, shutil, hashlib, subprocess, difflib
from pathlib import Path
import sys,zipfile,stat
if not __debug__ or len(sys.argv)!=3:raise SystemExit("Usage: python3 windows/assemble.py <original 3.0.41 portable.zip> <new-build-dir>")
here=Path(__file__).resolve().parent
src=here.parent
stable=Path(sys.argv[1]).resolve(strict=True)
assert stable.name=='pangea-desktop-3.0.41-windows-x64-portable.zip'
assert hashlib.sha256(stable.read_bytes()).hexdigest()=='709b93ac3c5f566ceec7f3d169be1589ea0e400ba6bce48e382420f418097504'
base=Path(sys.argv[2]).resolve()
base.mkdir(mode=0o700,exist_ok=False)
(base/'logs').mkdir()
with zipfile.ZipFile(stable) as z:
 assert all('..' not in i.filename.split('/') and ':' not in i.filename and chr(92) not in i.filename and not i.filename.startswith('/') and not stat.S_ISLNK(i.external_attr>>16) for i in z.infolist())
 z.extractall(base/'work/B01/win-unpacked')
build = base/'work/B01'
win = build/'win-unpacked'
assert win.is_dir() and not win.is_symlink() and win.resolve()==win
app = win/'resources/app'
modules = app/'node_modules'
plugin = modules/'dsh-pangea-companion'
verify = plugin/'vendor/pangea-verify'
acp = modules/'@deepseek-ai/dsh-subagent-acp'
update = win/'resources/update'
def obj(f):return json.loads(f.read_text(encoding='utf-8-sig'))
def sha(f):return hashlib.sha256(f.read_bytes()).hexdigest()
def save(f,data):f.write_bytes((json.dumps(data,ensure_ascii=False,indent=2)+'\n').encode())
def rel(f):return f.relative_to(win).as_posix()
m=obj(win/'resources/pangea-manifest.json')
assert m['product']['version']=='3.0.41'
pins={k:v['commit'] for k,v in m['components'].items() if 'commit' in v}
assert pins=={'desktop':'1a05015cb82f7332df24796ee30581dbef468e55','dsh_pangea':'88add0a4849f4db806f4865f177fcb5155200638','pangea_agent':'5c09d8a2a14ac84d0040a533cfc78381eda2862d','pangea_verify':'c28e8c4c1f7780641e22395e40af70181045b8c1'}
assert sha(stable)=='709b93ac3c5f566ceec7f3d169be1589ea0e400ba6bce48e382420f418097504'
records=obj(update/'pangea-package-manifest.json')['files']
original={f['path']:f['sha256'] for f in records}
assert len(original)==25075 and all(sha(win/file)==h for file,h in original.items())
assert not any((win/name).exists() for name in ['launch-root','.pangea-switch','versions','local-skills'])
for meta in ['pangea-package-manifest.json','pangea-package-manifest.json.sig']:
 assert not (base/'logs'/meta).exists()
 shutil.move(update/meta,base/'logs'/meta)
config=obj(update/'pangea-update.json')
config['enabled']=False
save(update/'pangea-update.json',config)
for group in obj(src/'patches/files.json'):
 r=group['repository']
 for n,h in group['files'].items():
  f=src/'source'/r/n
  assert sha(f)==h
  if r=='plugin' and not n.endswith('lib/client.js'):
   target=modules/n.removeprefix('plugins/')
  elif r=='verify' and n=='src/harness.js':target=verify/n
  else:continue
  target.parent.mkdir(parents=True,exist_ok=True)
  shutil.copyfile(f,target)
  assert sha(target)==h
# Use the host-specific 3.0.41 build-client and topology modules, not the earlier prebuilt bundle.
subprocess.run(['node','scripts/build-client.mjs'],cwd=plugin,check=True)
assert obj(acp/'package.json')['version']==obj(src/'reference/dsh-subagent-acp/package.json')['version']
old=(acp/'lib/index.js').read_bytes().replace(b'\r\n',b'\n')
assert hashlib.sha1(b'blob '+str(len(old)).encode()+b'\0'+old).hexdigest()=='febac108325ead7048f9d9ed5d0a874c3eff6552'
shutil.copyfile(src/'reference/dsh-subagent-acp/lib/index.js',acp/'lib/index.js')
# Test distribution only. Require the adjacent, separate data directory even for direct EXE launches.
p=app/'out/main/index.js'
js=before=p.read_text(encoding='utf-8')
def replace(a,b):
 global js
 assert js.count(a)==1,a
 js=js.replace(a,b)
def substitute(start,end,code,where=0):
 a=js.index(start,where)
 b=js.index(end,a)
 replace(js[a:b],code+'\n')
substitute('async function resolveShellEnvironmentAsync() {','function withoutUndecodableValues(', 'async function resolveShellEnvironmentAsync() { return { ...process.env }; }')
substitute('  async start() {','  async stop() {','  async start() { return this.snapshot(); }',js.index('class LanMobileBridge'))
substitute('  async toggleTunnel(enable) {','  snapshot() {','  async toggleTunnel() { return this.snapshot(); }',js.index('class LanMobileBridge'))
substitute('async function showMobilePairing() {','function allowPortableLaunch()', 'async function showMobilePairing() { return; }')
assert '$PROFILE' not in js and 'this.server?.listen(this.options.port' not in js
replace('function configureAppIdentity() {','''function configureAppIdentity() {
  const isolatedProfile = resolve(process.resourcesPath, "..", "..", "data", "profile");
  if (process.env.PANGEA_B01 !== "LV-20261228-B01" || !process.env.PANGEA_USER_DATA_DIR || relative(process.env.PANGEA_USER_DATA_DIR, isolatedProfile) !== '') {
    dialog.showErrorBox("PANGEA B01", "请使用隔离验收包根目录下的 02-Desktop.cmd 启动。");
    app.exit(1);
    throw new Error("B01 isolated launcher required");
  }
  app.setAppLogsPath(join(isolatedProfile, "logs"));
  app.setPath("sessionData", join(isolatedProfile, "session"));
  app.setPath("crashDumps", join(isolatedProfile, "crashes"));''')
replace('    app.setName("PANGEA Desktop");','    app.setName("PANGEA Desktop B01 QA");')
p.write_bytes(js.encode('utf8'))
(base/'logs/desktop-isolation.diff').write_text(''.join(difflib.unified_diff(before.splitlines(True),js.splitlines(True),'3.0.41/main/index.js','B01/main/index.js')),encoding='utf-8')
for f in [p,acp/'lib/index.js',plugin/'lib/client.js',plugin/'src/index.js',verify/'src/harness.js']:
 subprocess.run(['node','--check',f],check=True)
after={rel(f):sha(f) for f in sorted(win.rglob('*')) if f.is_file()}
assert not (set(original)-set(after))
changes={n:{'from_sha256':original.get(n),'sha256':h} for n,h in after.items() if original.get(n)!=h}
assert rel(plugin/'lib/client.js') in changes
assert all(n.startswith(('resources/app/node_modules/dsh-pangea-companion/','resources/app/node_modules/@deepseek-ai/dsh-subagent-acp/lib/index.js','resources/app/out/main/index.js','resources/update/pangea-update.json')) for n in changes)
for n in ('PANGEA Desktop.exe','resources/app/node_modules/node/bin/node.exe','resources/pangea-manifest.json'):
 assert after[n]==original[n]
save(build/'BASELINE.json',{'id':'LV-20261228-B01','purpose':'isolated-qa-only','signed_release':False,'base_version':'3.0.41','base_asset':stable.name,'base_sha256':sha(stable),'base_commits':pins,'base_manifest_files_checked':len(original),'changes':changes,'excluded_base_metadata':['resources/update/pangea-package-manifest.json','resources/update/pangea-package-manifest.json.sig'],'mobile_enabled':False,'updates_enabled':False,'load_powershell_profile':False})
print('Windows base and overlay',len(after),len(changes),sha(plugin/'lib/client.js'))

assert obj(build/'BASELINE.json')==obj(here/'BASELINE.json')
for n in ['01-Check.cmd','02-Desktop.cmd','00-先读我.md','生命周期与内网验收.md']:shutil.copyfile(here/n,build/n)
for n in ['验收矩阵.csv','逐次记录.csv']:shutil.copyfile(src/n,build/n)
shutil.copytree(here/'qa',build/'qa')
import hashlib,json,sys,re
from pathlib import Path
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
w=build
m=json.loads((w/'BASELINE.json').read_text())
assert not (w/'data').exists() and not (w/'win-unpacked/launch-root').exists()
files={}
for p in sorted(w.rglob('*')):
 assert not p.is_symlink()
 if not p.is_file() or p.name=='integrity.json' and p.parent==w:continue
 n=p.relative_to(w).as_posix()
 assert not any(t in n for t in [':','\\','/.git/','/.DS_Store','/.gateway.json','/launch-root/','/data/profile/'])
 assert all(not x.endswith((' ','.')) and not re.fullmatch(r'(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?',x,re.I) for x in n.split('/'))
 critical=(not n.startswith('win-unpacked/') or n.startswith(('win-unpacked/resources/app/node_modules/dsh-pangea-companion/','win-unpacked/resources/app/node_modules/@deepseek-ai/dsh-subagent-acp/', 'win-unpacked/resources/app/out/')) or n in ['win-unpacked/resources/update/pangea-update.json','win-unpacked/resources/pangea-manifest.json','win-unpacked/resources/app/package.json','win-unpacked/resources/app/node_modules/node/bin/node.exe','win-unpacked/PANGEA Desktop.exe'])
 files[n]={'size':p.stat().st_size,'sha256':sha(p),'critical':critical}
for k,v in m['changes'].items():
 info=files['win-unpacked/'+k]
 assert info['critical'] and info['sha256']==v['sha256']
assert len(files)==len(set(n.lower() for n in files))
assert max(map(len,files))<=200
assert len([k for k in files if k.startswith('win-unpacked/')])==25102
(w/'integrity.json').write_bytes(json.dumps({'id':m['id'],'files':files},ensure_ascii=False,separators=(',',':')).encode())
print('total',len(files),'startup',sum(x['critical'] for x in files.values()),'longest',max(map(len,files)))
assert sha(w/'integrity.json')=='aaf89e3044490ec32f64a9a65293462d48e0d1a04abdeac72408d420f72315bb'
print('PASS - identical contents to the QA distribution')
