"""Create a new, isolated development kit. No updater, release signing, user profile or previous install is used."""
from pathlib import Path
import hashlib,json,sys,os,zipfile,shutil,subprocess,stat
base=Path.cwd()
kit=Path(os.environ['k'])
src=base/'build'
input=base/'original/resources'
out=base/'Pangea-B01'
deps=base/'deps'
D=out/'Runtime'
R=D/'resources'
app=R/'app'
M=app/'node_modules'
version='PANGEA-KB-20261228-B01'
def sha(data):return hashlib.sha256(data).hexdigest()
def read(f):return json.loads(f.read_text(encoding='utf-8-sig'))
def write(f,x):
 f.parent.mkdir(parents=True,exist_ok=True)
 with f.open('x',encoding='utf-8') as w:w.write(json.dumps(x,indent=2,ensure_ascii=False)+'\n')
def copy(f,dst):
 assert not f.is_symlink() and f.is_file() and not dst.exists(), (f,dst)
 dst.parent.mkdir(exist_ok=True,parents=True)
 shutil.copyfile(f,dst)
 if f.stat().st_mode & 0o100:dst.chmod(0o755)
def tree(f,dst,skip=()):
 for p in sorted(f.rglob('*')):
  path=p.relative_to(f)
  if path.parts[0] in skip:continue
  if not p.is_dir():copy(p,dst/path)
def expand(name,expected,target,find):
 z=deps/name
 assert sha(z.read_bytes())==expected
 with zipfile.ZipFile(z) as arc:
  for i in arc.infolist():
   rel=find(i.filename)
   if not rel or i.is_dir():continue
   assert '..' not in rel and not rel.startswith('/') and '\\' not in rel
   dest=target/rel
   dest.parent.mkdir(parents=True,exist_ok=True)
   with dest.open('xb') as w:w.write(arc.read(i))
 return expected
if __name__=='__main__':
 out.mkdir()
 tool=out/'Tools'
 freeze=read(kit/'试用目录/Pilot/payload.json')
 assert freeze['digest']=='3648537e7ab18e6921003df042494549c996678f07e6defc75f11d1d48c97a7f'
 trees=read(kit/'主线适配/trees.json')
 assert {k:v['resultTree'] for k,v in trees.items()}==dict(x.split() for x in Path('logs/trees.txt').read_text().splitlines())
 assert 'verified unmodified files 25075' in Path('logs/source-check').read_text()
 assert Path('logs/build.rc').read_text().strip()=='0'
 signature=read(base/'input/pangea-desktop-update.json')
 meta=read(input/'pangea-manifest.json')
 assert signature['components']==meta['components']
 assert meta['components']['pangea_agent']['commit']==read(src/'desktop/pangea.components.json')['pangeaAgent']['commit']
 versions={'id':version,'edition':'windows-x64-development','entry':'00-先读我.html','release':False,'autoUpdate':False,
   'learner':freeze['digest'],'trees':{k:{'base':v['base'],'tree':v['resultTree'],'patchSha256':v['sha256']} for k,v in trees.items()},
   'agent':meta['components']['pangea_agent']['commit'],'python':meta['components']['python'],'verifiedDependencyInput':signature['package'],
   'application':'1.0.4-kb.20261228.1','runtimeNode':'24.9.0','dsh':'0.1.1-rc.2','electron':'43.4.0','toolNode':'24.24.0','inputs':{}}
 for part in ['试用目录','开组助手']: tree(kit/part,out/'Kit'/part)
 electron='electron-v43.4.0-win32-x64.zip'
 versions['inputs'][electron]=expand(electron,'ef0709cfa719739acce73de6f9b684304baf38c6454376638a70d34a7cecffe0',D/'engine',lambda n:n if not n.startswith('locales/') or n in ['locales/zh-CN.pak','locales/zh-TW.pak','locales/en-US.pak'] else '')
 node='node-v24.24.0-win-x64.zip'
 versions['inputs'][node]=expand(node,'97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',tool,lambda n:n.split('/')[-1] if n in ['node-v24.24.0-win-x64/'+s for s in ['node.exe','LICENSE','README.md']] else '')
 for f in ['node.exe','LICENSE']:assert (tool/f).is_file()
 assert (D/'engine/resources/default_app.asar').is_file()
 tree(input/'pangea-python',R/'pangea-python')
 tree(input/'pangea-runtime',R/'pangea-runtime',('docs',))
 tree(input/'pangea-runtime/docs',R/'pangea-runtime/docs',('backend-evidence-contracts-20261117.md',))
 plugins=['dsh-pangea','dsh-pangea-companion','dsh-pangea-asset-catalog']
 packages=[p.name for p in (src/'desktop/packages').iterdir() if p.is_dir()]
 tree(input/'app/node_modules',M,plugins+packages)
 for name in packages:tree(src/'desktop/packages'/name,M/name)
 for name in plugins:tree(src/'plugin/plugins'/name,M/name,('tests','node_modules','.git'))
 dest=M/'dsh-pangea-companion/vendor/pangea-verify'
 for name in ['bin','src','skills','tools']:tree(src/'verify'/name,dest/name)
 for name in ['package.json','README.md']:copy(src/'verify'/name,dest/name)
 kitVerify=out/'Kit/试用目录/Pilot/app/node_modules/dsh-pangea-companion/vendor/pangea-verify'
 def digest_map(folder):return {str(p.relative_to(folder)):sha(p.read_bytes()) for p in folder.rglob('*') if p.is_file()}
 assert digest_map(kitVerify)==digest_map(dest),set(digest_map(kitVerify))^set(digest_map(dest))
 print('same frozen verify',len(digest_map(dest)))
 for name in ('knowledge-connection.js','team-knowledge.js','knowledge-service.js','knowledge-transport.js'):
  assert (M/'dsh-pangea-companion/src'/name).read_bytes()==(kitVerify.parents[1]/'src'/name).read_bytes()
 tree(src/'desktop/out',app/'out')
 for f in ['harness-node-entry.mjs','dsh-desktop.patch.yml','app-icon.png','splash.html','splash-logo-light.png','splash-logo-dark.png','dsh-loader.gif','dsh-loader-dark.gif','plugin-recovery.html','safe-mode.html','windows-menu.html','icon.png']:
  copy(src/'desktop/build'/f,app/'build'/f)
 copy(src/'desktop/LICENSE',out/'DESKTOP-LICENSE')
 for name in ['diagnose-acp-initialization.mjs','diagnose-packaged-acp.ps1','prepare-acp-probe.py']:copy(src/'desktop/scripts'/name,app/'scripts'/name)
 pkg=read(input/'app/package.json')
 assert pkg['dependencies']==read(src/'desktop/package.json')['dependencies']
 pkg.update(name='pangea-desktop-kb-b01',dshDesktopChannel='development',productName='PANGEA Desktop KB B01',version=versions['application'],main='./baseline.mjs')
 write(app/'package.json',pkg)
 for dependency,version in [('@deepseek-ai/dsh',versions['dsh']),('node',versions['runtimeNode'])]:
  assert read(M/dependency/'package.json')['version']==version
 versions['hostMain']=sha((app/'out/main/index.js').read_bytes())
 versions['clients']={name:sha((M/name/'lib/client.js').read_bytes()) for name in plugins}
 write(R/'pangea-manifest.json',{'schema_version':1,'product':{'name':pkg['productName'],'version':pkg['version']},'baseline':versions})
 write(out/'BASELINE.json',versions)
 print('Main',versions['hostMain'])
 print('runtime assembled',len(list(D.rglob('*'))))

