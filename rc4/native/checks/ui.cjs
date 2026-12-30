const assert = require('node:assert/strict')
const { mkdirSync, writeFileSync, existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')

// Collapsed tools and background sessions can keep their DOM. Only the open
// panel's selected tab counts. Mark the original page to catch remounts too.
async function checkTool({js, step, until, click}, page, name, label, inspect) {
  const panel = '[data-sidebar-right-panel][data-sidebar-right-open]:not([hidden] *)'
  const pane = panel + ' [data-dockkit-pane][data-dockkit-pane-active]'
  const tool = {files:'[data-files-page]', terminal:'[data-sidebar-terminal]', browser:'input[placeholder*="HTTP(S)"]'}[name]
  const main = '[data-pangea-page=' + page + ']'
  const retained = `(() => {
    const visible = el => el.offsetWidth && el.offsetHeight && el.checkVisibility({visibilityProperty:true})
    const page = document.querySelector('${main}[data-tool-check]')
    return !!page && !!visible(page) &&
      ![...document.querySelectorAll('[data-conversation-content], [data-composer-seat]')].some(visible)
  })()`
  step('before-tool-'+name)
  await js(`document.querySelector('${main}').setAttribute('data-tool-check','')`)
  await click('open-native-'+name, '[data-pangea-tool-list] button[aria-label="' + label + '"]')
  step('visible-tool-'+name)
  await until(() => js(`document.querySelector('${pane} ${tool}')?.checkVisibility({visibilityProperty:true})`))
  assert.equal(await js(retained),true)
  if (inspect) await inspect(pane)
  await click('collapse-'+name, panel + ' [data-sidebar-right-toggle]')
  step('after-tool-'+name)
  await until(() => js(`!document.querySelector('${panel}')`))
  assert.equal(await js(retained),true)
  await js(`document.querySelector('${main}').removeAttribute('data-tool-check')`)
}

module.exports = async ({web, home, step, sleep, until, counts, errors}) => {
  const sample = join(home, 'sample-source')
  mkdirSync(sample, { recursive: true })
  const sampleText = 'export const double = value => value * 2\n'
  if (!existsSync(join(sample, 'sample.js'))) writeFileSync(join(sample, 'sample.js'), sampleText, { flag: 'wx' })
  assert.equal(readFileSync(join(sample, 'sample.js'), 'utf8'), sampleText)
  const js = text => web.executeJavaScript(text)
  const read = async selector => js(`document.querySelector(${JSON.stringify(selector)})?.innerText || ''`)
  const check = async (name, expression) => {
    step(name)
    return until(() => js(expression))
  }
  const screen = async name => {
    await sleep(420)
    writeFileSync(join(home, name + '.png'), (await web.capturePage()).toPNG())
  }
  const button = (label, parent='body') => `[...document.querySelectorAll(${JSON.stringify(parent+' button')})].find(b => b.offsetWidth && !b.disabled && (b.getAttribute('aria-label')===${JSON.stringify(label)} || b.innerText.trim()===${JSON.stringify(label)}))`
  const click = async (name, expression) => {
    const point = await check(name, `(() => {
      const b = ${expression}
      if (!b || b.disabled || !b.offsetWidth) return null
      b.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'})
      const box = b.getBoundingClientRect()
      const x = Math.round(box.x + box.width/2), y = Math.round(box.y + box.height/2)
      return b.contains(document.elementFromPoint(x,y)) && {x,y}
    })()`)
    web.sendInputEvent({type:'mouseMove', ...point})
    for(const type of ['mouseDown','mouseUp']) web.sendInputEvent({type, ...point, button:'left',clickCount:1})
    await sleep(270)
  }
  const seen = {}
  const content = {knowledge:'团队知识库',injection:'暂无打桩任务',execution:'暂无真机核验记录',environments:'添加设备',assets:'导入资产',analysis:'分析任务',settings:'MCP 与 Skills',workbench:'测试工作台'}
  const visit = async (label,id) => {
    await click('navigate-'+id, button(label,'[data-pangea-product-nav]'))
    const page = '[data-pangea-page="'+id+'"]'
    await check('render-'+id,`document.querySelector('${page}')?.innerText.includes(${JSON.stringify(content[id])})`)
    await screen(id)
    const text = await read(page)
    assert.doesNotMatch(text,/同步异常|同步中断|读取失败|请求失败|加载失败|未能加载|HTTP [45]\d{2}|data_root does not contain/)
    seen[id] = text.slice(0,150)
  }
  step('wait-for-workbench')
  await check('initial-page', "!!document.querySelector('[data-pangea-page=workbench]')")
  await sleep(750)
  assert.doesNotMatch(await read('body'), /预览版说明|DeepSeek Harness/i)
  await sleep(500)
  await check('metadata-ready', "document.querySelector('[data-pangea-system-state]')?.innerText.includes('数据空间已就绪')")
  await click('collapse-nav', button('收起导航'))
  await check('nav-collapsed', "document.querySelector('[data-pangea-product-nav]')?.dataset.pangeaNavCollapsed==='true'")
  assert.equal(await js(`document.querySelector('[data-pangea-product-nav]').querySelectorAll(
    '[aria-label="工作空间"], [data-destination=workbench], [data-destination=sessions], [data-destination=workspaces]').length`),0)
  await click('expand-nav',button('展开导航'))
  await check('nav-expanded', "document.querySelector('[data-pangea-product-nav]')?.dataset.pangeaNavCollapsed==='false'")
  await screen('onboarding')
  if(await js("!!document.querySelector('[aria-label=源码仓库目录]')")) {
    const controlsSeparate = await js(`(() => {
      const a=document.querySelector('[aria-label=源码来源]').getBoundingClientRect()
      const b=document.querySelector('[aria-label="项目构建流水线 URL"]').getBoundingClientRect()
      return a.width>=140 && b.width>=140 && (a.right+8<=b.left || a.bottom+8<=b.top)
    })()`)
    assert.equal(controlsSeparate,true)
    const picker=button('选择文件夹','[data-pangea-page]')
    await click('cancel-directory', picker)
    await until(()=>counts.pickerRequests===1)
    assert.equal(await js("document.querySelector('[aria-label=源码仓库目录]').value"),'')
    await click('choose-directory', picker)
    await until(()=>counts.pickerRequests===2)
    await check('chosen-source', `document.querySelector('[aria-label=源码仓库目录]').value===${JSON.stringify(sample)}`)
    await screen('source-selected')
    await click('import-source', button('完成初始化','[data-pangea-page]'))
    await check('source-imported', '!!('+button('新建分析','[data-pangea-page]')+')')
  }
  assert.equal(readFileSync(join(home, 'work', 'pangea-data', 'repositories', 'sample-source', 'sample.js'), 'utf8'),sampleText)
  await check('workbench-counts', "document.querySelector('[data-pangea-page=workbench]')?.innerText.includes('暂无待验证用例')")
  assert.doesNotMatch(await read('[data-pangea-page=workbench]'),/已推送构建/)
  await screen('home')
  seen.home = (await read('[data-pangea-page]')).slice(0,150)
  await click('create-analysis',button('新建分析','[data-pangea-page]'))
  await check('analysis-form', "document.querySelector('[data-pangea-page=analysis]')?.innerText.includes('新建分析')")
  await check('analysis-target', "document.querySelector('[data-pangea-page=analysis]')?.innerText.includes('sample-source')")
  await screen('create')
  seen.create = (await read('[data-pangea-page]')).slice(0,190)
  await click('back-to-analysis',button('返回分析任务','[data-pangea-page]'))
  await check('analysis-list',"document.querySelector('[data-pangea-page=analysis]')?.innerText.includes('分析任务')")
  await visit('代码打桩','injection')
  await visit('真机核验','execution')
  await visit('环境管理','environments')
  await visit('团队知识库','knowledge')
  await check('knowledge-ready', "!!document.querySelector('[data-testid=knowledge-workspace]')")
  assert.equal(await js('typeof window.dshDesktopDirectoryPicker?.precision'), 'function')
  assert.equal(await js('window.dshDesktopDirectoryPicker.precision()'), null)
  await visit('测试资产','assets')
  await visit('PANGEA 分析','analysis')
  assert.doesNotMatch(seen.analysis,/确认创建/)
  await visit('设置','settings')
  await click('version',button('版本与升级','[data-pangea-page]'))
  await check('installed-updates', "document.querySelector('[data-pangea-update-state=installed]')?.innerText.includes('PANGEA Desktop')")
  await click('models',button('讨论助手模型','[data-pangea-page]'))
  await check('models-open', "document.querySelector('[data-pangea-native-models]')?.innerText.trim().length>12")
  await screen('models')
  seen.models = (await read('[data-pangea-native-models]')).slice(0,96)
  await visit('PANGEA','workbench')
  const tools = {}
  const controls = {js, step, until, click:(name,q) => click(name, 'document.querySelector('+JSON.stringify(q)+')')}
  for (const [name,label] of Object.entries({files:'文件',terminal:'终端',browser:'浏览器'})) {
    await checkTool(controls, 'workbench', name, label, async pane => {
      if (name==='files') {
        // The native editor opens the project root. Follow the imported repository down to its file.
        for (const folder of ['pangea-data', 'repositories', 'sample-source']) {
          await click('open-'+folder, button(folder,pane))
        }
        await check('native-source-file', '!!('+button('sample.js',pane)+')')
      }
      if (name==='terminal') await until(async () => /\b(zsh|bash|sh)\b/.test(await read(pane)))
      await screen('native-'+name)
      const body = await read(pane)
      if (name==='files') {
        assert.match(body,/sample-source/)
        assert.match(body,/sample\.js/)
      }
      if (name==='terminal') assert.match(body,/\b(zsh|bash|sh)\b/)
      if (name==='browser') assert.match(body,/HTTP\(S\)|输入地址/)
    })
    tools[name] = 'opened'
  }
  assert.deepEqual(errors,[])
  return {seen, tools}
}

module.exports.checkTool = checkTool
