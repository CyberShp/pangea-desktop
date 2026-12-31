// Render the shipped settings panel and the two management pages in one host.
// No connector, Python script, SSH target or external service is contacted.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'
import test from 'node:test'

const require = createRequire(new URL('../../../../package.json',import.meta.url))
const { Window } = require('happy-dom')
const source = readFileSync(new URL('../client.js',import.meta.url),'utf8')

async function mount(t) {
  const win = new Window({url:'http://localhost/'})
  const doc = win.document
  Object.assign(globalThis,{window:win,document:doc,IS_REACT_ACT_ENVIRONMENT:true})
  const React = require('react')
  const root = require('react-dom/client').createRoot(doc.body.appendChild(doc.createElement('div')))
  const act = async fn=>React.act(async()=>{fn();await new Promise(r=>setTimeout(r,0))})
  t.after(async()=>{await act(()=>root.unmount());await win.happyDOM.close()})
  const pages = {}
  const updates = [], events = [], opened = []
  const fixture = {
    entries:[
      {kind:'skill',key:'skill-1',name:'coverage-query',source:'本地目录包',eligible:true,live:true,coverage:true},
      {kind:'skill',key:'skill-2',name:'whitebox-v2',source:'项目目录包',eligible:true,live:true,coverage:true},
      {kind:'skill',key:'skill-3',name:'network',assistant:true,description:'连接检查',eligible:true,live:true},
      {kind:'skill',key:'skill-4',name:'disabled',eligible:false,live:false,coverage:false},
      {kind:'mcp',key:'mcp-1',name:'tickets',eligible:true,required:true,enabled:true,state:'connected'},
      {kind:'mcp',key:'mcp-2',name:'source',assistant:true,eligible:true,enabled:true,state:'connected'},
      {kind:'mcp',key:'assistant-only',name:'assistant-chat',assistant:true,eligible:false,state:'connected'},
      {kind:'mcp',key:'mcp-3',name:'build',eligible:false,enabled:true,state:'connected'},
    ],
    revision:1,bindings:{},unavailable:{},riskDefaults:{dts:'mcp-1',codehub:'mcp-2'},coverageDefault:'skill-1',labels:{'skill-2':'whitebox-v2 · 项目目录包'},
    ssh:{environmentId:'',environmentUpdatedAt:''},
  }
  const calls = []
  const fetch = async (url,init={}) => {
    calls.push(url)
    const ok = data => ({ok:true,json:async()=>structuredClone(data)})
    if (url === '/api/pangea-companion/environments?ssh_targets=1') {
      return ok({ssh_targets:[{id:'one',name:'主机一',updatedAt:'2026-12-26T12:34:00.000Z',targets:['host']}]})
    }
    if (url === '/api/pangea-product/native-extensions?view=skills') {
      if (init.body) updates.push(JSON.parse(init.body))
      return ok({...fixture,locations:{build:'sample/skills'}})
    }
    if (url === '/api/pangea-product/native-extensions?view=mcp') return ok(fixture)
    assert.equal(url,'/api/pangea-product/native-extensions?view=bindings')
    if (init.body) {
      const change = JSON.parse(init.body)
      updates.push(change)
      if (change.revision !== fixture.revision) return {ok:false,json:async()=>({error:'设置已更改，请先刷新。'})}
      if (change.action === 'select-ssh') fixture.ssh = {environmentId:change.environmentId,environmentUpdatedAt:change.environmentUpdatedAt}
      else if (change.binding === null) delete fixture.bindings[change.flow]
      else fixture.bindings[change.flow] = change.binding
      fixture.revision++
    }
    return ok(fixture)
  }
  let plugin
  const scope = {cwd:'/example'}
  const service = {
    registerPage:({id,component})=>{pages[id]=component},
    registerBindingPanel:(key,component)=>{pages[key]=component},
    openPage:(active,id)=>opened.push([active,id]),
  }
  win.__ModuleLoader__={load:mod=>{plugin=mod.factory(require)}}
  win.addEventListener('pangea-bindings-changed',e=>events.push(e.detail?.source))
  runInNewContext(source,{window:win,fetch,AbortController,AbortSignal,setTimeout,clearTimeout})
  plugin.apply({effect:fn=>fn(),slots:{entriesOfSlot:()=>[],subscribe:()=>()=>{}},pangea:service})
  const show = (key='extensions',visible=true)=>act(()=>root.render(React.createElement(pages[key],{visible,scope,service,renderFactorySlot:()=>null})))
  const el = selector=>doc.querySelector(selector)
  const click = selector=>act(()=>el(selector).click())
  const action = (flow,name)=>click('[data-flow="'+flow+'"] [data-ext-action="'+name+'"]')
  const choose = (label,value)=>act(()=>{
    const select = el('[aria-label="'+label+'"]')
    select.value=value
    select.dispatchEvent(new win.Event('change',{bubbles:true}))
  })
  await show()
  return {win,doc,scope,fixture,events,act,el,show,click,action,choose,updates,calls,opened}
}

