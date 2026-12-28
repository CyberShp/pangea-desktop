import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import { productFrameScript, readyProductFrame } from '../../../src/main/product-frame.ts'

const nav = '<aside data-pangea-product-nav></aside>'
const home = '<main data-pangea-page="workbench"><div data-pangea-product-content><section data-workflow="home"></section></div></main>'
const chat = id => '<section data-conversation-content data-conversation-region="chat" data-conversation-session="'+id+'"><textarea></textarea></section>'

async function frame(html, afterPaint) {
  const window = new Window()
  try {
    const {document} = window
    document.body.innerHTML = html
    // DOM emulation has no layout. Supply dimensions for the visibility probe.
    for (const element of document.querySelectorAll('*')) Object.defineProperties(element,{
      offsetWidth:{get(){return this.hasAttribute('data-zero-width') ? 0 : 200}},
      offsetHeight:{get(){return 100}},
      checkVisibility:{value(){return this.style.visibility !== 'hidden'}},
    })
    const requestAnimationFrame = cb => {
      afterPaint?.(document)
      queueMicrotask(cb)
    }
    return await runInNewContext(productFrameScript,{document,requestAnimationFrame})
  } finally { await window.happyDOM.close() }
}

test('a visible DSH composer, sidebar, project picker or empty shell cannot release the splash',async()=>{
  for (const partial of [
    chat('first'), nav, nav+chat('first'), home, nav+'<main data-pangea-page="workspaces"></main>',
    nav+'<main data-pangea-page="workbench"><div data-pangea-product-content></div></main>',
    nav+'<div inert>'+home+'</div>', nav+'<div hidden>'+home+'</div>',
    nav+home.replace('data-workflow','style="visibility:hidden" data-workflow'),
    nav+home.replace('data-workflow','data-zero-width data-workflow'),
  ]) assert.equal(readyProductFrame(await frame(partial)),false,partial)
})

test('the workbench must survive paint, including with collapsed navigation',async()=>{
  assert.ok(readyProductFrame(await frame(nav+home)))
  assert.ok(readyProductFrame(await frame('<button data-pangea-leading></button>'+home)))
  const transient = await frame(nav+home, document=>document.querySelector('main').hidden=true)
  assert.equal(readyProductFrame(transient),false)
})

test('recovery only allows the requested conversation or the workbench fallback',async()=>{
  const match = await frame(nav+chat('target'))
  assert.equal(readyProductFrame(match),false)
  assert.equal(readyProductFrame(match,'other'),false)
  assert.equal(readyProductFrame(match,'target'),true)
  assert.equal(readyProductFrame(await frame(nav+home),'archived'),true)
  assert.equal(readyProductFrame(await frame(nav+chat('target')+chat('other')),'target'),false)
  const changed = await frame(nav+chat('initial'), document=>{
    document.querySelector('section').dataset.conversationSession='target'
  })
  assert.equal(readyProductFrame(changed,'target'),false)
})
