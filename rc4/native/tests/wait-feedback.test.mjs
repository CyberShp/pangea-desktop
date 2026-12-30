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

function chatFixture() {
  const old='/* pangea-wait:rc5:2 */'
  const system='typeof matchMedia===`function`&&matchMedia(`(prefers-reduced-motion: reduce)`).matches'
  const fixture='const AssistantMarkdown=(0,react.memo)(function AssistantMarkdown({streaming,interrupted,groupPart}){return {className:AssistantMarkdown_module_css_default.root,"data-streaming":streaming||void 0,children:"正文"}});'
    +'function chat(isOpen,running,reading,viewport,transcriptView){const previousView=(0,react.useRef)(transcriptView);}'
    +'function quiet(){return ['+Array(4).fill(system).join(',')+']}'
    +'function full(){return typeof matchMedia!==`function`||!matchMedia(`(prefers-reduced-motion: reduce)`).matches} AssistantMarkdown'
  return {old,fixture}
}
test('the prior chat adapter upgrades in place and only binds live assistant prose',()=>{
  const {old,fixture}=chatFixture()
  const upgraded=adaptWaitFeedback('chat',old+fixture)
  assert.equal(adaptWaitFeedback('chat',upgraded),upgraded)
  assert.throws(()=>adaptWaitFeedback('chat',old+fixture+fixture),/wait marker/)
  const render=runInNewContext(upgraded,{react:{memo:f=>f},AssistantMarkdown_module_css_default:{root:'body'}})
  for (const props of [{},{streaming:true,interrupted:true},{streaming:true,groupPart:'reasoning'}]) {
    assert.equal(render(props).ref,null)
    assert.equal(render(props)['data-pangea-live-prose'],undefined)
  }
  const view=render({streaming:true,groupPart:'response'})
  assert.equal(view.children,'正文')
  assert.equal(view['data-pangea-live-prose'],true)
  assert.equal(view.ref,render({streaming:true}).ref)
  const element=new EventTarget()
  element.ownerDocument={defaultView:{AbortController,CustomEvent}}
  let signal
  element.addEventListener('pangea:live-prose',event=>signal=event.detail)
  const release=view.ref(element)
  assert.equal(signal.aborted,false)
  release()
  assert.equal(signal.aborted,true)
})

test('chat stops following once per live turn and respects both sources of reduced motion',()=>{
  const {old,fixture}=chatFixture()
  const win=new EventTarget(), dataset={pangeaFollow:'manual'}
  win.document={documentElement:{dataset}}
  let stop, system=false
  const react={memo:f=>f,useRef:()=>{},useLayoutEffect:fn=>{stop=fn()}}
  const app=runInNewContext(adaptWaitFeedback('chat',old+fixture)+';({chat,quiet,full})',
    {react,window:win,document:win.document,matchMedia:()=>({matches:system})})
  const actions=[]
  const reading={followingTail:true,interruptFollow:()=>actions.push('interrupt'),pauseFollowing:()=>actions.push('pause')}
  const view={motion:{cancelInput:()=>actions.push('cancel')}}
  app.chat(true,false,reading,view)
  app.chat(false,true,reading,view)
  assert.deepEqual(actions,[])
  app.chat(true,true,reading,view)
  const change=()=>win.dispatchEvent(new Event('pangea:motion-change'))
  change()
  assert.deepEqual(actions,['cancel','interrupt','pause'])
  for (const reduced of [true,false]) for(const native of [false,true]) {
    dataset.pangeaMotion=reduced?'quiet':'full'
    system=native
    assert.equal(app.full(),!reduced&&!native)
    assert.ok(app.quiet().every(v=>v===(reduced||native)))
  }
  dataset.pangeaFollow='auto'
  change()
  stop()
  dataset.pangeaFollow='manual'
  change()
  assert.equal(actions.length,3)
})