test('platform query only lists compatible packages, handles a lost binding and allows an explicit disable or reset',async t=>{
  const {win,doc,fixture,act,events,el,action,choose,updates} = await mount(t)
  const flow = 'coverage-query'
  assert.deepEqual(Array.from(doc.querySelectorAll('[data-flow]'),row=>row.dataset.flow),['coverage-query','live-verification','assistant'])
  assert.equal(el('.flow-form'),null)
  assert.match(el('[data-flow=coverage-query]').textContent,/coverage-query/)
  await action(flow,'edit')
  const select = ()=>el('[aria-label="查询 Skill"]')
  assert.deepEqual(Array.from(select().options,o=>o.value),['','skill-1','skill-2'])
  await choose('查询 Skill','skill-2')
  await action(flow,'save')
  assert.deepEqual(updates,[{action:'bind-flow',flow,binding:{skill:'skill-2'},revision:1}])
  assert.deepEqual(events,['extensions'])
  assert.match(el('[data-flow=coverage-query]').textContent,/whitebox-v2 · 项目目录包/)
  fixture.entries.splice(1,1)
  await act(()=>win.dispatchEvent(new win.CustomEvent('pangea-bindings-changed',{detail:{source:'build'}})))
  assert.match(el('[data-flow=coverage-query]').textContent,/需调整/)
  await action(flow,'edit')
  assert.ok(el('[data-ext-action=save]').disabled)
  assert.equal(select().value,'skill-2')
  await choose('查询 Skill','')
  await action(flow,'save')
  assert.deepEqual(fixture.bindings[flow],{skill:''})
  assert.doesNotMatch(el('[data-flow=coverage-query]').textContent,/coverage-query/)
  await action(flow,'edit')
  await action(flow,'reset')
  assert.equal(updates.at(-1).binding,null)
  assert.match(el('[data-flow=coverage-query]').textContent,/coverage-query/)
})

test('risk service mapping only offers eligible MCPs and saves just the two roles',async t=>{
  const {doc,el,action,choose,click,updates,fixture,events} = await mount(t)
  const flow = 'risk-analysis'
  const panel = '[data-risk-services]'
  const role = name=>el(panel+' select[data-role="'+name+'"]')
  const save = ()=>click(panel+' [data-ext-action=save]')
  const reset = ()=>click(panel+' [data-ext-action=reset]')
  assert.match(el(panel).textContent,/风险分析服务映射/)
  assert.equal(el(panel).querySelectorAll('select').length,2)
  assert.equal(el(panel+' input'),null)
  assert.doesNotMatch(el(panel).textContent,/Skill|技能|必需/i)
  for (const scene of ['module-analysis','branch-analysis','coverage-analysis',flow]) {
    assert.equal(el('[data-flow="'+scene+'"]'),null)
  }
  for (const name of ['dts','codehub']) {
    assert.deepEqual(Array.from(role(name).options,o=>o.value),['','mcp-1','mcp-2'])
    assert.equal(role(name).options[0].textContent,'不使用')
  }
  assert.equal(role('dts').value,'mcp-1')
  assert.equal(role('codehub').value,'mcp-2')
  assert.equal(updates.length,0)
  await choose('DTS 读单','mcp-2')
  await save()
  assert.deepEqual(updates,[{action:'bind-flow',flow,binding:{dts:'mcp-2',codehub:'mcp-2'},revision:1}])
  assert.match(el('.ext-status').textContent,/风险分析服务映射已保存/)
  assert.equal(role('dts').value,'mcp-2')
  await choose('DTS 读单','')
  await choose('CodeHub 读取 MR 差异','')
  await save()
  assert.deepEqual(fixture.bindings[flow],{dts:'',codehub:''})
  await click('[data-ext-action=refresh]')
  assert.equal(role('dts').value,'')
  assert.equal(role('codehub').value,'')
  await reset()
  assert.deepEqual(updates.at(-1),{action:'bind-flow',flow,binding:null,revision:3})
  assert.equal(role('dts').value,'mcp-1')
  assert.equal(role('codehub').value,'mcp-2')
  assert.match(el('.ext-status').textContent,/风险分析服务映射已恢复默认/)
  assert.deepEqual(events,['extensions','extensions','extensions'])
  await action('live-verification','edit')
  assert.match(doc.body.textContent,/内置 liveverify/)
  assert.equal(el('.flow-form [aria-label=MCP]'),null)
  await click('[aria-label="清空Skills"]')
  await action('live-verification','save')
  assert.deepEqual(fixture.bindings['live-verification'],{skills:[]})
})

