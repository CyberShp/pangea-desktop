import { access, link, mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { changeExtensions, readExtensions, readExtensionSkill, resolveExtensionServer } from '../packages/dsh-pangea-product/extensions-store.js'

let base, root, workspace, localSkills, options
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pangea-ext-'))
  root = join(base, '扩展管理')
  workspace = join(base, 'workspace')
  localSkills = join(base, 'local-skills')
  options = { workspace, localSkills }
})
afterEach(async () => { await rm(base, { recursive: true, force: true }) })

const stdio = {
  name: 'demo-1', transport: 'stdio', command: 'node', args: ['x y.js'], env: { MCP_TOKEN: '${EXAMPLE}' },
  analysis: false, assistant: false
}
const http = {
  name: 'docs', transport: 'streamable-http', url: 'http://127.0.0.1:8111/mcp',
  headers: { Authorization: 'Bearer ${EXAMPLE}' }, analysis: true, assistant: false
}
const save = server => ({ type: 'saveServer', server })
const scope = (kind, name, key, enabled) => ({ type: 'setScope', kind, name, scope: key, enabled })
const change = async (action, opts = options) =>
  changeExtensions(root, { revision: (await readExtensions(root)).revision, ...action }, opts)
const file = () => join(root, 'extensions.json')
const document = (name, metadata = '') => '---\nname: ' + name + '\ndescription: 示例说明\n' + metadata + '---\n执行说明\n'
async function bundle(parent, name, content = document(name)) {
  const directory = join(parent, name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'SKILL.md'), content)
  return directory
}
const importDirectory = directory => change({ type: 'importSkill', directory })

it('persists independent scopes, protects names, edits by previous name and removes servers', async () => {
  const initial = await readExtensions(root, options)
  expect(initial).toEqual({ revision: expect.any(String), servers: [], skills: [],
    ssh: { environmentId: '', environmentUpdatedAt: '', analysis: false, assistant: false } })
  await expect(access(root)).rejects.toHaveProperty('code', 'ENOENT')
  expect((await change(save(stdio))).servers).toEqual([stdio])
  await expect(change(save({ ...stdio, name: 'DEMO-1' }))).rejects.toThrow(/同名/)
  await change(save(http))
  await expect(change({ ...save(http), previousName: stdio.name })).rejects.toThrow(/同名/)
  await change(scope('server', stdio.name, 'assistant', true))
  await change(scope('server', stdio.name, 'analysis', true))
  await change(scope('server', stdio.name, 'assistant', false))
  const renamed = { ...stdio, name: 'local_2', analysis: true }
  const updated = await change({ ...save(renamed), previousName: stdio.name })
  expect(updated.servers).toEqual([renamed, http])
  expect((await change({ type: 'removeServer', name: renamed.name })).servers).toEqual([http])
  expect((await readExtensions(root)).servers).toEqual([http])
})

it('keeps SSH opt-in, stores only a versioned environment reference and resets both scopes on rebind', async () => {
  await change(save(stdio))
  const old = await readFile(file(), 'utf8')
  const confirmServer = vi.fn()
  const toggle = (key, value) => change(scope('ssh', 'liveverify', key, value), { confirmServer })
  const select = { type: 'setSshEnvironment', environmentId: 'env-2', environmentUpdatedAt: '2026-12-24T08:00:00.123Z' }
  await expect(toggle('analysis', true)).rejects.toThrow('选择 SSH 环境')
  await expect(change({ ...select, environmentId: '../bad' })).rejects.toThrow('环境信息')
  await expect(change({ ...select, environmentUpdatedAt: '' })).rejects.toThrow('环境信息')
  const bound = await change({ ...select, password: 'discard', analysis: true })
  expect(bound.ssh).toEqual({ environmentId: 'env-2', environmentUpdatedAt: select.environmentUpdatedAt, analysis: false, assistant: false })
  confirmServer.mockRejectedValueOnce(new Error('cancel'))
  await expect(toggle('analysis', true)).rejects.toThrow('已取消')
  expect(await readExtensions(root)).toEqual(bound)
  await toggle('analysis', true)
  const both = await toggle('assistant', true)
  expect(confirmServer).toHaveBeenLastCalledWith({ ...bound.ssh, name: 'liveverify', transport: 'ssh', analysis: true, assistant: true })
  expect(both.ssh).toMatchObject({ analysis: true, assistant: true })
  expect(JSON.parse(await readFile(join(root, 'ssh.json'), 'utf8'))).toEqual(both.ssh)
  expect(await readFile(file(), 'utf8')).toBe(old)
  await expect(changeExtensions(root, { ...save(http), revision: bound.revision })).rejects.toThrow('刷新')
  expect((await toggle('assistant', false)).ssh).toMatchObject({ analysis: true, assistant: false })
  expect(confirmServer).toHaveBeenCalledTimes(3)
  expect((await change({ ...select, environmentUpdatedAt: '2026-12-25T08:00:00.123Z' })).ssh)
    .toMatchObject({ analysis: false, assistant: false })
  await toggle('assistant', true)
  expect((await change({ ...select, environmentId: '', environmentUpdatedAt: '' })).ssh)
    .toEqual({ environmentId: '', environmentUpdatedAt: '', analysis: false, assistant: false })
  expect((await readExtensions(root)).servers).toEqual([stdio])
})

