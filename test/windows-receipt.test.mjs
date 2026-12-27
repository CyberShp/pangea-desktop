import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkFreshEvents } from '../scripts/check-fresh-events.mjs'

function events() {
  const row = (stage, fields = {}) => ({stage, check: 'check-case1', ...fields})
  return [
    {stage: 'start', mode: '--self-test', platform: 'win32', arch: 'x64'},
    row('lock-tests'), row('locks-ok', {windows: true}),
    ...['cold', 'navigation', 'spaces', 'restoreSpaces', 'extensions'].flatMap(suite => [
      row(suite), row('rendered', {suite, policy: true, warnings: 0, securityAlerts: 0}),
    ]),
    row('python'), row('python-ok'), row('business-native'), row('business-complete'), row('business-restart'),
    row('resumed', {sameRun: true, sameTask: true, activeWorkers: 0}),
    {stage: 'done', ok: true, windows: true, nativeHost: true, model: 'controlled'},
  ]
}

test('complete Windows self-test preserves diagnostic console counts', () => {
  const rows = events()
  assert.equal(checkFreshEvents(rows).length, 5)
  rows[4].warnings = 1
  assert.equal(checkFreshEvents(rows)[0].warnings, 1)
})
test('any missing CSP or security warning fails even with zero ordinary warnings', () => {
  for (const i of [4, 6, 8, 10, 12]) {
    for (const fields of [{policy:false}, {securityAlerts:1}, {securityAlerts:undefined}, {warnings:null}]) {
      const rows = events()
      Object.assign(rows[i], fields)
      assert.throws(() => checkFreshEvents(rows))
    }
  }
})
test('rejects missing, mixed or duplicate suites and incomplete or replaced tasks', () => {
  for (const mutate of [
    a => a.splice(4, 1), a => { a[4].suite = 'navigation' }, a => { a[6].check = 'check-other' },
    a => { a.at(-2).sameRun = false }, a => { a.at(-2).sameTask = false },
    a => { a.at(-2).activeWorkers = 1 }, a => { a.at(-1).nativeHost = false }, a => a.pop(),
  ]) {
    const rows = events()
    mutate(rows)
    assert.throws(() => checkFreshEvents(rows))
  }
})
