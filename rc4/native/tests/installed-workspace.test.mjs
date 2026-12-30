import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { installedBusinessScope } from '../../../scripts/installed-settings.mjs'
import { bindToolSidebar, adaptToolSidebar } from '../../../scripts/install-tool-sidebar.mjs'

function source(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    set(next) { value = next; for (const fn of listeners) fn() },
  }
}

test('the tool sidebar opens only on request and never follows an unrelated session or panel', () => {
  const views = source([{sessionId:'A', selected:true}, {sessionId:'B', selected:false}])
  const panel = source({activePanelId:'pangea'})
  const controller = {}
  let mounted = 'unexpected'
  const stop = bindToolSidebar(controller, views, panel, id => { mounted = id })
  assert.equal(mounted, undefined)
  assert.equal(controller.showForPangea('B'), false)
  assert.equal(mounted, undefined)
  assert.equal(controller.showForPangea('A'), true)
  assert.equal(mounted, 'A')
  views.set([{sessionId:'A',selected:true}])
  assert.equal(mounted, 'A')
  views.set([{sessionId:'B',selected:true}])
  assert.equal(mounted, undefined)
  assert.equal(controller.showForPangea('A'), false)
  assert.equal(controller.showForPangea('B'), true)
  assert.equal(mounted, 'B')
  panel.set({activePanelId:'settings'})
  assert.equal(mounted, undefined)
  assert.equal(controller.showForPangea('B'), false)
  panel.set({activePanelId:null})
  assert.equal(mounted, 'B')
  views.set([{sessionId:'A',selected:true}])
  assert.equal(mounted, 'A')
  panel.set({activePanelId:'pangea'})
  assert.equal(mounted, undefined)
  assert.equal(controller.showForPangea('A'), true)
  views.set([])
  assert.equal(mounted, undefined)
  assert.equal(controller.showForPangea('A'), false)
  stop()
  panel.set({activePanelId:null})
  views.set([{sessionId:'C',selected:true}])
  assert.equal(mounted, undefined)
  assert.equal(controller.showForPangea, undefined)
})

test('a changed DSH sidebar cannot silently ship with only half the integration', () => {
  assert.throws(() => adaptToolSidebar('unsupported sidebar bundle'), /Unexpected DSH right sidebar/)
})

test('external chats keep their own project while business pages use the installed workspace', () => {
  const root = 'D:\\测试 目录\\资料#100%\\work'
  const chat = Object.freeze({cwd:'E:\\src', workspaceId:'source', sessionId:'chat-1'})
  const list = {items:[{path:chat.cwd, workspaceId:chat.workspaceId},
    {path:root.replaceAll('\\','/').toLowerCase(), workspaceId:'managed'}]}
  assert.deepEqual(installedBusinessScope(chat,list,root),{cwd:root,workspaceId:'managed',sessionId:'chat-1'})
  assert.equal(chat.cwd,'E:\\src')
  assert.equal(chat.workspaceId,'source')
  assert.equal(installedBusinessScope(chat,{items:[]},root).workspaceId,undefined)
})

test('native project, missing chat and standalone browser retain their original binding', () => {
  const scope={cwd:'/tmp/work',workspaceId:'home',sessionId:'session'}
  assert.equal(installedBusinessScope(scope,{},scope.cwd),scope)
  assert.equal(installedBusinessScope(null,{},scope.cwd),null)
  assert.equal(installedBusinessScope(scope,{},undefined),scope)
  assert.equal(installedBusinessScope(scope,{items:[{path:'/tmp/Another',workspaceId:'other'}]},'/tmp/another').workspaceId,undefined)
})
