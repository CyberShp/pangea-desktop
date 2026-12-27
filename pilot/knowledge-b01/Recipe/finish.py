from assemble import *
import re,unicodedata,sys
from html.parser import HTMLParser
from urllib.parse import unquote
def put(path,text,crlf=False):
 path.parent.mkdir(parents=True,exist_ok=True)
 path.write_bytes((text.replace('\n','\r\n') if crlf else text).encode())
def guide(where,full):
 pages=['入门','协作','阅读','桌面','学习','许可','开组','向导说明','运维','恢复']
 path=where/'Kit/使用手册'
 path.mkdir(exist_ok=True)
 for name in pages:shutil.copyfile(kit/'使用手册'/(name+'.html'),path/(name+'.html'))
 for deep in (False,True):
  k='' if deep else 'Kit/'
  root='../' if deep else ''
  text=Path('guide.html').read_text()
  text=re.sub('@@FULL@@(.*?)@@END@@',lambda m:m[1] if full else '',text,flags=re.S)
  text=text.replace('@@K@@',k).replace('@@R@@',root).replace('@@TITLE@@','内网测试，从单机开始' if full else '成员工作台，从演练开始')
  if not full:text=text.replace('id="proof"','id="proof"').replace('<section id="library">','<section id="library"><span id="learning"></span>')
  text=text.replace('@@MANUALS@@','\n'.join('<a href="'+k+'使用手册/'+p+'.html">'+p+'</a>' for p in pages))
  assert '@@' not in text
  put(where/('Kit/00-试用与验收.html' if deep else '00-先读我.html'),text)
 # Do not load a machine-installed copy first. This affects this shell and its children only.
 if full:
  put(where/'07-开组命令行.cmd',r'''@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "NODE_OPTIONS="
set "NODE_PATH="
set "PATH=%~dp0Tools;%PATH%"
cd /d "%~dp0Kit" || exit /b 1
echo B01 - Admin console. Run the commands from the offline wizard here.
echo No service has been started.
"%SystemRoot%\System32\cmd.exe" /d /k
exit /b %errorlevel%
''',True)
 for key,action in [('00-校验基线','check'),('01-三人协作演练','tour'),('02-单机Desktop','local'),('03-接入测试组','join'),('04-团队Desktop','team'),('05-团队工作台','web'),('06-核对接入','seat')]:
  if not full and action in ['team','local']:continue
  call='"%~dp0Tools\\node.exe" "%~dp0Tools\\'+('check.mjs"' if action=='check' else 'start.mjs" '+action)
  command=r'''@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "NODE_OPTIONS="
set "NODE_PATH="
set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0" || exit /b 1
'''+call+'\n'+r'''if errorlevel 1 (
  echo PANGEA B01 - check failed. See 00-*.html and verify the original ZIP.
  pause
  exit /b 1
)
'''+('pause\n' if action in ['join','seat','check'] else '')+'exit /b 0\n'
  put(where/(key+'.cmd'),command,True)
 for name in ['start.mjs','check.mjs']:shutil.copyfile(name,where/'Tools'/name)
class Links(HTMLParser):
 def __init__(self,page):
  super().__init__();self.page=page;self.count=0
 def handle_starttag(self,tag,attrs):
  for key,value in attrs:
   if key in ('href','src') and value and not value.startswith(('data:','#')):
    link,_,anchor=unquote(value).partition('#')
    target=(self.page.parent/link)
    assert target.is_file(),(self.page,value)
    if anchor and target.suffix=='.html':assert 'id="'+anchor+'"' in target.read_text() or anchor.startswith('page'), (target,anchor)
    self.count+=1
def checklinks(where):
 (where/"SHA256SUMS").touch(exist_ok=True)
 total=0
 for p in [where/'00-先读我.html',where/'Kit/00-试用与验收.html',where/'Kit/开组助手/向导.html',*list((where/'Kit/使用手册').glob('*.html'))]:
  a=Links(p);a.feed(p.read_text());total+=a.count
 print(where.name,'links',total)
def archive(where,dest):
 seen=set();lines=[];items=[]
 for p in sorted(where.rglob('*')):
  assert not p.is_symlink(),p
  if p.is_dir():continue
  path=unicodedata.normalize('NFC',p.relative_to(where).as_posix())
  if path=='SHA256SUMS':continue
  assert path.casefold() not in seen and all(not re.match(r'^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)',x,re.I) and not re.search(r'[<>:"\\|?*\x00-\x1F]|[. ]$',x) for x in path.split('/')),path
  assert not any(t in path.split('/') for t in ['.DS_Store','.git','.env','.ssh','__pycache__','launch-root','userdata','Thumbs.db','.pangea-switch']),path
  assert not p.name.lower().endswith(('.pfx','.key','.jks','.p12','.crt','id_rsa')),path
  seen.add(path.casefold())
  data=p.read_bytes()
  if p.suffix.lower() in ('.js','.mjs','.ts','.json','.yaml','.ps1','.yml','.txt','.md','.py','.log','.html','.cmd','.pem','.conf','.xml','.csv','.patch'):
   for needle in [b'/Volumes/Media/',b'/Users/',b'-----BEGIN OPENSSH PRIVATE KEY-----',b'-----BEGIN EC PRIVATE KEY-----',b'-----BEGIN PRIVATE KEY-----',b'-----BEGIN RSA PRIVATE KEY-----']:
    if needle in data:
     print('Review match',path,needle)
     if not ('ssh2' in path or 'node_modules' in path and (needle.startswith(b'-----') and not re.search(rb'-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9/+]{45,}',data))):raise ValueError(path)
  lines.append(sha(data)+'  '+path+'\n')
  items.append((path,p))
 put(where/'SHA256SUMS',''.join(lines))
 items.append(('SHA256SUMS',where/'SHA256SUMS'))
 print('archive',where.name,len(items),max(len(i[0])+1+len(where.name) for i in items),'paths')
 dest.parent.mkdir(parents=True,exist_ok=True)
 with zipfile.ZipFile(dest,'x',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as z:
  for path,p in items:
   zi=zipfile.ZipInfo(where.name+'/'+path,(2026,12,28,2,10,0))
   zi.create_system=3
   zi.external_attr=(stat.S_IFREG | (0o755 if path.endswith(('.command','.sh','.exe')) else 0o644))<<16
   z.writestr(zi,p.read_bytes(),compress_type=zipfile.ZIP_DEFLATED,compresslevel=6)
 print(dest.name,dest.stat().st_size,sha(dest.read_bytes()))
if __name__=='__main__':
 lite=base/'KB-Workbench-B01'
 if not lite.exists():
  lite.mkdir()
  tree(out/'Kit',lite/'Kit',('使用手册','00-试用与验收.html'))
  tree(out/'Tools',lite/'Tools',('workspace.mjs',))
  copy(out/'DESKTOP-LICENSE',lite/'DESKTOP-LICENSE')
  meta=read(out/'BASELINE.json')
  meta['edition']='workbench-win-x64'
  write(lite/'BASELINE.json',meta)
 guide(lite,False)
 checklinks(lite)
 z=out/'分发/KB-Workbench-B01-win-x64.zip'
 if not z.exists():archive(lite,z)
 guide(out,True)
 checklinks(out)
 print('ready')
 if '--all' in sys.argv:archive(out,base/'final'/(version+'-win-x64.zip'))

