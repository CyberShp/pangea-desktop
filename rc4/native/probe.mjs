import { createHash } from 'node:crypto'
import { WebSocket } from 'ws'
import { once } from 'node:events'

export async function readWorkspace(origin, cookie) {
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/remote.mux', {
    origin, headers: { cookie }, handshakeTimeout: 5000, maxPayload: 1024*1024,
  })
  const signal = AbortSignal.timeout(8000)
  try {
    await once(socket, 'open', { signal })
    const first = once(socket, 'message', { signal })
    const streamId = '1'
    socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'workspace/follow', payload: { args: {} } }))
    const [raw] = await first
    const frame = JSON.parse(raw.toString())
    const rows = frame.value?.value?.items
    if (frame.type !== 'item' || frame.streamId !== streamId || frame.value?.type !== 'baseline' || !Array.isArray(rows)) {
      throw new Error('BAD_WORKSPACE_REPLY')
    }
    socket.send(JSON.stringify({ type: 'cancel', streamId }))
    return rows
  } finally {
    socket.close()
  }
}

export async function probe(entry) {
  const url = new URL(entry)
  const { origin } = url
  const token = url.searchParams.get('token')
  if (!token || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('UNSAFE_HANDOFF')
  const request = (path, headers) => fetch(new URL(path, origin), {headers, redirect:'manual', signal:AbortSignal.timeout(5000)})
  const rejected = await request('/connect?token=invalid')
  await rejected.body?.cancel()
  if (rejected.status !== 401 || rejected.headers.has('set-cookie')) throw new Error('AUTH_NOT_ENFORCED')
  const auth = await request('/connect?' + new URLSearchParams({token}))
  const cookie = auth.headers.get('set-cookie')?.split(';')[0]
  if (auth.status !== 302 || !cookie || auth.headers.get('location') !== './api/remote.mux') throw new Error('AUTH_EXCHANGE')
  // Check the page over the same short-lived API peer. Opening a second
  // browser login just for readiness would leave an unused login on every run.
  const page = await inspectWorkbench(origin, cookie)
  const rows = await readWorkspace(origin, cookie)
  return { ...page, deniedStatus: rejected.status, exchangeStatus: auth.status, workspaceCount: rows.length }
}

export async function browserCookie(entry) {
  const response = await fetch(entry, {redirect:'manual', signal:AbortSignal.timeout(5000)})
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  if (response.status !== 303 || response.headers.get('location') !== './' || !cookie) throw new Error('BROWSER_EXCHANGE')
  return cookie
}

async function inspectWorkbench(origin, cookie) {
  const url = new URL('/', origin)
  const response = await fetch(url, {redirect:'manual', signal:AbortSignal.timeout(5000), headers:{cookie}})
  const html = await response.text()
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/html')
      || !['__DSH_BOOT__','ui-workspace','ui-directory-picker-native'].every(key=>html.includes(key))) {
    throw new Error('WORKBENCH_NOT_READY')
  }
  const match = html.match(/"__DSH_DIRECTORY_PICKER_BACKEND__"\]\s*=\s*\{"kind":"(native|browse)"\}/)
  if (!match) throw new Error('NO_PICKER_BACKEND')
  // Hash only the inline scripts returned by this authenticated DSH launch.
  // Pass digests, never the bootstrap HTML or its contents, to the main process.
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
  const inlineScripts = [...new Set(scripts.filter(m => m[1].trim()).map(m =>
    createHash('sha256').update(m[1].replace(/\r\n?/g, '\n')).digest('base64')
  ))]
  return { pageStatus:response.status, picker:match[1], inlineScripts }
}
