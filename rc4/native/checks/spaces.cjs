const assert = require('node:assert/strict')
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join, relative } = require('node:path')

module.exports = async ({web, home, step, sleep, until, counts, errors}, restore = false) => {
  const wsName = '飞行控制项目'
  const sessionName = '项目接口讨论'
  const proof = join(home, 'managed-spaces.json')
  const js = text => web.executeJavaScript(text)
  const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const wait = async (name, condition) => {
    step(name)
    return until(() => js(condition))
  }
  const read = selector => js(query(selector) + '?.innerText')
  const text = (selector, value) => query(selector) + '?.innerText.includes(' + JSON.stringify(value) + ')'
  const checkShell = async () => {
    assert.equal(await js("document.querySelectorAll('[data-pangea-product-nav]').length"), 1)
    assert.doesNotMatch(await read('body'), /DeepSeek Harness|深度求索|加载失败|未能加载|出现了问题/i)
  }
  const shot = async key => {
    await sleep(300)
    await checkShell()
    writeFileSync(join(home, (restore ? 'restored-' : '') + key + '.png'), (await web.capturePage()).toPNG())
  }
  const click = async (name, selector) => {
    const point = await wait(name, '(() => {const b=' + query(selector) + ';' +
      "if (!b || b.disabled || !b.offsetWidth) return null;" +
      "b.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});" +
      'const r=b.getBoundingClientRect(), x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);' +
      'return b.contains(document.elementFromPoint(x,y)) && {x,y}})()')
    web.sendInputEvent({type:'mouseMove',...point})
    for (const type of ['mouseDown','mouseUp']) web.sendInputEvent({type,...point,button:'left',clickCount:1})
    await sleep(190)
  }
  const rail = '[data-pangea-product-nav]'
  const page = id => '[data-pangea-spaces="' + id + '"]'
  const workspace = async () => {
    // Native chat has no project header. Return via the PANGEA mark first.
    if (!await js(query('button[data-pangea-project]') + '?.offsetWidth')) {
      await click('open-product', rail + ' button[aria-label=PANGEA]')
    }
    await click('open-project-switcher', 'button[data-pangea-project]')
    await wait('ready-workspaces', query(page('workspaces')) + '?.offsetWidth > 0')
  }
  const sessions = async () => {
    await workspace()
    await action(page('workspaces'), 'history')
    await wait('ready-sessions', query(page('sessions')) + '?.offsetWidth > 0')
  }
  const action = (selector, key) => click('action-' + key, selector + ' [data-space-action="' + key + '"]')
  const editText = async (selector, value) => {
    await click('focus-' + selector, selector)
    await js(query(selector) + '.select()')
    await web.insertText(value)
    await wait('typed-' + value, query(selector) + '.value===' + JSON.stringify(value))
  }
  const rename = async (selector, label, value) => {
    await action(selector, 'rename')
    await editText(selector + ' input[aria-label="' + label + '"]', value)
    await action(selector, 'save')
    await wait('name-' + value, text(selector, value))
  }
  const chat = async () => {
    await wait('native-chat', "!document.querySelector('[data-pangea-page]') && !!document.querySelector('textarea, [contenteditable=true]')")
    await checkShell()
  }
  const active = attr => page(attr === 'session' ? 'sessions' : 'workspaces') + ' [data-' + attr + '-id][data-current=true]'
  const specific = (attr, id) => '[data-' + attr + '-id="' + id + '"]'
  const idOf = attr => wait('current-' + attr, query(active(attr)) + '?.getAttribute("data-' + attr + '-id")')
  await wait('ready', "!!document.querySelector('[data-pangea-page=workbench]')")
  await workspace()
  if (restore) {
    const stored = JSON.parse(readFileSync(proof, 'utf8'))
    await wait('same-workspace', text(specific('workspace', stored.added), wsName))
    await shot('workspaces')
    await action(specific('workspace', stored.added), 'open')
    await chat()
    await sessions()
    await wait('same-session', text(specific('session', stored.session), sessionName))
    await shot('sessions')
    await action(specific('session', stored.session), 'open')
    await chat()
    assert.equal(counts.pickerRequests, 0)
    assert.deepEqual(errors, [])
    return {...stored, restoredWorkspace:true, restoredSession:true}
  }
  const original = await idOf('workspace')
  await sessions()
  const blankId = await idOf('session')
  const blankRow = specific('session', blankId)
  assert.equal(await js("document.querySelectorAll('[data-pangea-spaces=sessions] [data-session-id]').length"), 1)
  await action(blankRow, 'archive')
  await action(blankRow, 'confirm')
  await wait('last-session-archived', '!' + query(blankRow))
  await shot('no-current-session')
  await sessions()
  await click('last-session-archive', '[data-space-section=archive]')
  await action(blankRow, 'restore')
  await chat()
  await sessions()
  assert.equal(await idOf('session'), blankId)
  await workspace()
  mkdirSync(join(home,'demo-workspace'), {recursive:true})
  await action(page('workspaces'), 'add')
  assert.equal(counts.pickerRequests, 1)
  assert.equal(await js("document.querySelectorAll('[data-workspace-id]').length"), 1)
  await action(page('workspaces'), 'add')
  await chat()
  assert.equal(counts.pickerRequests, 2)
  await click('return-from-external-chat', rail + ' button[aria-label=PANGEA]')
  await wait('external-workbench-ready', text('[data-pangea-system-state]', '数据空间已就绪'))
  step('external-workbench-project')
  const project = join(home,'demo-workspace')
  // The header uses a custom hint. Verify both the actual workspace and the
  // path shown to the user, independently of the browser's native tooltip.
  const header = query('button[data-pangea-project]')
  const currentPath = await js(header + '.dataset.pangeaWorkspace')
  assert.ok(currentPath)
  assert.equal(relative(project, currentPath), '')
  assert.equal(await js(header + '.dataset.pangeaHint'), currentPath)
  assert.equal(relative(join(home,'work'), await js('globalThis.__PANGEA_WORKBENCH__.root')), '')
  assert.equal(existsSync(join(project,'pangea-data')), false)
  assert.equal(existsSync(join(project,'.agents','pangea','dsh.md')), false)
  assert.deepEqual(errors, [])
  await workspace()
  const added = await idOf('workspace')
  assert.notEqual(added, original)
  const addedRow = specific('workspace', added)
  await rename(addedRow, '工作区名称', wsName)
  await shot('workspaces')
  await action(addedRow, 'create')
  await chat()
  await sessions()
  const session = await idOf('session')
  const row = specific('session', session)
  await rename(row, '会话名称', sessionName)
  await action(row,'pin')
  await wait('pinned',text(row, '取消置顶'))
  await shot('sessions')
  await action(row,'unpin')
  const search = page('sessions') + ' input[type=search]'
  await editText(search, '项目接口')
  await wait('search-hit', text(row, sessionName))
  await editText(search, '无此记录')
  await wait('search-miss', text(page('sessions'),'没有匹配的会话'))
  await action(page('sessions'), 'clear')
  await action(row,'open')
  await chat()
  await shot('conversation')
  await workspace()
  await action(specific('workspace', original), 'open')
  await chat()
  await workspace()
  assert.equal(await idOf('workspace'), original)
  await sessions()
  assert.notEqual(await idOf('session'), session)
  await action(row,'archive')
  await action(row,'confirm')
  await wait('archived', '!' + query(row))
  await click('see-archive', '[data-space-section=archive]')
  await wait('archive-visible', text(row, sessionName))
  await shot('archive')
  await action(row,'restore')
  await wait('unarchived', '!' + query(row))
  await click('back-to-active', '[data-space-section=live]')
  await wait('live-again', text(row, sessionName))
  await click('new-conversation', rail + ' button[aria-label=新建会话]')
  await chat()
  await click('back-to-workbench', rail + ' button[aria-label=PANGEA]')
  await wait('returned', "!!document.querySelector('[data-pangea-page=workbench]')")
  await checkShell()
  assert.deepEqual(errors, [])
  const stored = { original, added, session, renamed:true, lastSessionRestored:true, archiveAndRestore:true, search:true, pinAndUnpin:true, workspaceSwitch:true }
  writeFileSync(proof, JSON.stringify(stored,null,2))
  return stored
}
