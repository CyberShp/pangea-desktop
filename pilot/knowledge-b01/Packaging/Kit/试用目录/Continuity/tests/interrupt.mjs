// Local test child. Hold the response at an actual filesystem boundary until the parent kills this dedicated service.
import fs from 'node:fs/promises'
import {syncBuiltinESMExports} from 'node:module'
import {relative} from 'node:path'
const source=process.env.TRIAL_DIR,mode=process.env.POINT
if(!source?.startsWith('/private/tmp/kb-interruption-'))throw Error('isolated test only')
const rename=fs.rename
const append=fs.appendFile
const notify=async tag=>{
 if(tag!==mode)return
 process.stdout.write('HOLD '+tag+'\n')
 await new Promise(()=>{})
}
fs.rename=async function(from,to){
 const name=relative(source,to)
 if(name.startsWith('inbox/'))await notify('before-inbox')
 if(name==='catalog.json')await notify('before-catalog')
 const out=await rename(from,to)
 if(name.startsWith('inbox/'))await notify('after-inbox')
 if(name==='catalog.json')await notify('after-catalog')
 return out
}
fs.appendFile=async function(to,bytes,options){
 const out=await append(to,bytes,options)
 if(to.endsWith('/operations.jsonl')){
   const event=JSON.parse(bytes)
   if(event.state==='completed')await notify('after-log')
   if(event.action==='revoke'&&event.state==='requested')await notify('pending-revocation')
 }
 return out
}
syncBuiltinESMExports()