it('rejects a stale SSH approval after an environment switch, and never interprets user-supplied executable fields', async () => {
  const select = { type: 'setSshEnvironment', environmentId: 'envA', environmentUpdatedAt: '2026-12-24T08:00:00.100Z' }
  await change(select)
  await expect(change(scope('ssh', 'liveverify', 'analysis', true), {
    confirmServer: () => change({ ...select, environmentId: 'envB' })
  })).rejects.toThrow('刷新')
  const { ssh } = await readExtensions(root)
  expect(ssh).toMatchObject({ environmentId: 'envB', analysis: false })
  await writeFile(join(root, 'ssh.json'), JSON.stringify({ ...ssh, analysis: true, command: 'forged' }))
  await expect(readExtensions(root)).rejects.toThrow(/SSH MCP 配置/)
})

it('serializes writers and rejects stale revisions without losing the first update', async () => {
  const { revision } = await readExtensions(root)
  const results = await Promise.allSettled([stdio, http].map(server => changeExtensions(root, { revision, ...save(server) })))
  expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1)
  expect(results.find(item => item.status === 'rejected').reason.message).toContain('刷新')
  await expect(changeExtensions(root, save(stdio))).rejects.toThrow(/刷新/)
  expect((await readExtensions(root)).servers).toHaveLength(1)
})

it('rejects names in the reserved OpenCode namespace but accepts hyphenated names', async () => {
  for (const name of ['pangea', 'PANGEA', 'pangea_demo']) {
    await expect(change(save({ ...stdio, name }))).rejects.toThrow(/系统保留/)
  }
  expect((await change(save({ ...stdio, name: 'pangea-demo' }))).servers[0].name).toBe('pangea-demo')
})

it('asks only after validation when saving an active server or enabling it, cancellation leaves disk unchanged', async () => {
  const confirmServer = vi.fn().mockRejectedValue(new Error('internal detail'))
  const opts = { confirmServer }
  const before = await change(save(stdio), opts)
  await expect(change(save({ ...http, name: 'liveverify' }), opts)).rejects.toThrow(/liveverify/)
  expect(confirmServer).not.toHaveBeenCalled()
  await expect(change(scope('server', stdio.name, 'assistant', true), opts)).rejects.toThrow(/已取消/)
  expect(confirmServer).toHaveBeenCalledWith({ ...stdio, assistant: true })
  await expect(change(save(http), opts)).rejects.toThrow(/已取消/)
  expect(await readExtensions(root)).toEqual(before)
  confirmServer.mockResolvedValue(undefined)
  await change(save(http), opts)
  await change({ ...save({ ...http, url: 'https://example.test/mcp' }), previousName: http.name }, opts)
  await change(scope('server', http.name, 'analysis', false), opts)
  expect(confirmServer).toHaveBeenCalledTimes(4)
})

it('preserves out-of-process edits made while the native confirmation is open', async () => {
  await change(save(stdio))
  const edited = JSON.stringify({ version: 1, servers: [], skills: [] })
  await expect(change(save(http), { confirmServer: () => writeFile(file(), edited) })).rejects.toThrow(/刷新/)
  expect(await readFile(file(), 'utf8')).toBe(edited)
})

it('allows another settings window to save during confirmation and rejects the superseded approval', async () => {
  await expect(change(save(http), { confirmServer: async () => { await change(save(stdio)) } })).rejects.toThrow(/刷新/)
  expect((await readExtensions(root)).servers).toEqual([stdio])
})

