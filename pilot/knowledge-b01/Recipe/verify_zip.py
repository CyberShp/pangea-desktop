from pathlib import Path
import io,sys,struct,zipfile,json,hashlib,re,os
from finish import checklinks
def verify(zip_path,folder,kind):
 with zipfile.ZipFile(zip_path) as z:
  names=z.namelist()
  assert len(set(n.casefold() for n in names))==len(names)
  top=names[0].split('/')[0]+'/'
  assert all(name.startswith(top) and '..' not in name.split('/') and '\\' not in name and not name.startswith('/') for name in names)
  assert not any('pangea-update.json' in x or 'pangea-package-manifest' in x or '.git/' in x or '.pangea-switch/' in x for x in names)
  lines=z.read(top+'SHA256SUMS').decode().splitlines()
  wanted={top+row[66:]:row[:64] for row in lines}
  assert set(names)==set(wanted)|{top+'SHA256SUMS'} and len(wanted)==len(lines)
  pe={};checked=0;big=0;disk=0;filetotal=0
  folder.mkdir(exist_ok=False)
  for info in z.infolist():
   data=z.read(info)
   name=info.filename
   assert not info.is_dir() and not info.flag_bits&1
   if not name.isascii():assert info.flag_bits&2048
   disk+=len(data)
   if name!=top+'SHA256SUMS':assert hashlib.sha256(data).hexdigest()==wanted[name],name
   if data.startswith(b'MZ') and len(data)>64:
    idx=struct.unpack_from('<I',data,60)[0]
    if data[idx:idx+4]==b'PE\0\0':pe[name[len(top):]]=hex(struct.unpack_from('<H',data,idx+4)[0])
   f=folder/name
   f.parent.mkdir(parents=True,exist_ok=True)
   with f.open('xb') as w:w.write(data)
   checked+=1
   if name.endswith('/Kit/试用目录/Pilot/payload.json'):filetotal=len(json.loads(data)['files'])
  full=kind=='full'
  native=['Tools/node.exe']+(['Runtime/engine/electron.exe','Runtime/resources/pangea-python/python.exe','Runtime/resources/app/node_modules/node/bin/node.exe','Runtime/resources/pangea-python/python312.dll'] if full else [])
  assert all(pe[n]=='0x8664' for n in native)
  app=folder/top
  checklinks(app)
  assert filetotal==255
  if full:
   assert not (app/'Runtime/resources/app/launch-root').exists()
   assert (app/'Runtime/engine/resources/default_app.asar').is_file()
   optional=app/'分发/KB-Workbench-B01-win-x64.zip'
   more=verify(optional,folder/'成员单独解压','lite')
  else:more=None
  stat={'sha256':hashlib.sha256(zip_path.read_bytes()).hexdigest(),'bytes':zip_path.stat().st_size,'expandedBytes':disk,'files':checked,'checked':len(wanted),'components':filetotal,'maxPath':max(map(len,names)),'PE':len(pe),'x64':native,'windowsNativeRun':False,'links':True}
  if more:stat['member']=more
  print(kind,stat)
  return stat
if __name__=='__main__':
 p=Path(sys.argv[1]); out=Path(sys.argv[2]); st=verify(p,out,'full')
 Path(sys.argv[3]).write_text(json.dumps(st,ensure_ascii=False,indent=2)+'\n')

