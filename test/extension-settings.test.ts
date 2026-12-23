import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  assertExtensionOrigin, extensionRoot, extensionSettings, probeExtensionServer
} from '../src/main/runtime/extension-settings'
import type { ExtensionServer } from '../packages/dsh-pangea-product/extensions-store.js'

let workspace: string
beforeEach(async () => { workspace = await mkdtemp(join(tmpdir(), 'ext-probe-')) })
afterEach(async () => { await rm(workspace, { recursive: true, force: true }) })

it('admits only the active Harness origin, excluding other loopback applications', () => {
  const url = 'http://127.0.0.1:1358'
  expect(() => assertExtensionOrigin(url + '/?dsh-desktop-mode=advanced', url)).not.toThrow()
  expect(() => assertExtensionOrigin(url + '0', url)).toThrow()
  expect(() => assertExtensionOrigin('file:///splash.html', url)).toThrow()
  expect(() => assertExtensionOrigin(url)).toThrow()
})

it('uses the native directory selection even if a renderer sends a different path', async () => {
  const directory = join(workspace, 'bundle')
  await mkdir(directory)
  await writeFile(join(directory, 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\nSample')
  const pickDirectory = vi.fn<() => Promise<string | undefined>>()
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce(directory)
  const actions = extensionSettings({
    root: extensionRoot(workspace), workspace, environment: async () => ({}), pickDirectory, confirm: vi.fn()
  })
  const initial = await actions.list()
  const action = { type: 'importSkill', revision: initial.revision, directory: '/untrusted' } as const
  expect(await actions.change(action)).toEqual(initial)
  const result = await actions.change(action)
  expect(result.skills[0]?.name).toBe('notes')
  expect(await actions.read(result.skills[0]!.path)).toContain('Sample')
  await expect(actions.read(join(directory, 'SKILL.md'))).rejects.toThrow()
})

it('tests a saved stdio service only after confirmation and closes it without tool calls', async () => {
  const confirm = vi.fn().mockRejectedValueOnce(new Error('cancelled')).mockResolvedValue(undefined)
  const settings = extensionSettings({
    root: extensionRoot(workspace), workspace, environment: async () => ({}), pickDirectory: vi.fn(), confirm
  })
  const service = join(workspace, 'tools.cjs')
  await writeFile(service, `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line)
      if (id == null) return
      const result = method === 'initialize'
        ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}}
        : method === 'tools/list' ? {tools:[{name:'read',inputSchema:{type:'object'}}]} : null
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
    })
  `)
  const server: ExtensionServer = {
    name: 'docs', command: process.execPath, args: [service], transport: 'stdio', analysis: false, assistant: false
  }
  await settings.change({ type: 'saveServer', server, revision: (await settings.list()).revision })
  expect(confirm).not.toHaveBeenCalled()
  await expect(settings.test('missing')).rejects.toThrow('未找到')
  await expect(settings.test('docs')).rejects.toThrow('cancelled')
  expect(await settings.test('docs')).toEqual({ tools: ['read'] })
  expect(confirm).toHaveBeenCalledTimes(2)
  expect((await settings.list()).servers[0]).toMatchObject({ assistant: false, analysis: false })
  await expect(probeExtensionServer({ ...server, args: ['-e', 'process.stdin.resume()'] }, {}, workspace, 100))
    .rejects.toThrow('超时')
})

it('paginates HTTP discovery, honors env bindings and suppresses reflected values', async () => {
  const methods: string[] = []
  const key = 'fixture-credential'
  let echo = false
  const peer = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    if (req.headers.authorization !== 'Bearer ' + key) return res.writeHead(401).end()
    let body = ''
    for await (const part of req) body += part
    const { id, method, params } = JSON.parse(body)
    methods.push(method)
    if (id == null) return res.writeHead(202).end()
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'peer', version: '1' } }
      : { tools: [{ name: echo ? key : params.cursor ? 'second' : 'first', inputSchema: { type: 'object' } }],
          ...(!params.cursor && !echo ? { nextCursor: 'more' } : {}) }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve))
  try {
    const address = peer.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP')
    const server: ExtensionServer = {
      name: 'docs', url: 'http://127.0.0.1:' + address.port + '/mcp', transport: 'streamable-http',
      headers: { Authorization: 'Bearer ${TEST_BINDING}' }, analysis: false, assistant: false
    }
    const probe = () => probeExtensionServer(server, { TEST_BINDING: key }, workspace)
    expect(await probe()).toEqual({ tools: ['first', 'second'] })
    expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list'])
    echo = true
    await expect(probe()).rejects.toThrow(/^MCP 连接或工具列表读取失败，请检查配置、服务和授权。$/)
  } finally {
    peer.closeAllConnections()
    peer.close()
  }
})