it('resolves references only in memory and fails closed on missing or invalid values', async () => {
  const env = { EXAMPLE: 'demo-private-value' }
  await change(save(stdio))
  await change(save(http))
  const { servers } = await readExtensions(root)
  expect(resolveExtensionServer(servers[0], env).env).toEqual({ MCP_TOKEN: env.EXAMPLE })
  expect(resolveExtensionServer(servers[1], env).headers).toEqual({ Authorization: 'Bearer ' + env.EXAMPLE })
  expect(() => resolveExtensionServer(http, {})).toThrow(/EXAMPLE/)
  expect(() => resolveExtensionServer(http, { EXAMPLE: 'a\r\nb' })).toThrow(/EXAMPLE/)
  expect(servers).toEqual([stdio, http])
  expect(await readFile(file(), 'utf8')).not.toContain(env.EXAMPLE)
})

it('rejects invalid server fields without echoing submitted secrets or writing files', async () => {
  const secret = 'demo-private-value'
  for (const server of [
    { ...stdio, name: 'LiVeVeRiFy' }, { ...stdio, name: 'x'.repeat(33) }, { ...stdio, command: '' },
    { ...stdio, env: { TOKEN: secret } }, { ...stdio, args: ['--api-key', secret] }, { ...stdio, args: [123] },
    { ...stdio, args: new Array(2) }, { ...stdio, env: new Map([['TOKEN', secret]]) },
    { ...http, headers: { Authorization: 'Bearer ' + secret } }, { ...http, url: http.url + '?token=' + secret },
    { ...http, url: 'https://user:' + secret + '@host.test/path' }, { ...http, url: http.url + '#secret' },
    { ...http, url: 'file:///example' }, { ...http, transport: 'sse' }, { ...http, analysis: 'yes' }
  ]) {
    await expect(change(save(server))).rejects.toThrow(/^(?!.*demo-private-value).+/)
  }
  await expect(access(file())).rejects.toHaveProperty('code', 'ENOENT')
})

it('never overwrites damaged or unknown configuration', async () => {
  await change(save(stdio))
  const original = JSON.parse(await readFile(file(), 'utf8'))
  for (const broken of ['{private-example', JSON.stringify({ ...original, version: 2 }),
    JSON.stringify({ ...original, servers: [stdio, stdio] }), JSON.stringify({ ...original, skills: [
      { id: '../sibling', name: 'sample', analysis: true, assistant: false }
    ] })]) {
    await writeFile(file(), broken)
    await expect(readExtensions(root)).rejects.toThrow(/损坏/)
    await expect(changeExtensions(root, { revision: 'empty', ...save(http) })).rejects.toThrow(/损坏/)
    expect(await readFile(file(), 'utf8')).toBe(broken)
  }
})

it('imports portable copies with resources, offers scoped bodies, then removes just the managed copy', async () => {
  const content = document('alpha', 'user-invocable: false\n').replaceAll('\n', '\r\n')
  const src = await bundle(base, 'original folder', content)
  await mkdir(join(src, 'scripts'))
  await writeFile(join(src, 'scripts', 'task.sh'), 'echo demo', { mode: 0o755 })
  const { skills: [skill] } = await importDirectory(src)
  expect(skill).toMatchObject({ name: 'alpha', description: '示例说明', source: 'managed', analysis: false, assistant: false })
  const copy = join(dirname(skill.path), 'scripts', 'task.sh')
  expect(await readFile(copy, 'utf8')).toBe('echo demo')
  if (process.platform !== 'win32') expect((await stat(copy)).mode & 0o100).toBe(0o100)
  await expect(importDirectory(src)).rejects.toThrow(/同名/)
  await writeFile(join(src, 'SKILL.md'), 'changed source')
  expect(await readExtensionSkill(root, skill.path)).toBe(content)
  await change(scope('skill', 'alpha', 'analysis', true))
  expect((await readExtensions(root, { assistantContent: true })).skills[0]).not.toHaveProperty('content')
  await change(scope('skill', 'alpha', 'assistant', true))
  await change(scope('skill', 'alpha', 'analysis', false))
  expect((await readExtensions(root)).skills[0]).not.toHaveProperty('content')
  expect((await readExtensions(root, { assistantContent: true })).skills[0])
    .toMatchObject({ analysis: false, assistant: true, userInvocable: false, content: '执行说明' })
  await change({ type: 'removeSkill', name: 'alpha' })
  await expect(access(copy)).rejects.toHaveProperty('code', 'ENOENT')
  expect(await readFile(join(src, 'SKILL.md'), 'utf8')).toBe('changed source')
  await expect(readExtensionSkill(root, skill.path)).rejects.toThrow(/列表/)
})

