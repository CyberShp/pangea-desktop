// Exercise the shipped client and selector policy against a saved-device fixture.
// No window API, external connection, model or SSH process is used.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'
import test from 'node:test'
import { sshPatch, sshSelection } from '../ssh-extension.js'

test('MCP page requests no device action until clicked and uses only the selected roles',async t=>{
  const require = createRequire(new URL('../../../../package.json',import.meta.url))
  const {Window} = require('happy-dom')
  const win = new Window({url:'http://localhost/'})
  Object.assign(globalThis,{window:win,document:win.document,IS_REACT_ACT_ENVIRONMENT:true})
  const React = require('react')
  const {createRoot} = require('react-dom/client')
  const doc = win.document
  const root = createRoot(doc.body.appendChild(doc.createElement('div')))
  const stamp = '2026-12-26T12:34:00.000Z'
  let choices = [
    {id:'one',name:'主机一',updatedAt:stamp,targets:['host']},
    {id:'two',name:'设备组合',updatedAt:stamp,targets:['host','array']},
  ]
  const calls = [], config = {}
  let revision = 0,plugin,skillRequests = 0
  const fetch = async (url,init={}) => {
    const input = init.body && JSON.parse(init.body)
    const ok = value=>({ok:true,json:async()=>value})
    if (url==='/api/pangea-product/native-extensions?view=skills') {
      skillRequests++
      return ok({entries:[{kind:'skill', name:'demo', managed:true, enabled:true, eligible:true, id:'demo'}],revision,unavailable:skillRequests === 1 ? {skill:'技能列表暂时无法读取，请重试。'} : {}})
    }
    if (url==='/api/pangea-product/native-extensions?view=mcp') {
      if (input) {
        assert.equal(input.revision,revision++)
        Object.assign(config,sshPatch(input))
      }
      return ok({entries:[{kind:'mcp', name:'demo', id:'demo', state:'connected', enabled:true, eligible:true}],revision,ssh:sshSelection(config)})
    }
    if (!input) {
      assert.equal(url,'/api/pangea-companion/environments?ssh_targets=1')
      return ok({ssh_targets:choices})
    }
    calls.push({url,...input})
    if (input.kind==='array') throw Error('private connection detail')
    return ok({result:{connected:true}})
  }
  const pages = {}
  win.__ModuleLoader__={load:mod=>{plugin=mod.factory(require)}}
  runInNewContext(readFileSync(new URL('../client.js',import.meta.url),'utf8'),{window:win,fetch,AbortController,AbortSignal})
  plugin.apply({
    effect:fn=>fn(), slots:{entriesOfSlot:()=>[],subscribe:()=>()=>{}},
    pangea:{registerPage:page=>{pages[page.id]=page.component}},
  })
  const act = async fn=>React.act(async()=>{fn();await new Promise(r=>setTimeout(r,0))})
  t.after(async()=>{await act(()=>root.unmount());await win.happyDOM.close()})
  const selector = ()=>doc.querySelector('[aria-label="SSH 环境"]')
  const card = ()=>doc.querySelector('[aria-label="SSH MCP"]')
  const button = text=>[...card().querySelectorAll('button')].find(n=>n.textContent===text)
  const click = async name=>act(()=>button(name).click())
  const select = async id=>act(()=>{
    selector().value=id
    selector().dispatchEvent(new win.Event('change',{bubbles:true}))
  })
  await act(()=>root.render(React.createElement(pages.mcp,{renderFactorySlot:()=>null})))
  assert.equal(selector().options.length,3)
  assert.equal(button('测试 SSH 连接').disabled,true)
  await select('one')
  assert.equal(selector().value,'one')
  assert.deepEqual(config,{sshId:'one',sshUpdatedAt:stamp})
  assert.doesNotMatch(doc.body.textContent,/授权|撤销/)
  assert.equal(doc.querySelector('[data-ext-action="require"],[data-ext-action="optional"]'),null)
  assert.doesNotMatch(doc.body.textContent,/分析必需|改为可选|各分析场景|新分析自动使用/)
  assert.equal(card().querySelectorAll('button').length,1)
  assert.equal(calls.length,0)
  await click('测试 SSH 连接')
  assert.deepEqual(calls,[{url:'/api/pangea-companion/environments',action:'test_ssh_target',environmentId:'one',environmentUpdatedAt:stamp,kind:'host'}])
  assert.match(card().textContent,/测试主机已连接/)
  await select('two')
  assert.deepEqual(config,{sshId:'two',sshUpdatedAt:stamp})
  assert.equal(calls.length,1)
  await click('测试 SSH 连接')
  assert.deepEqual(calls.slice(1).map(x=>[x.environmentId,x.kind]),[['two','host'],['two','array']])
  assert.match(card().textContent,/存储阵列连接失败/)
  assert.doesNotMatch(card().textContent,/private connection detail/)
  choices[1].updatedAt = '2026-12-27T12:34:00.000Z'
  await act(()=>doc.querySelector('[data-ext-action="refresh"]').click())
  assert.equal(button('测试 SSH 连接').disabled,true)
  assert.match(card().textContent,/原连接已变化/)
  await select('two')
  assert.equal(config.sshUpdatedAt,choices[1].updatedAt)
  await select('')
  assert.equal(config.sshId,'')
  assert.equal(calls.length,3)
  await act(()=>root.render(React.createElement(pages.skills,{renderFactorySlot:()=>null})))
  assert.match(doc.body.textContent,/技能列表暂时无法读取/)
  assert.equal(doc.querySelector('[data-ext-action="install"]'),null)
  await act(()=>doc.querySelector('[data-ext-action="retry"]').click())
  assert.equal(skillRequests,2)
  assert.ok(doc.querySelector('[data-ext-action="install"]'))
  assert.equal(doc.querySelector('[data-ext-action="retry"]'),null)
  assert.ok(doc.querySelector('[data-ext-action="disable"]'))
  assert.doesNotMatch(doc.body.textContent,/授权|撤销/)
  assert.equal(doc.querySelectorAll('[data-ext-item=demo] button').length,1)
})
