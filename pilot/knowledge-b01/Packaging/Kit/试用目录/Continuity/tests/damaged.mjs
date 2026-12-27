// Negative controls built only from the supplied demonstration library.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {join,resolve} from 'node:path'
import {appendFile,cp,mkdir,mkdtemp,readFile,readdir,rename,symlink,writeFile} from 'node:fs/promises'
import {pilot} from '../shared.mjs'
const cmd=promisify(execFile),base=resolve(pilot,'..')
const root=await mkdtemp('/private/tmp/kb-corrupt-')
const flags=['--permission','--allow-fs-read='+base,'--allow-fs-read='+root,'--allow-fs-write='+root]
const run=(...args)=>cmd(process.execPath,[...flags,join(base,'Continuity/recovery.mjs'),...args],
 {env:{HOME:root,PATH:'',TMPDIR:root},cwd:root,timeout:30000}).then(r=>JSON.parse(r.stdout))
const json=async file=>JSON.parse(await readFile(file))
const write=(file,data)=>writeFile(file,JSON.stringify(data))
const origin=join(pilot,'tour-library')
const {id:teamId}=await json(join(origin,'team.json'))
const rejected=[]
for(const kind of ['changed-body','missing-body','altered-inbox','interrupted-log','symlink','stale',
  'rollback','lost-submission','identity','unexpected','existing','live-lock']){
 const area=join(root,kind),path=join(area,'copy'),logs=join(area,'state'),config=join(area,'service.json')
 await mkdir(area)
 await cp(origin,path,{recursive:true})
 await mkdir(logs)
 await write(config,{schema:1,source:'copy',state:'state',teamId})
 const {planDigest}=await run('plan',config)
 const {releases}=await json(join(path,'catalog.json'))
 const item=join(path,'objects',releases[0].digest+'.json')
 const queue=join(path,'inbox',(await readdir(join(path,'inbox'))).filter(x=>x.endsWith('.json'))[0])
 const log=join(logs,'operations.jsonl')
 const dest=join(area,'incident')
 switch(kind){
  case 'changed-body':await write(item,{...await json(item),body:'unauthorized change'});break
  case 'missing-body':await rename(item,join(area,'held'));break
  case 'altered-inbox':await write(queue,{...await json(queue),updated:'2025-01-01T00:00:00.000Z'});break
  case 'interrupted-log':await appendFile(log,'{"broken"');break
  case 'symlink':await rename(item,join(area,'item'));await symlink(join(area,'item'),item);break
  case 'stale':await mkdir(join(path,'publishing.lock'));break
  case 'rollback':{
   const data={id:randomUUID(),member:'member0',role:'maintainer',target:releases.at(-1).digest,action:'revoke'}
   for(const state of ['requested','completed'])await appendFile(log,JSON.stringify({...data,state})+'\n')
   break
  }
  case 'lost-submission':{
   const target=(await json(queue)).id
   const data={id:randomUUID(),member:'author',role:'contributor',target,action:'submit'}
   for(const state of ['requested','completed'])await appendFile(log,JSON.stringify({...data,state})+'\n')
   await rename(queue,join(area,'lost'))
   break
  }
  case 'identity':await write(config,{schema:1,source:'copy',state:'state',teamId:randomUUID()});break
  case 'unexpected':await write(join(path,'unrecognised.json'),{});break
  case 'existing':await mkdir(dest);await write(join(dest,'prior'),{keep:true});break
  case 'live-lock':await mkdir(join(path,'publishing.lock'));await write(join(path,'publishing.lock/owner'),{});break
 }
 if(!['existing','stale'].includes(kind))await assert.rejects(run('plan',config))
 if(kind==='stale')assert.notEqual((await run('plan',config)).planDigest,planDigest)
 await assert.rejects(run('copy',config,planDigest,dest))
 if(kind==='existing')assert.deepEqual(await json(join(dest,'prior')),{keep:true})
 else assert(!(await readdir(area)).includes('incident'))
 rejected.push(kind)
}
console.log(JSON.stringify({rejected,passed:true}))