it('lists existing local and bundled skills only in the settings catalog and accepts a local copy', async () => {
  await bundle(join(workspace, '.agents', 'skills'), 'bundled')
  await bundle(join(workspace, '.opencode', 'skills'), 'other')
  const existing = await bundle(localSkills, 'coverage-query')
  const { skills } = await readExtensions(root, options)
  expect(skills.map(item => item.source)).toEqual(['builtin', 'builtin', 'local'])
  expect((await readExtensions(root)).skills).toEqual([])
  expect(await readExtensionSkill(root, skills[0].path, options)).toBe(document('bundled'))
  await expect(readExtensionSkill(root, skills[0].path)).rejects.toThrow(/列表/)
  await expect(readExtensionSkill(root, join(base, 'unknown'), options)).rejects.toThrow(/列表/)
  await expect(change(scope('skill', 'bundled', 'analysis', true))).rejects.toThrow(/只读/)
  await expect(change({ type: 'removeSkill', name: 'coverage-query' })).rejects.toThrow(/只读/)
  await expect(importDirectory(await bundle(base, 'bundled'))).rejects.toThrow(/同名/)
  await importDirectory(existing)
  expect((await readExtensions(root)).skills).toHaveLength(1)
  await change({ type: 'removeSkill', name: 'coverage-query' })
  expect(await readFile(join(existing, 'SKILL.md'), 'utf8')).toBe(document('coverage-query'))
})

it('rejects invalid metadata, empty documents, oversized packages and symlinks', async () => {
  const source = await bundle(base, 'demo')
  const path = join(source, 'SKILL.md')
  for (const text of ['', document('../foo'), document('demo', 'name: duplicate\n'), document('demo', 'disable-model-invocation: true\n'),
    document('demo', 'user-invocable: maybe\n'), document('demo').replace('执行说明', ''), document('demo').replace('示例说明', '')]) {
    await writeFile(path, text)
    await expect(importDirectory(source)).rejects.toThrow(/Skill|SKILL/)
  }
  await truncate(path, 1024 * 1024 + 1)
  await expect(importDirectory(source)).rejects.toThrow(/1 MiB/)
  await writeFile(path, document('demo'))
  const large = join(source, 'large')
  await writeFile(large, '')
  await truncate(large, 32 * 1024 * 1024 + 1)
  await expect(importDirectory(source)).rejects.toThrow(/32 MiB/)
  await rm(large)
  const alias = join(source, 'alias')
  await link(path, alias)
  await expect(importDirectory(source)).rejects.toThrow(/链接/)
  await rm(alias)
  await symlink(base, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(importDirectory(source)).rejects.toThrow(/链接/)
  expect((await readExtensions(root)).skills).toEqual([])
})

it('allows a host-supplied portable root junction but refuses linked skill subdirectories', async () => {
  const source = await bundle(localSkills, 'local')
  const linked = join(base, 'portable')
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(localSkills, linked, type)
  await symlink(source, join(localSkills, 'shadow'), type)
  const snapshot = await readExtensions(root, { localSkills: linked })
  expect(snapshot.skills.map(skill => skill.name)).toEqual(['local'])
  await expect(importDirectory(join(localSkills, 'shadow'))).rejects.toThrow(/链接/)
})

it('permits revocation of an invalidated managed skill and never previews a linked replacement', async () => {
  const { skills: [skill] } = await importDirectory(await bundle(base, 'managed'))
  await change(scope('skill', skill.name, 'assistant', true))
  const bundleDir = dirname(skill.path)
  await rm(bundleDir, { recursive: true })
  const replacement = await bundle(base, 'replacement')
  await symlink(replacement, bundleDir, process.platform === 'win32' ? 'junction' : 'dir')
  const { skills: [broken] } = await readExtensions(root, { assistantContent: true })
  expect(broken).toMatchObject({ error: expect.any(String), assistant: true, analysis: false })
  expect(broken).not.toHaveProperty('content')
  await expect(readExtensionSkill(root, skill.path)).rejects.toThrow(/链接/)
  await expect(change(scope('skill', skill.name, 'analysis', true))).rejects.toThrow(/链接/)
  const updated = await change(scope('skill', skill.name, 'assistant', false))
  expect(updated.skills[0]).toMatchObject({ error: expect.any(String), assistant: false, analysis: false })
  await change({ type: 'removeSkill', name: skill.name })
  expect(await readFile(join(replacement, 'SKILL.md'), 'utf8')).toBe(document('replacement'))
})
