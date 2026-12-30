import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { adaptWaitFeedback, waitBundles } from '../../../scripts/install-wait-feedback.mjs'

// Exercise the translated conditional children in isolation. No native host,
// network, user settings or copy of a third party bundle is required.
const react_jsx_runtime = { jsx:(tag,props)=>({tag,...props}),jsxs:(tag,props)=>({tag,...props}) }
const pdf = '({className:PdfBody_module_css_default.placeholder,role:`status`,"aria-label":t(`rendering`)})'
const row = '({className:QueueDock_module_css_default.lead,"aria-hidden":true,children:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconQueueOutlineRegular,{})})'
test('staging rejects missing, duplicated and syntactically incompatible waits', () => {
  for (const name of waitBundles) assert.throws(()=>adaptWaitFeedback(name,'void 0'),/wait marker/)
  assert.throws(()=>adaptWaitFeedback('sidebar-documentpreview:pdf',pdf+';'+pdf),/2\/1/)
  assert.throws(()=>adaptWaitFeedback('sidebar-documentpreview:pdf',pdf+')'),SyntaxError)
})
test('pdf render feedback is idempotent and only decorates the requested page',()=>{
  const name='sidebar-documentpreview:pdf'
  const once=adaptWaitFeedback(name,'requested?'+pdf+':({className:PdfBody_module_css_default.placeholder})')
  assert.equal(adaptWaitFeedback(name,once),once)
  const render=requested=>runInNewContext(once,{requested,react_jsx_runtime,PdfBody_module_css_default:{placeholder:'page'},t:k=>'label-'+k})
  assert.equal(render(false).children,undefined)
  assert.equal(render(true)['aria-label'],'label-rendering')
  assert.equal(render(true).children.mode,'working')
  assert.equal(render(true).children['aria-hidden'],'true')
})
test('local submissions change from sending to queued only on admission',()=>{
  const source=adaptWaitFeedback('conversation','['+[row,row,row].join(',')+']')
  const render=pendingQueue=>runInNewContext(source,{pendingQueue,QueueDock_module_css_default:{lead:'lead'},react_jsx_runtime})
  assert.ok(render([{}]).every(r=>r.children.mode==='working'))
  assert.ok(render([]).every(r=>r.children.mode==='queued'))
})
