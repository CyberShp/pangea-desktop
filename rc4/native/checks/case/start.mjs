// Restricted to the first launch of the disposable two-unit acceptance run.
// A browser cookie is exchanged in memory only. Never serialize a host or HTTP body.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { browserCookie, readWorkspace } from '../../probe.mjs'

const model = 'deepseek/deepseek-flash', provider = 'pangea-opencode'
const examples = {
  locker: '7a4c7cd7d4e35771b4122f8d1b5e6fa24960c6a7085f656e4c1cc817202ca1e7',
  meter: '6c48c60c3ebdc052bfada021361f22fce0fec7a1d050abdaf4368c09b867367d',
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const requireTest = (condition,code) => { if (!condition) throw Error('DUAL_' + code) }
const contained = (base,path) => {
  const rel = relative(base,path)
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) &&
    relative(path,realpathSync.native(path)) === ''
}

export async function createCase({host,home,root}) {
  requireTest(isAbsolute(root) && !relative(root,realpathSync.native(root)) && contained(root,home), 'TEST_ROOT')
  const cwd = join(home,'work')
  requireTest(contained(home,cwd) && host.evidence.firstRun && host.pid > 1, 'FRESH_PROFILE')
  const save = (name,row) => {
    const path = join(root,name + '.json')
    requireTest(!existsSync(path), 'ALREADY_STARTED')
    writeFileSync(path + '.new',JSON.stringify(row) + '\n',{flag:'wx',flush:true,mode:0o600})
    renameSync(path + '.new',path)
  }
  let stage = 'init'
  try {
    save('initializing',{host:host.pid,at:Date.now()})
    const {origin} = new URL(host.entry)
    requireTest(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin),'LOOPBACK')
    stage = 'browser'
    const cookie = await browserCookie(host.entry)
    async function request(route,body,query={}) {
      stage = body?.action ?? 'home'
      const url = new URL('/api/pangea-companion/' + route,origin)
      url.search = new URLSearchParams({cwd,...query})
      const response = await fetch(url,{
        method:body ? 'POST' : 'GET', redirect:'error', signal:AbortSignal.timeout(125000),
        headers:{cookie,origin,'sec-fetch-site':'same-origin','content-type':'application/json'},
        body:body ? JSON.stringify(body) : undefined,
      })
      requireTest(response.ok,'HTTP_' + response.status)
      return response.json()
    }
    const work = (body,query) => request('workbench',body,query)
    requireTest((await work(null,{view:'home'})).tasks.total === 0,'NOT_EMPTY')
    stage = 'samples'
    const sources = []
    for (const [key,sha] of Object.entries(examples)) {
      const file = join(root,'samples',key + '.c')
      requireTest(contained(root,file),'SAMPLE_PATH')
      const sample = readFileSync(file,'utf8').replaceAll('\r\n','\n')
      requireTest(digest(sample) === sha,'SAMPLE_DIGEST')
      const dir = join(cwd,'pangea-data','repositories','station','src',key)
      mkdirSync(dir,{recursive:true})
      requireTest(contained(cwd,dir),'SAMPLE_DESTINATION')
      const dest = join(dir,key + '.c')
      writeFileSync(dest,sample,{flag:'wx'})
      requireTest(digest(readFileSync(dest)) === sha,'SAMPLE_COPY')
      sources.push(sha)
    }
    const probe = await request('acp-settings',{action:'models',provider_id:provider,cwd})
    requireTest(probe.models?.some(item=>item.id===model) && probe.catalog_id,'MISSING_MODEL')
    const input = {
      repository:'station',target:'车站两项独立服务：寄存柜取件与车票余额管理',source_scope:['src'],
      analysis_profile:'behavior-test-v2',scenario:'module-analysis',mode:'speed',
      provider_id:provider,agent_model:model,agent_catalog_id:probe.catalog_id,
      focus:['请分别分析寄存柜和票务两项独立服务。它们不共享状态。规划时分别建立两个独立 unit_plan，各自负责 src/locker 和 src/meter，交给两个分析单元并行处理。各单元分批保存结果，任务中断后先调用 result-read 读取已提交版本，保留原成果，再补写未完成记录。最终合并报告。'],
    }
    const {task} = await work({action:'task-create',input})
    requireTest(task.agent_model === model && task.task_id,'TASK_BINDING')
    const task_id = task.task_id
    const {session_id:chat_id} = await work({action:'task-conversation-create',task_id,title:'全进程退出后恢复两路分析'})
    stage = 'workspace'
    const row = (await readWorkspace(origin,cookie)).find(item=>!relative(item.path,cwd))
    requireTest(chat_id && row?.workspaceId && row.sessionIds.includes(chat_id),'CHAT_BINDING')
    const {run_id,job_id,owner_session_id} = (await work({action:'task-start',task_id,resume:false})).task
    requireTest(run_id && job_id && owner_session_id,'RUN_BINDING')
    const started = {task_id,chat_id,run_id,job_id,owner_session_id,workspaceId:row.workspaceId,
      host:host.pid,launcher:process.pid,at:Date.now(),provider,model,sources}
    save('start',started)
    return started
  } catch(error) {
    const reason = /^DUAL_[A-Z_0-9]+$/.test(error.message) ? error.message : 'DUAL_SETUP_FAILED'
    save('start-error',{stage,reason})
    throw Error(reason)
  }
}
