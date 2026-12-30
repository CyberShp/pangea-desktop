// Local ACP wire fixture. Read an attached resource, and exercise an actual
// file transfer without using a model, remote platform or user credentials.
import { createInterface } from 'node:readline'
import { appendFileSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const sessionId = randomUUID()
const send = data => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n')
for await (const line of createInterface({input:process.stdin})) {
  const {method,id,params} = JSON.parse(line)
  const reply = result => send({id,result})
  if (method === 'initialize') reply({protocolVersion:1,agentCapabilities:{}})
  if (method === 'session/new') {
    assert.equal(params.cwd, process.cwd())
    assert.deepEqual(params.mcpServers,[])
    reply({sessionId})
  }
  if (method !== 'session/prompt') continue
  const prompt = params.prompt[0].text
  const {action,input,target} = JSON.parse(prompt.trim().split('\n').at(-1))
  const data = 'demo-binary'
  assert.match(readFileSync('SKILL.md','utf8'),/offline-marker/)
  assert.match(prompt,/offline-marker/)
  appendFileSync(join(process.argv[2],'calls'),JSON.stringify({action,cwd:process.cwd()})+'\n')
  if (input.job_id === 'hang') continue
  let receipt
  if (action === 'fetch') {
    assert.equal(readFileSync(target,'utf8'),data.slice(0,input.offset))
    appendFileSync(target,data.slice(input.offset))
    receipt = {complete:true,bytes_written:data.length}
  } else {
    assert.equal(target,undefined)
    assert.equal(readFileSync('data/marker.txt','utf8'),'fixture')
    if (action === 'start') receipt = {job_id:'ci-1',state:'queued'}
    if (action === 'status') receipt = {state:'succeeded',progress:100}
    if (action === 'cancel') receipt = {state:'cancelled'}
    if (action === 'artifacts') receipt = {
      repositories:[{repo_id:'r',branch:'topic',commit:'1'.repeat(40)}],
      artifacts:[{package_id:'pkg',artifact_ref:'ref',package_sha256:createHash('sha256').update(data).digest('hex')}],
    }
  }
  if (input.job_id === 'mismatch') receipt.job_id = 'other'
  const text = input.job_id === 'bad' ? 'PRIVATE_FAILURE_NOT_JSON' : 'Done\n```json\n'+JSON.stringify(receipt)+'\n```'
  send({method:'session/update', params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
  reply({stopReason:'end_turn'})
}
