import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { adaptEntry } from '../csp-entry.mjs'
import { startHost } from '../launcher.mjs'
import { browserCookie } from '../probe.mjs'

test('a different frontend bundle requires review before adapting Cordis', () => {
  assert.throws(() => adaptEntry(Buffer.from('unknown')), /CSP_UNRECOGNIZED_ENTRY/)
})

test('only the authenticated rc.5 module is served, with no runtime compiler', async () => {
  const host = await startHost({instance: 'csp-' + randomUUID(), acp:true})
  try {
    const {origin} = new URL(host.entry)
    const cookie = await browserCookie(host.entry)
    const read = (path, authenticated = true) => fetch(new URL(path, origin), {
      headers: authenticated ? {cookie} : {}, redirect:'manual', signal:AbortSignal.timeout(8000),
    })
    const html = await (await read('/')).text()
    const path = html.match(/<script type="module"[^>]*src="(\.\/assets\/index-[\w-]+\.js)"/)?.[1]
    assert.ok(path)
    assert.equal(html.includes('__jsExpr'), false)
    assert.ok(host.evidence.inlineScripts.length > 0)
    const anonymous = await read(path, false)
    await anonymous.body?.cancel()
    assert.equal(anonymous.status, 401)
    const response = await read(path)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^text\/javascript/)
    const module = await response.text()
    assert.ok(module.includes('CSP_UNSUPPORTED_BROWSER_EXPRESSION'))
    assert.ok(!/\b(?:Function|eval)\s*\(/.test(module))
  } finally {
    await host.stop()
  }
})
