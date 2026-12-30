const assert = require('node:assert/strict')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { checkTool } = require('./ui.cjs')

module.exports = async ({web, win, sleep, step, home, until, errors, counts}) => {
  const js = expression => web.executeJavaScript(expression)
  const query = q => 'document.querySelector(' + JSON.stringify(q) + ')'
  const rail = '[data-pangea-product-nav]'
  // These names are stable diagnostics. Selectors and page text stay local.
  const wait = async (name,q) => {
    step('visible-'+name)
    await until(() => js(`[...document.querySelectorAll(${JSON.stringify(q)})].some(e=>e.offsetWidth)`))
  }
  const shot = async name => {
    await sleep(380)
    writeFileSync(join(home,name + '.png'), (await web.capturePage()).toPNG())
  }
  const click = async (name,q) => {
    step('click-'+name)
    // During the drawer transition the button can pass the hit test and
    // still move between the pointer measurement and the native click.
    let previous
    const point = await until(async () => {
      const hit = await js(`(() => {
        const b = ${query(q)}
        if (!b || b.disabled || b.closest('[inert]') || !b.offsetWidth) return null
        b.scrollIntoView({block:'nearest', behavior:'instant'})
        const r=b.getBoundingClientRect()
        const x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2)
        return b.contains(document.elementFromPoint(x,y)) && {x,y}
      })()`)
      const stable = hit && previous?.x===hit.x && previous.y===hit.y
      previous = hit
      return stable && hit
    })
    web.sendInputEvent({type:'mouseMove', ...point})
    for (const type of ['mouseDown','mouseUp']) web.sendInputEvent({type, ...point, button:'left', clickCount:1})
    await sleep(350)
  }
  const nav = (name,label) => click('nav-'+name,rail + ' button[aria-label="' + label + '"]')
  const brand = async () => {
    const text = await js('document.body.innerText')
    assert.doesNotMatch(text,/DeepSeek Harness|探索未至之境|预览版说明|\bDSH\b(?!-)/i)
    assert.match(win.getTitle(), /PANGEA/)
    assert.match(await js('document.title'), /PANGEA/)
    assert.equal(await js('document.querySelectorAll("[data-pangea-product-nav]").length'), 1)
    const removed = '[aria-label="工作空间"], [data-destination=workbench], [data-destination=sessions], [data-destination=workspaces]'
    assert.equal(await js(query(rail) + '.querySelectorAll(' + JSON.stringify(removed) + ').length'), 0)
    if (process.platform==='win32') assert.equal(win.isMenuBarVisible(), false)
  }
  step('initial-navigation')
  await wait('workbench','[data-pangea-page=workbench]')
  await sleep(900)
  step('initial-brand')
  await brand()
  assert.doesNotMatch(await js('document.body.innerText'), /工作空间/)
  step('initial-bounds')
  const bounds = await js(`(() => {
    const nav = document.querySelector('[data-pangea-product-nav]').getBoundingClientRect()
    const main = document.querySelector('[data-pangea-page]').getBoundingClientRect()
    return {left:nav.x, width:nav.width, gap:main.x-nav.right}
  })()`)
  assert.ok(bounds.left <= 2 && bounds.width < 340 && Math.abs(bounds.gap) <= 2, JSON.stringify(bounds))
  await shot('single-nav')
  // Exercise both integrated pages in the actual installed Windows payload.
  // Never pick local files or connect to an array during the self-test.
  await nav('execution','真机核验')
  await wait('execution','[data-pangea-page=execution]')
  await nav('knowledge','团队知识库')
  await wait('knowledge','[data-pangea-page=knowledge] [data-testid=knowledge-workspace]')
  step('knowledge-picker')
  assert.equal(await js('typeof window.dshDesktopDirectoryPicker?.precision'), 'function')
  assert.equal(await js('window.dshDesktopDirectoryPicker.precision()'), null)
  // Verify the installed sidebar without starting a shell or loading an external URL.
  await checkTool({js, step, until, click}, 'knowledge', 'files', '文件')
  await wait('knowledge-after-files','[data-pangea-page=knowledge] [data-testid=knowledge-workspace]')
  // A small display starts on the icon rail. Exercise it on wide runners too.
  if (await js(query(rail)+'.dataset.pangeaNavCollapsed!=="true"')) await nav('collapse-from-knowledge','收起导航')
  await wait('compact-rail',rail+'[data-drawer=false][data-pangea-nav-collapsed=true]')
  await nav('compact-home','PANGEA')
  await wait('workbench-return','[data-pangea-page=workbench]')
  await nav('expand-after-home','展开导航')
  await wait('expanded-after-home',rail+'[data-pangea-nav-collapsed=false]')
  step('new-session-from-navigation')
  await nav('new-session','新建会话')
  await wait('chat','[data-pangea-hero]')
  await wait('composer','textarea, [contenteditable=true]')
  step('chat-brand')
  await brand()
  assert.doesNotMatch(await js('document.body.innerText'),/预览版/)
  await shot('chat')
  for (const id of ['mcp','skills']) {
    step('settings-to-'+id)
    await nav('settings','设置')
    const selector='[data-pangea-native-extensions='+id+']'
    await wait(id,selector)
    await click(id,selector)
    await wait(id,'[data-pangea-page='+id+'] [data-native-extensions='+(id==='skills'?'skill':'mcp')+']')
    await brand()
  }
  step('installed-updates')
  await nav('settings','设置')
  await wait('update-menu','.settings-nav')
  await click('updates','.settings-nav button:last-child')
  await wait('update-content','[data-pangea-update-state=installed]')
  const updateText = await js('document.querySelector(".settings-content").innerText')
  assert.match(updateText,/PANGEA Desktop/)
  assert.match(updateText,/Setup\.exe/)
  assert.doesNotMatch(updateText,/ZIP|增量补丁|未打包/)
  if (process.platform==='win32') {
    assert.match(updateText,/选择更新源/)
    assert.match(updateText,/检查更新/)
    assert.match(updateText,/导入更新包/)
    assert.match(updateText,/HTTPS/)
    await click('update-sources','[data-pangea-update-state=installed] .settings-update-actions button:nth-child(2)')
    await wait('update-sources','[data-pangea-update-state=installed] input[type=url]')
    const sources = await js('document.querySelector(".settings-content").innerText')
    assert.match(sources,/恢复默认内网源/)
    assert.match(sources,/选择共享目录清单/)
  }
  await shot('installed-updates')
  step('project-switcher')
  await click('project','button[data-pangea-project]')
  await wait('workspaces','[data-pangea-spaces=workspaces]')
  await click('history','[data-pangea-spaces=workspaces] [data-space-action=history]')
  await wait('history','[data-pangea-spaces=sessions]')
  await brand()
  await nav('history-home','PANGEA')
  await wait('workbench-from-history','[data-pangea-page=workbench]')
  step('narrow-workbench')
  win.setSize(710,780)
  await wait('narrow-sidebar',rail+'[data-drawer=true]')
  await sleep(550)
  const closed = () => js('!!' + query(rail) + '.closest("[inert]")')
  if (!await closed()) await nav('collapse','收起导航')
  await until(closed)
  await shot('narrow')
  const drawerPages = [['真机核验','execution'], ['团队知识库','knowledge'], ['MCP','mcp'], ['Skills','skills'], ['PANGEA','workbench']]
  for (const [label,view] of drawerPages) {
    step('drawer-'+view)
    await click('drawer-'+view,'[data-pangea-leading]')
    if(view==='execution') await shot('drawer')
    await nav(view,label)
    await wait(view,'[data-pangea-page='+view+']')
    step('closed-'+view)
    await until(closed)
    step('brand-'+view)
    await brand()
    await shot('narrow-'+view)
  }
  step('wide-again')
  win.setSize(1320,900)
  await wait('wide-sidebar',rail+'[data-drawer=false]')
  await sleep(500)
  if(await js(query(rail)+'.dataset.pangeaNavCollapsed==="true"')) await nav('expand','展开导航')
  await wait('wide-expanded',rail+'[data-pangea-nav-collapsed=false]')
  step('final-brand')
  await brand()
  step('console-errors')
  assert.deepEqual(errors, [])
  step('blocked-requests')
  assert.equal(counts.requestsBlocked,0)
  return {bounds, title:win.getTitle(), chat:true, settingsLinks:2, drawerPages:drawerPages.length}
}
