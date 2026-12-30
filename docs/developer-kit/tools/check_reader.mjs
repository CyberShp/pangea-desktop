// Optional maintainer test. Uses the host's existing happy-dom dependency.
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const {Window} = require('happy-dom')
const html = readFileSync(new URL('../PANGEA-Developer-Manual.html',import.meta.url), 'utf8')
const code = html.match(/<script>([\s\S]+)<\/script>/)[1]
for(const width of [1440,390]){
  const win = new Window({url:'https://offline.invalid/', width})
  try {
    const doc=win.document
    doc.write(html.replace(/<script>[\s\S]+<\/script>/,''))
    const select=s=>doc.querySelector(s)
    runInNewContext(code, {document:doc, window:win, location:win.location, navigator:win.navigator,
      setTimeout, decodeURIComponent})
    const current=()=>select('section.current')?.id
    const search=q=>{
      select('#q').value=q
      select('#q').dispatchEvent(new win.Event('input'))
    }
    assert.equal(current(),'home')
    assert.equal(doc.querySelectorAll('[data-code]').length,69)
    select('#menu').click()
    assert.ok(doc.body.classList.contains('show'))
    search('no_such_string_' + Date.now())
    assert.ok(select('#hits .empty'))
    search('coverage_query.py')
    assert.ok(select('#hits a[href="#ana-01"]'))
    search('BUILD-01')
    assert.equal(select('#hits a').hash,'#build-01')
    select('#hits a').click()
    win.dispatchEvent(new win.Event('hashchange'))
    assert.equal(current(),'build-01')
    assert.ok(!doc.body.classList.contains('show'))
    for(const page of doc.querySelectorAll('section[data-code]')){
      win.location.hash='#'+page.id
      win.dispatchEvent(new win.Event('hashchange'))
      assert.equal(current(),page.id)
      assert.equal(doc.querySelectorAll('section.current').length,1)
    }
    search('ANA-01')
    select('#q').dispatchEvent(new win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}))
    win.dispatchEvent(new win.Event('hashchange'))
    assert.equal(current(),'ana-01')
    doc.dispatchEvent(new win.KeyboardEvent('keydown',{key:'Escape'}))
    assert.equal(select('#q').value,'')
    console.log('Reader DOM: 69 routes, search, menu, keyboard OK',width)
  } finally {
    await win.happyDOM.close()
  }
}
