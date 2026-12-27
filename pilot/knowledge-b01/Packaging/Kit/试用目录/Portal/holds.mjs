// Read the managed writer's append-only receipts. A request alone may pause
// reading a version. It is never an instruction to change the library.
import {constants} from 'node:fs'
import {open,lstat} from 'node:fs/promises'
import {join} from 'node:path'
import {ensure,isDigest} from '../Continuity/shared.mjs'

const check=ok=>ensure(ok,'无法核对停用记录，请保留现场并检查服务状态目录')
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const decode=new TextDecoder('utf-8',{fatal:true})

async function scan(fd,from,to,consume){
  const buf=Buffer.alloc(65536)
  let pending=Buffer.alloc(0)
  for(let pos=from;pos<to;){
    const {bytesRead}=await fd.read(buf,0,Math.min(buf.length,to-pos),pos)
    check(bytesRead>0)
    const chunk=Buffer.concat([pending,buf.subarray(0,bytesRead)])
    pos+=bytesRead
    let start=0,stop
    while((stop=chunk.indexOf(10,start))>=0){
      check(stop>start&&stop-start<=4096)
      consume(JSON.parse(decode.decode(chunk.subarray(start,stop))))
      start=stop+1
    }
    pending=chunk.subarray(start)
    check(pending.length<=4096)
  }
  // Never advance the cursor on a torn line or a concurrently growing tail.
  check(pending.length===0)
}

export function retirementCheck(state){
  const file=join(state,'operations.jsonl')
  let mark,opened=new Map(),closed=new Set(),withdrawn=new Set(),hidden=new Set()
  return async()=>{
    const head=await lstat(file,{bigint:true}).catch(e=>{
      if(e.code!=='ENOENT'||mark)throw e
    })
    if(!head)return hidden
    check(head.isFile()&&head.nlink===1n&&head.size<=BigInt(Number.MAX_SAFE_INTEGER))
    if(mark){
      check(same(mark,head)&&head.size>=mark.size)
      if(head.size===mark.size){
        check(head.mtimeNs===mark.mtimeNs&&head.ctimeNs===mark.ctimeNs)
        return hidden
      }
    }
    const fd=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
    try{
      const actual=await fd.stat({bigint:true})
      check(same(head,actual)&&actual.size>=head.size)
      let draft
      await scan(fd,Number(mark?.size||0),Number(head.size),event=>{
        const {id,action,state:outcome,target,member,role}=event
        check(uuid.test(id)&&['submit','review','revoke'].includes(action)&&
          ['requested','completed','refused'].includes(outcome)&&typeof target==='string')
        if(action!=='revoke')return
        // The writer may log a missing or malformed argument before refusing
        // it. Such a value cannot identify a release.
        if(!isDigest(target)){check(outcome!=='completed');return}
        check(typeof member==='string'&&member.length&&role==='maintainer')
        draft??={pending:new Map(opened),done:new Set(closed),retired:new Set(withdrawn)}
        const row=draft.pending.get(id)
        if(outcome==='requested'){
          check(!row&&!draft.done.has(id))
          draft.pending.set(id,{target,member})
        }else{
          check(row&&row.target===target&&row.member===member)
          draft.pending.delete(id)
          draft.done.add(id)
          if(outcome==='completed')draft.retired.add(target)
        }
      })
      const tail=await lstat(file,{bigint:true})
      check(same(head,tail)&&tail.size>=head.size)
      if(tail.size===head.size)check(tail.mtimeNs===head.mtimeNs&&tail.ctimeNs===head.ctimeNs)
      if(draft){
        opened=draft.pending
        closed=draft.done
        withdrawn=draft.retired
        hidden=new Set([...withdrawn,...Array.from(opened.values(),row=>row.target)])
      }
      mark=head
      return hidden
    }finally{await fd.close()}
  }
}
