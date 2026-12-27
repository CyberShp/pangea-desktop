// Opt-in receipt for the existing Continuity collector. No uploads, no
// per-reader tracking, no "last read" records. A receipt grants no authority.
import {absolute,ensure,bytes,sha,isDigest} from '../Continuity/shared.mjs'
const fmt=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const fingerprint=items=>sha(JSON.stringify(items))
export async function checkIn({file,teamId,roster,read}){
  const content=await bytes(absolute(file),16384)
  const {checksum,...r}=JSON.parse(content)
  ensure(checksum===fingerprint(r)&&r.schema==='pangea.team-rollout/1'&&fmt.test(r.id)&&
    isDigest(r.roster)&&isDigest(r.digest)&&r.teamId===teamId&&Number.isSafeInteger(r.sequence)&&r.sequence>0&&
    r.created===new Date(r.created).toISOString()&&Date.parse(r.created)<=Date.now()+300000,'接入核对文件不匹配')
  const match=async()=>sha(await bytes(roster))===r.roster&&(await bytes(file,16384)).equals(content)
  const current=await read({digest:r.digest})
  const guide=await read.current(r.digest)
  ensure(guide&&current.state==='current'&&current.sequence>=r.sequence&&
    [guide.topic,guide.deployment,guide.title,'R'+guide.revision].filter(Boolean).join(' · ')===r.guide&&await match(),
    '当前名册、版本或团队与接入核对文件不一致')
  const label={digest:r.digest,title:guide.title,revision:guide.revision}
  const active=async()=>await match().catch(()=>false)
  return {
    async decorate(view,input){
      if(!await active())return
      if(view.state==='list'){
        const status=await read.current(r.digest)
        if(status)view.assignment=label
      }else if(['same','current'].includes(view.state)&&input.digest===r.digest)view.checkIn=r.id
    },
    async receipt(view,input,who){
      if(input.digest!==r.digest||input.receipt!==r.id||view.state!=='current'||view.sequence<r.sequence||
          !await active())return null
      const data={schema:r.schema,round:r.id,digest:r.digest,seat:fingerprint([r.id,who.member,who.role,who.id]),
        status:'opened',checked:new Date().toISOString()}
      return {...data,checksum:fingerprint(data)}
    }
  }
}
