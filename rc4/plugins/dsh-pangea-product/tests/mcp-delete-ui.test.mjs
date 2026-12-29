// Exercise both entry points through the shipped product component. The
// Connectors slot is a stand-in for the native, already-confirmed detail form.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'
import test from 'node:test'

test('MCP list and native detail remove the selected custom service through the same policy route', async t => {
  const require = createRequire(new URL('../../../../package.json',import.meta.url))
  const {Window} = require('happy-dom')
  const win = new Window({url:'http://localhost/'})
  Object.assign(globalThis,{window:win,document:win.document,IS_REACT_ACT_ENVIRONMENT:true})
  const React = require('react')
  const doc = win.document
  const root = require('react-dom/client').createRoot(doc.body.appendChild(doc.createElement('div')))
  const act = fn => React.act(async () => { fn(); await new Promise(resolve => setTimeout(resolve,0)) })
  t.after(async () => { await act(() => root.unmount()); await win.happyDOM.close() })
  let revision = 2
  let rows = [
    {kind:'mcp', name:'work', id:'opaque-A', state:'connected', eligible:true, required:true, deletable:true},
    {kind:'mcp', name:'offline', id:'opaque-B', state:'failed', deletable:true},
    {kind:'mcp', name:'paused', id:'opaque-C', state:'off', deletable:true},
    {kind:'mcp', name:'bundled', state:'connected', deletable:false},
  ]
  const mutations = []
  const fetch = async (url,init={}) => {
    assert.equal(url, '/api/pangea-product/native-extensions?view=mcp')
    if (init.body) {
      const change = JSON.parse(init.body)
      mutations.push(change)
      rows = rows.filter(row => row.id !== change.id)
      revision++
    }
    return {ok:true, json: async () => ({entries:rows, revision, unavailable:{}})}
  }
  let plugin, page, slot
  const state = { revision:'connector-r1', servers:[
    {id:'native-id',name:'work',inherited:false},
    {id:'paused-id',name:'paused',inherited:false},
    {id:'bundled-id',name:'bundled',inherited:true},
  ] }
  const h = React.createElement
  const native = {
    component: ({remove}) => h('section',{'data-custom-servers':true},
      h('button',{id:'detail',onClick:()=>remove('native-id')},'删除'),
      h('ul',null,...rows.filter(row => ['paused','bundled'].includes(row.name)).map(({name}) =>
        h('li',{key:name,'data-custom-server':name},
          h('div',null,h('button',null,'设置'),h('button',{role:'switch'},'开关')))))),
  }
  win.__ModuleLoader__ = { load:mod => { plugin = mod.factory(require) } }
  runInNewContext(readFileSync(new URL('../client.js',import.meta.url),'utf8'),
    {window:win,document:doc,MutationObserver:win.MutationObserver,fetch,AbortController,AbortSignal,setTimeout,clearTimeout})
  plugin.apply({
    effect:fn=>fn(),
    slots:{
      entriesOfSlot:key => key === 'connectors.custom' ? [native] : [], subscribe:()=>()=>{},
      registerFactory: (_,render) => {slot=render; return ()=>{}},
    },
    pangea:{registerPage:definition=>{if (definition.id === 'mcp') page=definition.component}},
  })
  const renderFactorySlot = (name,props) => name === 'pangea.mcp.servers' ? React.createElement(slot,{
    ...props, useCustomServers: selector=>selector(state), t:key=>key,
    remove:()=>assert.fail('native removal must not bypass analysis policy cleanup'),
  }) : null
  await act(()=>root.render(React.createElement(page,{renderFactorySlot})))
  const item = name=>doc.querySelector('[data-ext-item='+name+']')
  const action = (name,key)=>item(name)?.querySelector('[data-ext-action="'+key+'"]')
  assert.ok(!action('bundled','delete'))
  assert.ok(action('work','delete'))
  await act(()=>action('offline','delete').click())
  assert.equal(mutations.length,0)
  await act(()=>action('offline','cancel-delete').click())
  assert.equal(mutations.length,0)
  await act(()=>action('offline','delete').click())
  await act(()=>action('offline','confirm-delete').click())
  assert.deepEqual(mutations,[{action:'delete-mcp',id:'opaque-B',revision:2}])
  assert.equal(item('offline'),null)
  const nativeAction = key => doc.querySelector('[data-custom-server=paused] [data-ext-action="'+key+'"]')
  assert.equal(action('paused','delete'),null)
  assert.ok(!doc.querySelector('[data-custom-server=bundled] [data-ext-action=delete]'))
  await act(()=>nativeAction('delete').click())
  await act(()=>nativeAction('confirm-delete').click())
  assert.equal(mutations[1].id,'opaque-C')
  assert.equal(item('paused'),null)
  await act(()=>doc.querySelector('#detail').click())
  assert.deepEqual(mutations[2],{action:'delete-mcp',id:'opaque-A',revision:4,connectorRevision:'connector-r1'})
  assert.equal(item('work'),null)
  assert.ok(item('bundled'))
})
