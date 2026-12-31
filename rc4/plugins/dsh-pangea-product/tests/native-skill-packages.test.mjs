// Exercise the real profile, HTTP endpoint, filesystem watcher and the
// live-verification context with an isolated installation.
import assert from 'node:assert/strict'
import { cp, mkdtemp, mkdir, realpath, rm, writeFile, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { boot } from '../../../native/boot.mjs'
import { browserCookie } from '../../../native/probe.mjs'
import { ROUTE } from '../native-extensions.js'

const { buildLiveSkillContext } = await import(new URL('./live-skill-context.js', import.meta.resolve('dsh-pangea-companion')))
const previousCwd = process.cwd()
const home = await realpath(await mkdtemp(join(tmpdir(),'native-packages-')))
process.env.PANGEA_RC4_INSTANCE_ROOT = home
delete process.env.PANGEA_LOCAL_SKILLS_ROOT
const text = name => '---\nname: ' + name + '\ndescription: 目录测试\n---\n[脚本](scripts/check.py)'
const b64 = str => Buffer.from(str).toString('base64')
const native = join(home,'test','dsh','skills','native-package')
const builder = join(home,'test','dsh','skills','company-build')
let host
try {
  await mkdir(native,{recursive:true})
  await writeFile(join(native,'SKILL.md'), text('native-package'))
  await cp(join(import.meta.dirname,'../../../../examples/intranet-build/skill/company-build'),builder,{recursive:true})
  host = await boot({instance:'test',acp:true})
  const {origin} = new URL(host.entry)
  const cookie = await browserCookie(host.entry)
  let revision
  async function request(input, status = 200) {
    const response = await fetch(origin + ROUTE + '?view=skills', {
      headers:{origin,cookie,'content-type':'application/json'},
      ...(input && {method:'POST', body:JSON.stringify({revision, ...input})}),
      signal:AbortSignal.timeout(15000)
    })
    const result = await response.json()
    assert.equal(response.status, status, result.error)
    assert.equal(result.unavailable?.skill,undefined)
    if (status !== 200) return result
    revision = result.revision
    return result.entries
  }
  const row = (entries,name='demo-query') => entries.find(r => r.name === name)
  const live = async () => (await buildLiveSkillContext({
    dataRoot: process.env.PANGEA_DATA_ROOT, targets:[{target_key:'case',domain:'demo-query'}]
  })).prompt
  const restore = async id => (await host.ctx.pangeaAcpPolicy.prepareAnalysisExtensions([id])).selection
  const buildProvider = async () => (await host.ctx.serial('pangea/build-providers')).find(row => row.kind === 'skill' && row.name === 'company-build')
  const buildBefore = await buildProvider()
  assert.ok(buildBefore)
  const [first] = (await request()).filter(r => r.name === 'native-package')
  assert.ok(first.package && first.removable)
  const disabled = row(await request({action:'disable',id:first.id}), first.name)
  assert.equal(disabled.enabled,false)
  assert.equal(await host.ctx.skills.get(first.name),undefined)
  const enabled = row(await request({action:'enable',id:disabled.id}), first.name)
  assert.equal(enabled.enabled,true)
  assert.equal(row(await request({action:'delete',id:enabled.id}), first.name), undefined)
  assert.equal(await host.ctx.skills.get(first.name),undefined)
  assert.equal((await buildProvider()).id,buildBefore.id)
  const single = row(await request({action:'install',text:text('demo-query')}))
  assert.ok(!single.missingScript)
  assert.ok(single.warnings.includes('缺少引用文件 scripts/check.py'))
  assert.equal(single.eligible, true)
  assert.ok((await restore(single.id)).includes(single.id))
  assert.match(await live(), /scripts\/check\.py/)
  const original = {action:'install-package', files:[
    {path:'demo/SKILL.md',data:b64(text('demo-query'))},
    {path:'demo/scripts/check.py',data:b64('# CHECK_SCRIPT_V1')},
    {path:'demo/assets/large.dat',data:b64(Buffer.alloc(1024*1024,1))}
  ]}
  const conflict = await request(original,409)
  assert.deepEqual(conflict.conflicts,[{name:single.name,id:single.id}])
  const installed = row(await request({...original,replacements:[single.id]}))
  assert.equal(installed.fileCount,3)
  assert.deepEqual(installed.scripts, ['scripts/check.py'])
  assert.equal(installed.path,undefined)
  assert.ok((await restore(installed.id)).includes(installed.id))
  assert.match(await live(),/CHECK_SCRIPT_V1/)
  const zip = b64(zipSync({'SKILL.md':Buffer.from(text('demo-query')), 'scripts/check.py':Buffer.from('# CHECK_SCRIPT_V2')}))
  const replaced = row(await request({action:'install-package',id:installed.id,zip}))
  assert.equal(replaced.fileCount,2)
  assert.notEqual(replaced.id,installed.id)
  assert.match(await live(),/CHECK_SCRIPT_V2/)
  await request({action:'delete',id:installed.id},409)
  const off = row(await request({action:'disable',id:replaced.id}))
  assert.equal(off.eligible,false)
  assert.ok(!(await restore(replaced.id)).includes(replaced.id))
  assert.doesNotMatch(await live(),/CHECK_SCRIPT_V2/)
  const on = row(await request({action:'enable',id:off.id}))
  assert.ok((await restore(on.id)).includes(on.id))
  assert.equal(row(await request({action:'delete',id:on.id})),undefined)
  assert.doesNotMatch(await live(),/CHECK_SCRIPT_V2/)
  const existing = join(process.env.PANGEA_DATA_ROOT,'skills','demo-query')
  await mkdir(join(existing,'scripts'),{recursive:true})
  await writeFile(join(existing,'SKILL.md'),text('demo-query'))
  await writeFile(join(existing,'scripts/check.py'),'# fixture')
  const project = row(await request())
  assert.ok(project.unregisterOnly)
  assert.equal(row(await request({action:'delete',id:project.id})),undefined)
  assert.equal(await readFile(join(existing,'SKILL.md'),'utf8'),text('demo-query'))
  assert.ok(row(await request({action:'restore-packages'})).eligible)
  const temp = row(await request({action:'install',text:text('single')}),'single')
  assert.equal(row(await request({action:'delete',id:temp.id}),'single'),undefined)
  assert.equal(await host.ctx.skills.get('single'),undefined)
  assert.equal((await buildProvider()).id,buildBefore.id)
  const build = row(await request(),'company-build')
  const buildOff = row(await request({action:'disable',id:build.id}),build.name)
  assert.equal(await buildProvider(),undefined)
  assert.equal(await host.ctx.skills.get(build.name),undefined)
  const buildOn = row(await request({action:'enable',id:buildOff.id}),build.name)
  assert.equal((await buildProvider()).id,buildBefore.id)
  const after = await request({action:'delete',id:buildOn.id})
  assert.equal(row(after,build.name),undefined)
  assert.equal(await buildProvider(),undefined)
  assert.equal(await host.ctx.skills.get(build.name),undefined)
  assert.equal(row(after).name,'demo-query')
  // Ordinary skill imports must never implicitly enable a build adapter.
  const kit = join(import.meta.dirname,'../../../../examples/intranet-build/skill/company-build')
  const payload = {}
  for (const path of ['SKILL.md','pangea.json',...(await readdir(join(kit,'scripts'))).map(name=>'scripts/'+name)]) {
    payload['company-build/'+path] = await readFile(join(kit,path))
  }
  const archive = b64(zipSync(payload))
  await request({action:'install-package',zip:archive},400)
  await request({action:'install-build',files:[{path:'SKILL.md',data:b64(text('demo'))}]},400)
  await request({action:'install-build',zip:b64(zipSync({...payload,'company-build/scripts/unexpected.txt':Buffer.from('bad')}))},400)
  assert.equal(await buildProvider(),undefined)
  const firstBuild = row(await request({action:'install-build',zip:archive}),'company-build')
  assert.ok(firstBuild && !firstBuild.eligible)
  assert.equal((await buildProvider()).fetch,true)
  assert.equal((await buildProvider()).id,buildBefore.id)
  await request({action:'install-build',zip:archive},409)
  await request({action:'delete',id:firstBuild.id})
  const parameters = [
    {key:'manifest_branch',label:'构建基线分支',type:'branch',required:true,options:['main','release/demo']},
    {key:'build_variant',label:'构建变体',type:'select',required:true,options:['debug','hitest']},
    {key:'enable_auth_test',label:'测试认证',type:'boolean',default:false},
    {key:'enable_token_stats',label:'统计令牌',type:'boolean',default:true},
  ]
  const withFields = fields => ({
    ...payload, 'company-build/pangea.json':Buffer.from(JSON.stringify({
      ...JSON.parse(payload['company-build/pangea.json']), parameters:fields,
    })),
  })
  const invalid = withFields([...parameters, {key:'api_key',type:'text',label:'Key'}])
  const rejectedBuild = await request({action:'install-build',zip:b64(zipSync(invalid))},400)
  assert.match(rejectedBuild.error,/parameters 第 5 项.*凭据/)
  assert.doesNotMatch(rejectedBuild.error,/api_key/)
  assert.equal(await buildProvider(),undefined)
  const packaged = withFields(parameters)
  const dynamic = row(await request({action:'install-build',zip:b64(zipSync(packaged))}),'company-build')
  assert.deepEqual((await buildProvider()).parameters, parameters)
  await request({action:'delete',id:dynamic.id})
  const uploaded = Object.entries(packaged).map(([path,data]) => ({path,data:b64(data)}))
  const folder = row(await request({action:'install-build',files:uploaded}),'company-build')
  assert.deepEqual((await buildProvider()).parameters, parameters)
  await request({action:'delete',id:folder.id})
  const config = Buffer.from(JSON.stringify({main_package:{include:['*.zip'],exclude:['*symbols*']}}))
  const configured = {...payload,'company-build/platform.json':config,
    'company-build/host-requirements.md':Buffer.from('# Host requirements')}
  for (const extra of [
    {'company-build/scripts/platform.json':config},
    {'company-build/platform.json':Buffer.from('[]')},
    {'company-build/platform.json':Buffer.from('invalid')},
  ]) await request({action:'install-build',zip:b64(zipSync({...configured,...extra}))},400)
  const withConfig = row(await request({action:'install-build',zip:b64(zipSync(configured))}),'company-build')
  const provider = await buildProvider()
  assert.equal(await readFile(join(builder,'host-requirements.md'),'utf8'),'# Host requirements')
  assert.notEqual(provider.id,buildBefore.id)
  assert.deepEqual(provider.main_package,{include:'array',exclude:'array'})
  await request({action:'delete',id:withConfig.id})
  delete payload['company-build/scripts/fetch.py']
  // A legal build directory can exceed 512 KiB after JSON/base64 encoding.
  for (const name of ['start', 'status']) {
    const file = 'company-build/scripts/' + name + '.py'
    payload[file] = Buffer.concat([payload[file], Buffer.from('\n#' + 'x'.repeat(200 * 1024))])
  }
  const legacyFiles = Object.entries(payload).map(([path,data]) => ({path, data:b64(data)}))
  await request({action:'install-build',files:legacyFiles})
  assert.deepEqual((await buildProvider()).tools,['start','status','artifacts','cancel'])
  assert.equal((await buildProvider()).fetch,undefined)
  const name = 'only-fetch'
  const fetchFiles = {
    'SKILL.md': Buffer.from(text(name).replace('check.py','fetch.py')),
    'pangea.json': Buffer.from(JSON.stringify({name,version:'1.0.0',capability:'fetch',
      protocol:'pangea-build-v1',actions:{fetch:'scripts/fetch.py'}})),
    'scripts/fetch.py': Buffer.from('print("{}")'),
  }
  const bundle = b64(zipSync(fetchFiles))
  const lookup = () => host.ctx.serial('pangea/build-providers',{fetch_provider:name})
  assert.match((await request({action:'install-package',zip:bundle},400)).error,/安装为构建或取包技能/)
  await request({action:'install-build',zip:b64(zipSync({'SKILL.md':fetchFiles['SKILL.md'],
    'pangea.json':fetchFiles['pangea.json']}))},400)
  const standalone = row(await request({action:'install-build',zip:bundle}),name)
  assert.ok(standalone.enabled && !standalone.eligible)
  const [selected] = await lookup()
  assert.equal(selected.fetch_only,true)
  assert.deepEqual(selected.tools,[])
  const bindFetch = async (revision,fetch_binding) => {
    const response = await fetch(origin + '/api/pangea-companion/fault-injection', {
      method:'POST', headers:{origin,cookie,'content-type':'application/json'},
      body: JSON.stringify({cwd:process.env.PANGEA_WORKSPACE_ROOT,data_root:process.env.PANGEA_DATA_ROOT,
        action:'pipeline-fetch-bind',revision,fetch_binding}), signal:AbortSignal.timeout(10000),
    })
    const result = await response.json()
    assert.equal(response.status,200,result.error)
    return result
  }
  const saved = await bindFetch('0',{mode:'skill',provider_id:selected.id})
  assert.equal(saved.binding,null)
  for (const action of ['disable','delete']) {
    assert.match((await request({action,id:standalone.id},409)).error,/构建包获取/)
  }
  await bindFetch(saved.revision,{mode:'follow'})
  const fetchOff = row(await request({action:'disable',id:standalone.id}),name)
  assert.deepEqual(await lookup(),[])
  const fetchOn = row(await request({action:'enable',id:fetchOff.id}),name)
  assert.equal((await lookup())[0].id,selected.id)
  await request({action:'delete',id:fetchOn.id})
  assert.deepEqual(await lookup(),[])
  await request({action:'install-build',files:Object.entries(fetchFiles).map(([path,data])=>({path,data:b64(data)}))})
  assert.equal((await lookup())[0].id,selected.id)
  console.log('Independent fetch folder and ZIP import, early binding, removal guard and reactivation passed')
  console.log('Explicit build ZIP and legacy folder imports, wrong manifest and duplicate rejection passed')
  console.log('Native directory and single-file deletion, large imports, ZIP replacement, verification, analysis and registration recovery passed')
} finally {
  await host?.stop()
  process.chdir(previousCwd)
  await rm(home,{recursive:true,force:true,maxRetries:3})
}
