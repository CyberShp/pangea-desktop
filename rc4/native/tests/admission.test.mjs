import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { boot } from '../boot.mjs'

test('owned rc.5 background job blocks normal upgrade and accepts an explicit isolated stop', async () => {
  const host=await boot({instance:'jobs-'+randomUUID(),acp:true})
  try {
    const {ctx}=host
    const {workspace}=await ctx.workspaceController.create({path:process.cwd()})
    const owner=workspace.sessionIds[0]
    const control=ctx.pangeaUpdateAdmission
    const token=randomUUID()
    const { promise:done,resolve }=Promise.withResolvers()
    let stopped=0
    const job=ctx.jobs.start({
      owner,kind:'test',label:'isolated interruptible job',
      run:()=>({done,cancel:()=>{stopped++;resolve({status:'killed'})}}),
    })
    assert.equal(ctx.jobs.get(job,owner).status,'running')
    assert.throws(()=>control.freeze(token),{code:'PANGEA_UPDATE_BUSY'})
    assert.equal(control.status().frozen,false)
    assert.equal(stopped,0)
    assert.equal((await control.forceStop(token,{timeoutMs:5000})).frozen,true)
    assert.equal(stopped,1)
    assert.equal(ctx.jobs.get(job,owner).status,'killed')
    assert.throws(()=>ctx.jobs.start({}),{code:'PANGEA_UPDATE_FROZEN'})
    assert.throws(()=>ctx.subagents.startActivation({}),{code:'PANGEA_UPDATE_FROZEN'})
    assert.throws(()=>ctx.tools.execute({}),{code:'PANGEA_UPDATE_FROZEN'})
    control.release(token)
    assert.equal(control.status().frozen,false)
    assert.deepEqual(control.status().busy,[])
  } finally { await host.stop() }
})
