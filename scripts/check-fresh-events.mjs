import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const suites = ['cold', 'navigation', 'spaces', 'restoreSpaces', 'extensions']

export function checkFreshEvents(rows) {
  assert.deepEqual(rows.map(row => row.stage), [
    'start', 'lock-tests', 'locks-ok', ...suites.flatMap(s => [s, 'rendered']),
    'python', 'python-ok', 'business-native', 'business-complete', 'business-restart', 'resumed', 'done',
  ], 'Missing, repeated or out-of-order Windows self-test event')
  const first = rows[0]
  assert.deepEqual([first.mode, first.platform, first.arch], ['--self-test', 'win32', 'x64'])
  assert.match(rows[1].check, /^check-[A-Za-z0-9_-]+$/)
  assert(rows.slice(1, -1).every(row => row.check === rows[1].check), 'Mixed self-test instances')
  assert.equal(rows[2].windows, true, 'Windows lock tests did not run')
  const views = rows.filter(row => row.stage === 'rendered')
  assert.deepEqual(views.map(view => view.suite), suites, 'Unexpected rendered Windows suites')
  for (const view of views) {
    // Electron counts CSP, EvalError and security warnings at all console levels.
    // The host separately rejects any renderer error before a view can be reported.
    assert.equal(view.policy, true, view.suite + ' did not apply CSP')
    assert.equal(view.securityAlerts, 0, view.suite + ' reported a security alert')
    assert(Number.isSafeInteger(view.warnings) && view.warnings >= 0, view.suite + ' warning counter is missing')
  }
  const resumed = rows.at(-2)
  assert.deepEqual([resumed.sameRun, resumed.sameTask, resumed.activeWorkers], [true, true, 0], 'Unexpected task recovery')
  const last = rows.at(-1)
  assert.deepEqual([last.ok, last.windows, last.nativeHost, last.model], [true, true, true, 'controlled'])
  return views
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [log, receipt, sha256, dsh] = process.argv.slice(2)
  const desktop = process.env.PANGEA_DESKTOP_SHA
  assert.match(desktop, /^[0-9a-f]{40}$/)
  assert.match(sha256, /^[0-9a-f]{64}$/)
  const events = readFileSync(log, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
  for (const view of checkFreshEvents(events)) {
    console.log(view.suite, 'CSP applied, security alerts 0, console warnings', view.warnings)
    if (view.warnings) console.warn('::warning::' + view.suite + ' had ' + view.warnings + ' console warnings. See the Windows receipt.')
  }
  writeFileSync(receipt, JSON.stringify({sha256, dsh, desktop, passed: true, events}) + '\n', {flag: 'wx'})
}
