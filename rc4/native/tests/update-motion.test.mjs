import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import { renderFrame } from '../../../scripts/render-update-motion.mjs'

const html=readFileSync(new URL('../../../src/main/launch-splash.html',import.meta.url),'utf8')
let latest
class Panel {
  constructor(options) {
    this.options=options
    this.load=Promise.withResolvers()
    this.events=[]
    this.webContents=Object.assign(new EventEmitter(),{
      session:{setPermissionRequestHandler(){}}, setWindowOpenHandler(){},
      executeJavaScript:async source=>{ this.events.push(JSON.parse(source.slice('window.paintUpdate('.length,-1))) }
    })
    latest=this
  }
  removeMenu(){}
  loadURL(url){this.url=url;return this.load.promise}
  showInactive(){this.events.push('show')}
  isMinimized(){return false}
  hide(){this.events.push('hide')}
  isDestroyed(){return this.closed}
  destroy(){this.closed=true}
}
globalThis.motionPanel=Panel
const hooks=registerHooks({resolve(id,ctx,next){
  return id==='electron'?{shortCircuit:true,url:'data:text/javascript,export%20const%20BrowserWindow%3DglobalThis.motionPanel'}:next(id,ctx)
}})
const {progressText,updateView,motionURL}=await import('../../../src/main/motion.ts')
hooks.deregister()
delete globalThis.motionPanel

test('startup and update share an offline, nonce-authorized document with a reduced-motion fallback',()=>{
  const page=decodeURIComponent(motionURL(html,'launch').split(',')[1])
  const nonce=page.match(/script-src 'nonce-([^']+)'/)[1]
  assert.ok(page.includes('<script nonce="'+nonce+'">'))
  assert.ok(!motionURL(html,'update').includes(encodeURIComponent(nonce)))
  assert.match(page,/data-mode="launch"/)
  assert.match(page,/default-src 'none'/)
  assert.doesNotMatch(page,/<(?:script|img|link)\b[^>]*(?:src|href)=/)
  const window=new Window({settings:{disableJavaScriptEvaluation:true}})
  try{
    const {document}=window
    document.write(page)
    const run=()=>runInNewContext(document.querySelector('script').textContent,{
      document,window,performance,devicePixelRatio:1,
      matchMedia:()=>({matches:true,addEventListener(){}}),
      requestAnimationFrame(){assert.fail('reduced motion must not loop')},cancelAnimationFrame(){}
    })
    run()
    window.paintUpdate(progressText({phase:'download',version:'5.1.2',bytes:1048576,total:4194304,rate:524288}))
    assert.match(document.querySelector('#status').textContent,/5\.1\.2.*25%/)
    assert.match(document.querySelector('#amount').textContent,/1.0 MB \/ 4.0 MB.*512.0 KB\/s/)
    const track=document.querySelector('#track')
    assert.equal(track.getAttribute('aria-valuenow'),'25')
    window.paintUpdate(progressText({phase:'prepare'}))
    assert.equal(track.hasAttribute('aria-valuenow'),false)
    assert.ok(track.classList.contains('pending'))
  }finally{window.happyDOM.close()}
})

test('a delayed first paint cannot cover a question or resurrect a closed update',async()=>{
  const parent={isDestroyed:()=>false}
  const view=updateView(parent,html)
  const panel=latest
  assert.deepEqual(panel.options.webPreferences,{sandbox:true,contextIsolation:true,nodeIntegration:false,partition:'pangea-splash'})
  assert.match(decodeURIComponent(panel.url),/data-mode="update"/)
  view.show({phase:'checking'})
  view.hide()
  panel.load.resolve()
  await tick()
  assert.deepEqual(panel.events,['hide'])
  view.show({phase:'import',bytes:1,total:10})
  view.show({phase:'import',bytes:8,total:10})
  await tick()
  assert.equal(panel.events.at(-2).fraction,.8)
  assert.equal(panel.events.at(-1),'show')
  view.show({phase:'verify',bytes:0,total:10})
  view.hide()
  await tick()
  assert.equal(panel.events.at(-1),'hide')
  view.destroy()
  assert.ok(panel.closed)
  const late=updateView(parent,html)
  late.show({phase:'checking'})
  late.destroy()
  latest.load.resolve()
  await tick()
  assert.deepEqual(latest.events,[])
})

test('a failed motion document closes without blocking the update',async()=>{
  const view=updateView({isDestroyed:()=>false},html)
  view.show({phase:'checking'})
  latest.load.reject(new Error('cannot paint'))
  await tick()
  assert.ok(latest.closed)
  view.destroy()
})

test('native motion matches a six second loop with visible, moving colours',()=>{
  const first=renderFrame(0), later=renderFrame(40)
  assert.equal(first.length,144*144*3)
  assert.equal(first[0],0)
  assert.deepEqual(first,renderFrame(120))
  assert.notDeepEqual(first,later)
  assert.ok(first.some(v=>v>235))
})