test('stale role labels can be cleared and unrelated settings never enter the risk payload',async t=>{
  const {fixture,el,click,choose,updates} = await mount(t)
  const save = '[data-risk-services] [data-ext-action=save]'
  const refresh = ()=>click('[data-ext-action=refresh]')
  fixture.riskDefaults = {dts:'',codehub:''}
  await refresh()
  assert.equal(el('[data-role=dts]').value,'')
  assert.equal(el('[data-role=codehub]').value,'')
  fixture.bindings['risk-analysis'] = {dts:'missing',codehub:'mcp-3',mcp:['mcp-1'],required:['mcp-1'],skills:['skill-3']}
  fixture.labels.missing = '历史读单服务'
  fixture.unavailable.skill = '技能读取失败'
  await refresh()
  assert.match(el('[data-role=dts]').textContent,/历史读单服务.*不可用/)
  assert.match(el('[data-role=codehub]').textContent,/build.*不可用/)
  assert.equal(el(save).disabled,true)
  await choose('DTS 读单','')
  assert.equal(el(save).disabled,true)
  await choose('CodeHub 读取 MR 差异','mcp-2')
  assert.equal(el(save).disabled,false)
  fixture.revision++
  await click(save)
  assert.match(el('.ext-error').textContent,/设置已更改/)
  assert.equal(el('[data-role=codehub]').value,'mcp-2')
  await refresh()
  await choose('DTS 读单','')
  await choose('CodeHub 读取 MR 差异','mcp-2')
  await click(save)
  assert.deepEqual(updates.at(-1).binding,{dts:'',codehub:'mcp-2'})
  assert.doesNotMatch(el('[data-risk-services]').textContent,/不可用/)
  fixture.unavailable = {mcp:'服务读取失败'}
  await refresh()
  assert.equal(el(save).disabled,true)
  assert.equal(el('[data-role=dts]').disabled,true)
  assert.equal(el('[data-role=codehub]').disabled,true)
})

test('failed save retains user edits, stale views reload and discussion links go to management only',async t=>{
  const {win,doc,scope,fixture,events,el,show,click,action,choose,opened,calls,act} = await mount(t)
  await action('coverage-query','edit')
  await choose('查询 Skill','skill-2')
  fixture.revision++
  await action('coverage-query','save')
  assert.match(el('[role=alert]').textContent,/设置已更改/)
  assert.equal(el('[aria-label="查询 Skill"]').value,'skill-2')
  assert.equal(events.length,0)
  await click('[data-ext-action=refresh]')
  assert.equal(el('[role=alert]'),null)
  await action('coverage-query','cancel')
  await choose('SSH 环境','one')
  assert.equal(fixture.ssh.environmentId,'one')
  assert.deepEqual(events,['extensions'])
  assert.ok(!calls.some(url=>url.endsWith('/environments')))
  await action('assistant','edit')
  assert.match(el('[data-flow=assistant]').textContent,/手动 \/ 命令/)
  assert.equal(el('[data-flow-item=source] [data-ext-action=require]'),null)
  assert.equal(el('[data-flow-item=tickets]'),null)
  assert.equal(el('[data-flow-item=network] input').checked,true)
  await click('[data-flow-item=source] input')
  await action('assistant','save')
  assert.deepEqual(fixture.bindings.assistant,{skills:['skill-3'],mcp:['assistant-only']})
  await click('[data-ext-action=skills]')
  await click('[data-ext-action=mcp]')
  assert.deepEqual(opened,[[scope,'skills'],[scope,'mcp']])
  await show('mcp')
  assert.equal(el('[aria-label="SSH 环境"]'),null)
  assert.equal(el('[data-ext-action=optional]'),null)
  assert.doesNotMatch(doc.body.textContent,/分析必需|改为可选|各分析场景|新分析自动使用/)
  await show('extensions',false)
  fixture.unavailable.skill='技能读取失败'
  await show()
  assert.match(el('[role=alert]').textContent,/技能读取失败/)
  await action('live-verification','edit')
  assert.equal(el('[data-ext-action=save]').disabled,true)
  fixture.unavailable = {}
  await act(()=>win.dispatchEvent(new win.Event('pangea-bindings-changed')))
  assert.equal(el('[data-ext-action=save]').disabled,false)
  await action('live-verification','cancel')
  fixture.ssh.environmentId = 'removed'
  await click('[data-ext-action=refresh]')
  assert.match(el('[aria-label="SSH MCP"]').textContent,/原连接已变化/)
  await choose('SSH 环境','')
  assert.equal(fixture.ssh.environmentId,'')
})

test('build installation is explicit for archives and never offered on a standalone skill page',async t=>{
  const {win,act,show,el,click,events,updates} = await mount(t)
  await show('skills')
  assert.doesNotMatch(win.document.body.textContent,/风险分析/)
  const select = (mode,name)=>act(()=>{
    const input = el('[data-ext-action="'+mode+'"] input')
    Object.defineProperty(input,'files',{value:[new win.File(['sample'],name)]})
    input.dispatchEvent(new win.Event('change',{bubbles:true}))
  })
  const button = '[data-ext-action="install-build"]'
  assert.equal(el(button),null)
  await select('md','SKILL.md')
  assert.equal(el(button),null)
  await select('zip','demo.zip')
  assert.equal(el(button).textContent,'安装为构建或取包技能')
  await click(button)
  assert.deepEqual(updates,[{action:'install-build',zip:Buffer.from('sample').toString('base64'),revision:1}])
  assert.equal(events.at(-1),'catalog')
  assert.match(el('[role="status"]').textContent,/流程绑定.*构建包获取/)
})
