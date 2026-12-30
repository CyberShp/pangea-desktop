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
    revision:1,bindings:{},unavailable:{},coverageDefault:'skill-1',labels:{'skill-2':'whitebox-v2 · 项目目录包'},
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
  assert.equal(doc.querySelectorAll('[data-flow]').length,7)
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

test('per-scenario MCP membership, required state, risk roles and live candidates never cross over',async t=>{
  const {doc,el,action,choose,click,updates,fixture} = await mount(t)
  const flow = 'risk-analysis'
  await action(flow,'edit')
  assert.equal(el('[data-flow-item="build"]'),null)
  assert.equal(el('[data-flow-item="disabled"]'),null)
  await click('[aria-label="清空Skills"]')
  await click('[data-flow-item="network"] input')
  await click('[aria-label="清空MCP"]')
  await choose('DTS 读单','mcp-1')
  await choose('CodeHub 读取 MR 差异','mcp-2')
  assert.equal(el('[data-flow-item="tickets"] input').checked,true)
  await click('[data-flow-item="tickets"] [data-ext-action=require]')
  await action(flow,'save')
  assert.deepEqual(updates[0],{action:'bind-flow',flow,binding:{
    skills:['skill-3'],mcp:['mcp-1','mcp-2'],required:['mcp-1'],dts:'mcp-1',codehub:'mcp-2'
  },revision:1})
  assert.match(el('[data-flow=risk-analysis]').textContent,/DTS · tickets/)
  assert.match(el('[data-flow=risk-analysis]').textContent,/1 个 Skill/)
  await action(flow,'edit')
  await click('[data-flow-item="tickets"] input')
  assert.equal(el('[aria-label="DTS 读单"]').value,'')
  await action(flow,'save')
  assert.deepEqual(fixture.bindings[flow].required,[])
  assert.deepEqual(fixture.bindings[flow].mcp,['mcp-2'])
  for (const scene of ['branch-analysis','module-analysis','coverage-analysis']) {
    const row = el('[data-flow="'+scene+'"]')
    assert.match(row.textContent,/默认.*2 个 MCP（1 个必需）/)
    await action(scene,'edit')
    assert.doesNotMatch(row.textContent,/Skill|技能/i)
    assert.equal(el('[aria-label="Skills"]'),null)
    assert.equal(el('[data-flow-item="network"]'),null)
    assert.equal(el('[aria-label="DTS 读单"]'),null)
    await click('[data-flow-item="tickets"] [data-ext-action=optional]')
    await action(scene,'save')
    assert.deepEqual(fixture.bindings[scene],{skills:[],mcp:['mcp-1','mcp-2'],required:[]})
  }
  await action('live-verification','edit')
  assert.match(doc.body.textContent,/内置 liveverify/)
  assert.equal(el('.flow-form [aria-label=MCP]'),null)
  await click('[aria-label="清空Skills"]')
  await action('live-verification','save')
  assert.deepEqual(fixture.bindings['live-verification'],{skills:[]})
})

test('old Skill selections and an unavailable Skill catalog leave MCP-only settings editable',async t=>{
  const {fixture,el,click,action,updates} = await mount(t)
  const scenes = ['module-analysis','branch-analysis','coverage-analysis']
  for (const scene of scenes) {
    fixture.bindings[scene] = {skills:['skill-1','skill-4','missing'],mcp:['mcp-1'],required:['mcp-1']}
  }
  fixture.unavailable.skill = '技能读取失败'
  await click('[data-ext-action=refresh]')
  for (const scene of scenes) {
    const row = el('[data-flow="'+scene+'"]')
    assert.match(row.textContent,/已指定.*1 个 MCP（1 个必需）/)
    await action(scene,'edit')
    assert.doesNotMatch(row.textContent,/Skill|技能|停用|需调整/i)
    assert.equal(el('[data-ext-action=save]').disabled,false)
    await click('[data-flow-item="source"] input')
    await action(scene,'save')
    assert.deepEqual(updates.at(-1).binding,{skills:[],mcp:['mcp-1','mcp-2'],required:['mcp-1']})
    await action(scene,'edit')
    await action(scene,'reset')
    assert.match(row.textContent,/默认.*2 个 MCP/)
    assert.doesNotMatch(row.textContent,/Skill/i)
  }
  fixture.unavailable = {mcp:'服务读取失败'}
  await click('[data-ext-action=refresh]')
  await action('branch-analysis','edit')
  assert.equal(el('[data-ext-action=save]').disabled,true)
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
  assert.doesNotMatch(doc.body.textContent,/设为分析必需|改为可选/)
  await show('extensions',false)
  fixture.unavailable.skill='技能读取失败'
  await show()
  assert.match(el('[role=alert]').textContent,/技能读取失败/)
  await action('risk-analysis','edit')
  assert.equal(el('[data-ext-action=save]').disabled,true)
  fixture.unavailable = {}
  await act(()=>win.dispatchEvent(new win.Event('pangea-bindings-changed')))
  assert.equal(el('[data-ext-action=save]').disabled,false)
  await action('risk-analysis','cancel')
  fixture.ssh.environmentId = 'removed'
  await click('[data-ext-action=refresh]')
  assert.match(el('[aria-label="SSH MCP"]').textContent,/原连接已变化/)
  await choose('SSH 环境','')
  assert.equal(fixture.ssh.environmentId,'')
})

test('build installation is explicit for archives and never offered on a standalone skill page',async t=>{
  const {win,act,show,el,click,events,updates} = await mount(t)
  await show('skills')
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
