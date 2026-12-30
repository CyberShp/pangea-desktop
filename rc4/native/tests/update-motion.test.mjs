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
class Panel extends EventEmitter {
  constructor(options) {
    super()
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
const {progressText,updateView,motionURL,playOpening,motionWindow}=await import('../../../src/main/motion.ts')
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

test('native city matches a four second loop with visible, moving colours',()=>{
  const first=renderFrame(0), later=renderFrame(40)
  assert.equal(first.length,480*192*3)
  assert.ok(first[0]>100)
  assert.deepEqual(first,renderFrame(80))
  assert.notDeepEqual(first,later)
  assert.ok(first.some(v=>v>235))
})

test('active film fits the data URL budget, with no remote assets or interactive controls',()=>{
  const data=(name,mime)=>'data:'+mime+';base64,'+readFileSync(new URL('../../../src/main/motion/'+name,import.meta.url)).toString('base64')
  const city=data('skyline.jpg','image/jpeg')
  for(const mode of ['launch','update']){
    const body=html.replace('__CITY__',city)
      .replace('__POSTER__',mode==='launch'?data('chip.jpg','image/jpeg'):city)
      .replace('__CLIP__',data(mode+'.webm','video/webm'))
    const url=motionURL(body,mode)
    assert.ok(url.length<2*1024*1024)
    assert.doesNotMatch(body,/<(?:a|button|input)\b|<video[^>]*\scontrols\b|https?:\/\//)
    assert.match(body,/media-src data:/)
    assert.match(body,/src="data:video\/webm;base64,/)
    assert.match(body,/prefers-reduced-motion/)
  }
})

test('a delayed first paint starts the full no-skip interval, then waits for the last frame',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const win=motionWindow()
  assert.equal(win.options.closable,false)
  assert.equal(win.options.minimizable,false)
  assert.equal(win.options.backgroundColor,'#f5f8fc')
  const done=Promise.withResolvers()
  win.webContents.executeJavaScript=async js=>{win.events.push(js);return done.promise}
  const opening=playOpening(win,html,()=>win.events.push('show')).then(()=>win.events.push('done'))
  win.load.resolve()
  t.mock.timers.tick(3200)
  await tick()
  assert.deepEqual(win.events,[])
  win.emit('ready-to-show')
  await tick()
  assert.deepEqual(win.events,['show','window.playLaunch()'])
  t.mock.timers.tick(8100)
  await tick()
  assert.equal(win.events.length,2)
  done.resolve()
  await opening
  assert.equal(win.events.at(-1),'done')
})

test('no early release for reduced motion or decode failure, bounded wait on a hung film',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  for(const mode of ['reduced','failed','hung']){
    const win=motionWindow()
    win.webContents.executeJavaScript=async ()=>{
      if(mode==='failed') throw Error('decoder')
      if(mode==='hung')return new Promise(()=>{})
    }
    const opening=playOpening(win,html,()=>{}).then(()=>win.events.push('done'))
    win.load.resolve();win.emit('ready-to-show')
    await tick()
    t.mock.timers.tick(mode==='hung'?11999:7999)
    await tick()
    assert.deepEqual(win.events,[])
    t.mock.timers.tick(1)
    await opening
    assert.deepEqual(win.events,['done'])
  }
})

test('a splash that cannot paint never resurfaces after the startup timeout',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const win=motionWindow()
  const opening=playOpening(win,html,()=>win.events.push('show'))
  t.mock.timers.tick(5000)
  await opening
  win.load.resolve()
  win.emit('ready-to-show')
  await tick()
  assert.deepEqual(win.events,[])
})

test('the launch page keeps a still city on media failure or reduced motion and shows late host feedback',async()=>{
  for(const mode of ['ended','error','rejected','reduced']){
    const window=new Window({settings:{disableJavaScriptEvaluation:true}})
    try{
      const {document}=window
      document.write(html.replace('__MODE__','launch'))
      const video=document.querySelector('video')
      let started=false, waiting
      video.play=async()=>{started=true;if(mode==='rejected')throw Error('decoder unavailable')}
      runInNewContext(document.querySelector('script').textContent,{
        document,window,matchMedia:()=>({matches:mode==='reduced'}),
        setTimeout(fn,ms){assert.equal(ms,8400);waiting=fn}
      })
      assert.equal(started,false)
      const completion=window.playLaunch()
      assert.equal(started,mode!=='reduced')
      if(mode==='ended'||mode==='error'){
        assert.equal(video.hidden,false)
        video.dispatchEvent(new window.Event(mode))
      }
      await completion
      assert.equal(video.hidden,true)
      assert.equal(document.body.classList.contains('waiting'),false)
      waiting()
      assert.equal(document.body.classList.contains('waiting'),true)
      assert.equal(document.querySelector('#waiting').textContent,'正在准备工作台…')
    }finally{window.happyDOM.close()}
  }
})

test('application motion preference suppresses launch and update films on a standard-motion system',async()=>{
  for (const mode of ['launch','update']) {
    const page=decodeURIComponent(motionURL(html.replace('__MOTION__','quiet'),mode).split(',')[1])
    const window=new Window({settings:{disableJavaScriptEvaluation:true}})
    try {
      const {document}=window
      document.write(page)
      const clip=document.querySelector('video')
      let plays=0
      clip.play=async()=>{plays++}
      runInNewContext(document.querySelector('script').textContent,{
        document,window,performance,devicePixelRatio:1,setTimeout(){},matchMedia:()=>({matches:false})
      })
      if(mode==='launch')await window.playLaunch()
      assert.equal(plays,0)
      assert.equal(clip.hidden,true)
    } finally { window.happyDOM.close() }
  }
})

test('launch and update share the saved wait symbol and can keep a still backdrop independently',async()=>{
  const shapes = new Set()
  for(const mode of ['launch','update']) for(const shape of ['moon','ripple','rose','orbit']) {
    const view=new Window({settings:{disableJavaScriptEvaluation:true}})
    try {
      const {document}=view
      document.write(html.replace('__MODE__',mode).replace('__BACKGROUND__','off').replace('__SHAPE__',shape)
        .replace('__SPEED__','brisk').replace('__MOTION__','full'))
      const clip=document.querySelector('video')
      let plays=0
      clip.play=async()=>{plays++}
      runInNewContext(document.querySelector('script').textContent,{
        document,window:view,matchMedia:()=>({matches:false}),setTimeout(){},
      })
      if(mode==='launch') {
        await view.playLaunch()
        assert.equal(document.body.classList.contains('still'),true)
        view.showWorkbenchWait()
        assert.match(document.querySelector('#waiting').textContent,/正在载入/)
      }
      assert.equal(document.body.dataset.speed,'brisk')
      assert.equal(plays,0)
      assert.equal(clip.hidden,true)
      assert.equal(document.querySelectorAll('.petals path').length,2)
      const d=document.querySelector('.petals path').getAttribute('d')
      assert.ok(d.startsWith('M')&&!d.includes('NaN'))
      if(mode==='launch')shapes.add(d)
    } finally {view.happyDOM.close()}
  }
  assert.equal(shapes.size,4)
})
