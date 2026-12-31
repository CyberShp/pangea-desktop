const assert = require('node:assert/strict')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
module.exports = async ({ web, home, step, sleep, until, errors, counts }) => {
  const run = source => web.executeJavaScript(source)
  const bySelector = selector => `document.querySelector(${JSON.stringify(selector)})`
  const press = async expression => {
    const point = await until(() => run(`(() => {
      const e = ${expression}
      if (!e || e.disabled || !e.offsetWidth) return false
      e.scrollIntoView({ block:'nearest', inline:'nearest', behavior:'instant' })
      const rect = e.getBoundingClientRect()
      const x = Math.round(rect.x + rect.width/2), y = Math.round(rect.y + rect.height/2)
      return e.contains(document.elementFromPoint(x,y)) && {x,y}
    })()`))
    web.sendInputEvent({ type:'mouseMove', ...point })
    for (const type of ['mouseDown','mouseUp']) web.sendInputEvent({ type, ...point, button:'left', clickCount:1 })
    await sleep(200)
  }
  const click = selector => press(bySelector(selector))
  const screenshot = async name => {
    await sleep(450)
    // Slash results include verbatim native commands and skill documentation.
    // Check the product chrome and management screens, including consent dialogs.
    const surface = await run(`document.querySelector('[data-pangea-page]') ?
      document.body.innerText : document.querySelector('[data-pangea-product-nav]')?.innerText`)
    assert.doesNotMatch(surface,/DeepSeek Harness|(?<![-./])\bDSH\b(?![-./])|深度求索/i)
    assert.equal(await run("document.querySelectorAll('[data-pangea-product-nav]').length"),1)
    writeFileSync(join(home, name + '.png'), (await web.capturePage()).toPNG())
  }
  const visible = async selector => until(() => run(`!!${bySelector(selector)}?.offsetWidth`))
  const nav = label => click('[data-pangea-product-nav] [aria-label="' + label + '"]')
  step('pangea-navigation')
  const byText = (text, scope = '') => `Array.from(document.querySelectorAll(${JSON.stringify(scope + ' button')})).find(b => b.offsetWidth && b.textContent.trim() === ${JSON.stringify(text)})`
  const buttonText = (text, scope) => press(byText(text,scope))
  await visible('[data-pangea-page=workbench]')
  await sleep(750)
  assert.doesNotMatch(await run('document.body.innerText'),/预览版说明|DeepSeek Harness/i)
  const field = async (index, value) => until(() => run(`(() => {
    const input = document.querySelectorAll('[data-custom-server-page] input')[${index}]
    if (!input) return false
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true })); return true
  })()`))
  step('mcp-open-pangea')
  await nav('MCP')
  await visible('[data-pangea-page=mcp] [data-native-extensions=mcp]')
  await visible('[data-custom-servers]')
  await screenshot('native-connectors')
  // Native Connectors follows the browser locale, independent of the
  // workbench labels. Check the actual rendered label and consent text.
  const english = await run("!!(" + byText('Add MCP server','[data-native-extensions=mcp]') + ")")
  const msg = (zh,en) => english ? en : zh
  const argLabel = index => 'input[aria-label="' + msg('第 ' + index + ' 个参数','Argument ' + index) + '"]'
  const add = msg('添加 MCP 服务器','Add MCP server')
  step('connectors-add-' + (english ? 'en' : 'zh'))
  await buttonText(add, '[data-native-extensions=mcp]')
  step('connectors-editor')
  await visible('[data-custom-server-page]')
  await buttonText(msg('本地命令','Local command'), '[data-custom-server-page]')
  step('connectors-fill')
  const marker = join(__dirname, '../node_modules/dsh-pangea-product/tests/marker-mcp.mjs')
  const node = join(__dirname, '../../node/bin', process.platform==='win32' ? 'node.exe' : 'node')
  await field(0, 'uimarker')
  await field(1, node)
  await buttonText(msg('添加参数','Add argument'), '[data-custom-server-page]')
  await visible(argLabel(1))
  await field(2, marker)
  await buttonText(msg('保存','Save'), '[data-custom-server-page]')
  step('connectors-approve-local-marker')
  const approve = async shot => {
    await screenshot(shot)
    const prompt = await run("document.querySelector('[role=dialog],[role=alertdialog]')?.innerText")
    assert.ok(prompt.includes('PANGEA') && prompt.includes(msg('不经过沙箱','outside the sandbox')) && prompt.includes(node))
    await click('[role=dialog] [role=checkbox], [role=dialog] input[type=checkbox], [role=alertdialog] [role=checkbox], [role=alertdialog] input[type=checkbox]')
    await buttonText(msg('保存并运行','Save and run'))
  }
  await approve('local-confirmation')
  step('connectors-created')
  await visible('[data-custom-server=uimarker]')
  await visible('[data-custom-server=uimarker] [data-ext-action=delete]')
  await click('[data-custom-server=uimarker] [data-ext-action=delete]')
  await click('[data-custom-server=uimarker] [data-ext-action=cancel-delete]')
  const noExtraButtons = async () => {
    const labels = await run(`Array.from(document.querySelectorAll('[data-ext-item] button,[aria-label="SSH MCP"] button'), b => b.textContent)`)
    assert.doesNotMatch(labels.join(' '), /授权|撤销/)
  }
  await visible('[data-ext-item=uimarker] [data-enabled=true]')
  assert.equal(await run("!!document.querySelector('[data-native-extensions=mcp] [data-ext-action=require]')"),false)
  await noExtraButtons()
  await screenshot('native-connected')
  step('risk-service-mapping')
  await nav('设置')
  await buttonText('流程绑定', '.settings-nav')
  const risk = '[data-risk-services]'
  const roleField = role => risk + ' select[data-role=' + role + ']'
  const roles = ['dts','codehub']
  await visible(roleField('dts'))
  const oldFlows = ['module-analysis','branch-analysis','coverage-analysis','risk-analysis']
  const cards = oldFlows.map(flow => '[data-flow=' + flow + ']').join(',')
  assert.equal(await run(`document.querySelectorAll(${JSON.stringify(cards)}).length`),0)
  const readMapping = () => run(`(async () => {
    const response = await fetch('/api/pangea-product/native-extensions?view=bindings',{cache:'no-store'})
    if (!response.ok) throw Error('Risk binding readback failed')
    const { bindings, riskDefaults, entries } = await response.json()
    return { saved:bindings['risk-analysis'], defaults:riskDefaults,
      key:entries.find(row => row.kind === 'mcp' && row.name === 'uimarker' && row.eligible)?.key }
  })()`)
  const {key, defaults} = await readMapping()
  assert.ok(key)
  assert.deepEqual(defaults,{dts:'',codehub:''})
  for (const role of roles) {
    await until(() => run(`(() => {
      const field = ${bySelector(roleField(role))}
      if (!field || field.disabled || !Array.from(field.options).some(o => o.value === ${JSON.stringify(key)})) return false
      field.value = ${JSON.stringify(key)}
      field.dispatchEvent(new Event('change', {bubbles:true}))
      return true
    })()`))
  }
  await click(risk + ' [data-ext-action=save]')
  const mapping = await until(async () => (await readMapping()).saved)
  assert.deepEqual(mapping,{dts:key,codehub:key})
  await click('[data-native-extensions=bindings] [data-ext-action=refresh]')
  for (const role of roles) assert.equal(await run(`${bySelector(roleField(role))}?.value`),key)
  await screenshot('native-flow-bindings')
  step('risk-service-reset')
  await click(risk + ' [data-ext-action=reset]')
  await until(async () => (await readMapping()).saved === undefined)
  for (const role of roles) await until(() => run(`${bySelector(roleField(role))}?.value === ''`))
  await nav('MCP')
  step('connectors-edit')
  await click('[data-custom-server=uimarker] button')
  await buttonText(msg('添加参数','Add argument'), '[data-custom-server-page]')
  await visible(argLabel(2))
  await field(3, '--roundtrip')
  await buttonText(msg('保存','Save'), '[data-custom-server-page]')
  await approve('edit-confirmation')
  await visible('[data-custom-server=uimarker]')
  await visible('[data-ext-item=uimarker] [data-enabled=true]')
  await noExtraButtons()
  step('connectors-probe')
  await click('[data-custom-server=uimarker] button')
  assert.equal(await run(`${bySelector(argLabel(2))}?.value`), '--roundtrip')
  await click('[data-custom-server-page=uimarker] [aria-label="' + msg('测试连接','Test connection') + '"]')
  await until(() => run("document.body.innerText").then(text=>text.includes(msg('连接成功，共 1 个工具','Connected, 1 tools'))))
  await screenshot('native-probe')
  step('connectors-delete')
  await click('[data-custom-server-page=uimarker] [aria-label="' + msg('删除','Delete') + '"]')
  await click('button[data-modal-autofocus]')
  await until(() => run("!document.querySelector('[data-custom-server=uimarker],[data-custom-server-page=uimarker]')").then(absent=>absent && run("!!(" + byText(add,'[data-native-extensions=mcp]') + ")")))
  step('skills-open-pangea')
  await nav('Skills')
  await visible('[data-pangea-page=skills] [data-native-extensions=skill]')
  const name = 'local-ui-' + Date.now().toString()
  const skillAction = action => `[data-ext-item="${name}"] [data-ext-action="${action}"]`
  step('skill-install')
  // The page mounts before the catalog request supplies a revision.
  await visible('[data-native-extensions=skill] input[accept=".md"]:enabled')
  await run(`(() => {
    const data = new DataTransfer()
    data.items.add(new File([${JSON.stringify('---\nname: ' + name + '\ndescription: 本地技能管理核验\n---\nUI_SKILL_MARKER')}], 'SKILL.md', { type: 'text/markdown' }))
    const input = document.querySelector('[data-native-extensions=skill] input[accept=".md"]')
    input.files = data.files; input.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await click('[data-ext-action=install]')
  await visible(skillAction('disable'))
  await noExtraButtons()
  await screenshot('native-extensions')
  const slashCatalog = async active => {
    step('slash-' + (active ? 'visible' : 'removed'))
    await click('button[data-pangea-project]')
    await click('[data-pangea-spaces=workspaces] [data-space-action=history]')
    await click('[data-pangea-spaces=sessions] [data-current=true] [data-space-action=open]')
    step('slash-input-visible')
    await visible('[contenteditable=true],textarea')
    await sleep(500)
    await run(`(() => {const e=Array.from(document.querySelectorAll('[contenteditable=true],textarea')).find(e => e.offsetWidth); e.focus();})()`)
    const draft = await run("document.activeElement.innerText || document.activeElement.value || ''")
    if (draft.trim() === '/local') {
      web.selectAll()
      web.delete()
      await sleep(250)
    } else if (draft.trim()) throw Error('UNEXPECTED_DRAFT')
    for (const keyCode of '/') for (const type of ['keyDown', 'char', 'keyUp']) web.sendInputEvent({ type, keyCode })
    step('slash-menu-open')
    await visible('[data-trigger-menu] [role=listbox] [role=option]')
    await screenshot(active ? 'slash-menu' : 'slash-removed-menu')
    for (const keyCode of 'local') {
      for (const type of ['keyDown','char','keyUp']) web.sendInputEvent({ type, keyCode })
      await sleep(30)
    }
    await sleep(1000)
    await screenshot(active ? 'slash-active' : 'slash-disabled')
    if (await run("(document.activeElement.innerText || document.activeElement.value || '').trim()") !== '/local') throw Error('BAD_SLASH_QUERY')
    const body = await run('document.body.innerText')
    if (active && !body.includes('本地技能管理核验')) throw Error('SKILL_SLASH_MISSING')
    if (!active && body.includes('本地技能管理核验')) throw Error('SKILL_SLASH_STALE')
    web.sendInputEvent({type:'keyDown',keyCode:'Escape'})
    web.sendInputEvent({type:'keyUp',keyCode:'Escape'})
    await nav('Skills')
    await visible('[data-pangea-page=skills] [data-native-extensions=skill]')
  }
  await slashCatalog(true)
  step('skill-disable')
  await click(skillAction('disable'))
  await visible(skillAction('enable'))
  await slashCatalog(false)
  step('skill-enable')
  await click(skillAction('enable'))
  await visible(skillAction('disable'))
  await noExtraButtons()
  await screenshot('skill-reenabled')
  step('skill-delete')
  await click(skillAction('delete'))
  await click(skillAction('cancel-delete'))
  await click(skillAction('delete'))
  await click(skillAction('confirm-delete'))
  await until(() => run(`!${bySelector(skillAction('delete'))}`))
  step('skill-directory')
  await run(`(() => {
    const data = new DataTransfer()
    const add = (relative, text) => {
      const file = new File([text], relative.split('/').at(-1))
      Object.defineProperty(file, 'webkitRelativePath', { value:'local/' + relative })
      data.items.add(file)
    }
    add('SKILL.md', ${JSON.stringify('---\nname: ' + name + '\ndescription: 目录包核验\n---\n[脚本](scripts/check.py)')})
    add('scripts/check.py', '# package fixture')
    const input = document.querySelector('[data-native-extensions=skill] input[webkitdirectory]')
    input.files = data.files; input.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await click('[data-ext-action=install]')
  await visible(skillAction('disable'))
  await click(`[data-ext-item="${name}"] summary`)
  assert.match(await run(`${bySelector('[data-ext-item="'+name+'"]')}.innerText`), /scripts\/check\.py/)
  await click(skillAction('delete'))
  await click(skillAction('confirm-delete'))
  await until(() => run(`!${bySelector(skillAction('delete'))}`))
  await nav('PANGEA')
  await visible('[data-pangea-page=workbench]')
  assert.deepEqual(errors, [])
  assert.equal(counts.requestsBlocked, 0)
  return { connectorLocale:english?'en':'zh', file: name, skillInstalled: true, slashCatalog: true, skillAutoAvailable: true, skillDisabled: true,
    skillReenabled: true, connectorsCreated: true, connectorsEdited: true, riskMappingRoundTrip: true, analysisCardsRemoved: true,
    noExtraButtons: true, probeTools: 1, deleted: true }
}
