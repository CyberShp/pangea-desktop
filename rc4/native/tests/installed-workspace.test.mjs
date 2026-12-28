import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { installedBusinessScope } from '../../../scripts/installed-settings.mjs'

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
