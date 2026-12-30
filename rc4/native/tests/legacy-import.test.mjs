import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { previewLegacyImport, importLegacyData } from '../../../src/main/legacy-import.ts'
import { resumeCrashedTasks } from '../auto-resume.mjs'

const store = join('dsh-pangea-companion', 'tasks-v1.json')
const get = path => fs.readFile(path, 'utf8')
const load = async path => JSON.parse(await get(path))
const absent = file => assert.rejects(fs.lstat(file), { code: 'ENOENT' })
async function put(file, value = 'fixture') {
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value))
}
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {
  encoding: 'utf8', env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' },
}).trim()

async function fixture(t, layout = '5.0.1') {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'legacy-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const portable = layout === '3.0.41'
  const source = join(root, portable ? '便携' : layout === '3.0.42' ? 'PANGEA-v16' : '自选 旧数据')
  const instance = portable ? source : join(source, 'instances', 'workbench')
  const work = join(instance, portable ? 'launch-root' : 'work')
  const data = join(work, 'pangea-data')
  const roaming = join(root, 'Roaming')
  const profile = portable ? join(roaming, 'pangea-desktop', 'harness') : join(instance, 'dsh')
  const home = join(root, 'new', 'instances', 'workbench')
  const out = join(home, 'work', 'pangea-data')
  const moved = layout === '5.0.0'
  const workspace = moved ? 'D:\\Old Install\\instances\\workbench\\work' : work
  const data_root = moved ? win32.join(workspace, 'pangea-data') : data
  await fs.mkdir(join(out, 'runs'), { recursive: true })
  await put(join(home, 'work', '.agents', 'pangea', 'dsh.md'), 'current template')
  await put(join(work, '.agents', 'pangea', 'dsh.md'), 'old template')
  await put(join(profile, 'credentials.json'), { token: 'old-login' })
  await put(join(profile, 'dsh-pangea-companion', 'acp-runtime-v1.json'), { command: 'old agent' })
  const repo = join(data, 'repositories', '驱动 + TCP')
  await put(join(repo, 'driver.c'), 'return 0;')
  await put(join(repo, '.env'), 'SECRET=known')
  await put(join(data, 'repositories', '.pangea-import-stale', 'partial'))
  const run = join(data, 'runs', 'run1')
  const report = portable ? join('正式输出', '完整分析报告.md') : 'report.md'
  await put(join(run, report), 'history ' + data_root)
  await put(join(run, 'cases.json'), [{ case_key: 'case1', body: 'same case' }])
  await put(join(run, 'acp-workers.json'), { owner: { active: true }, token: 'old-login' })
  await put(join(run, 'progress.json'), { run_id: 'run1', lifecycle_status: 'complete', data_root })
  await put(join(data, '.pangea', 'live-verification', 'verify1', 'record.json'), { run_id: 'run1', case_key: 'case1', status: 'passed' })
  await put(join(data, '.pangea', 'live-verification', 'verify1', 'scratch', '.gateway.json'), { token: 'secret' })
  await put(join(data, '.pangea', 'repository-settings', '驱动 + TCP.json'), {
    personal_branch: 'paul', auto_sync: false, password: 'secret', command: 'reject',
    pipeline_url: 'https://user:secret@private.example/job',
    official_git_url: 'https://example.test/book', official_git_branch: 'retired',
    knowledge_pack_dir: (moved ? win32.join : join)(data_root, 'knowledge-pack'),
    git_path: (moved ? win32.join : join)(data_root, 'repositories', '驱动 + TCP'),
  })
  await put(join(data, '.pangea', 'verify-settings.json'), { official_git_url: 'https://example.test/book', api_key: 'private' })
  await put(join(data, 'knowledge-pack', 'catalog.json'), {})
  await put(join(data, 'official-knowledge-pack', 'catalog.json'), {})
  await put(join(data, 'skills', 'project', 'SKILL.md'))
  await put(join(instance, 'local-skills', 'personal', 'SKILL.md'))
  await put(join(instance, 'local-skills', 'personal', 'scripts', 'run.py'))
  await put(join(profile, 'skills', 'shared.md'))
  const completed = { task_id: 'done', workspace, data_root, run_id: 'run1', repository: '驱动 + TCP', status: 'completed' }
  const worker = { host_process_id: 982113, job_id: 'job1', runtime_instance_id: 'old', execution_status: 'running' }
  const active = { ...completed, ...worker, task_id: 'active', run_id: 'run2', status: 'running',
    attempts: [worker], workflow_version: 'source-first-v1', api_key: 'do not save' }
  await put(join(data, 'runs', 'run2', 'progress.json'), { run_id: 'run2', lifecycle_status: 'running' })
  const foreign = { ...completed, workspace: join(root, 'other'), task_id: 'foreign' }
  await put(join(profile, store), { version: 1, tasks: { done: completed, active, foreign } })
  return { root, source, home, profile, work, instance, data, out, repo, roaming, report, data_root,
    preview: () => previewLegacyImport(source, home, roaming) }
}

for (const layout of ['3.0.41', '3.0.42', '5.0.0', '5.0.1']) {
  test(layout + ' reads legacy data without writes and preserves report, cases, verification and task IDs', async t => {
    const f = await fixture(t, layout)
    const original = await get(join(f.profile, store))
    const before = await fs.readdir(f.home)
    const preview = await f.preview()
    assert.equal(preview.layout.split(' ')[0], layout.startsWith('5.') ? '5.x' : layout)
    assert.deepEqual([preview.repositories, preview.tasks, preview.reports, preview.skills, preview.settings, preview.paused],
      [1, 2, 1, layout === '3.0.41' ? 2 : 3, 1, 1])
    assert.deepEqual(await fs.readdir(f.home), before)
    assert.equal((await previewLegacyImport(f.data, f.home, f.roaming)).revision, preview.revision)
    assert.deepEqual(await importLegacyData(preview, f.home), { alreadyImported: false })
    const { tasks } = await load(join(f.home, 'dsh', store))
    assert.deepEqual(Object.keys(tasks).sort(), ['active', 'done'])
    assert.equal(tasks.done.workspace, join(f.home, 'work'))
    assert.equal(tasks.done.data_root, f.out)
    assert.equal(tasks.done.run_id, 'run1')
    assert.equal(tasks.active.execution_status, 'interrupted')
    assert.equal(tasks.active.attempts[0].execution_status, 'interrupted')
    assert.equal(tasks.active.host_process_id, undefined)
    assert.doesNotMatch(JSON.stringify(tasks), /do not save|982113/)
    const run = join(f.out, 'runs', tasks.done.run_id)
    assert.equal((await load(join(run, 'progress.json'))).data_root, f.out)
    assert.equal(await get(join(run, f.report)), 'history ' + f.data_root)
    const [record] = await load(join(run, 'cases.json'))
    const verification = await load(join(f.out, '.pangea/live-verification/verify1/record.json'))
    assert.equal(verification.case_key, record.case_key)
    assert.equal(verification.run_id, tasks.done.run_id)
    const checkout = join(f.out, 'repositories', tasks.done.repository)
    assert.equal(await get(join(checkout, 'driver.c')), 'return 0;')
    assert.deepEqual(await load(join(f.out, '.pangea/repository-settings/驱动 + TCP.json')),
      { personal_branch: 'paul', git_path: checkout, auto_sync: false })
    await absent(join(f.out, '.pangea/verify-settings.json'))
    for (const name of ['knowledge-pack', 'official-knowledge-pack']) {
      await absent(join(f.out, name))
      assert.deepEqual(await load(join(f.data, name, 'catalog.json')), {})
    }
    assert.equal(await get(join(f.home, 'work/.agents/pangea/dsh.md')), 'current template')
    assert.equal(await get(join(f.home, 'local-skills/personal/SKILL.md')), 'fixture')
    for (const file of ['local-skills/personal/scripts', 'dsh/credentials.json', 'dsh/dsh-pangea-companion/acp-runtime-v1.json',
      'work/pangea-data/.pangea/live-verification/verify1/scratch', 'work/pangea-data/repositories/.pangea-import-stale']) await absent(join(f.home, file))
    await absent(join(checkout, '.env'))
    await absent(join(run, 'acp-workers.json'))
    assert.equal(await get(join(f.profile, store)), original)
    assert.equal(await get(join(f.repo, '.env')), 'SECRET=known')
    await put(join(checkout, 'driver.c'), 'new edit')
    assert.equal((await f.preview()).alreadyImported, true)
    assert.equal((await importLegacyData(preview, f.home)).alreadyImported, true)
    assert.equal(await get(join(checkout, 'driver.c')), 'new edit')
    if (process.platform !== 'win32') {
      t.mock.method(process, 'kill', () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) })
      t.mock.method(globalThis, 'fetch', () => assert.fail('import must not dispatch work'))
      const receipt = await resumeCrashedTasks({ env: { DSH_HOME: join(f.home, 'dsh'), PANGEA_WORKSPACE_ROOT: join(f.home, 'work'), PANGEA_DATA_ROOT: f.out },
        entry: 'http://127.0.0.1:1234/', previousPid: 982113, ctx: {} })
      assert.deepEqual(receipt.resumed, [])
      assert.ok(receipt.skipped.some(row => row.task_id === 'active' && row.reason === 'OWNER_MISMATCH'))
      assert.equal(globalThis.fetch.mock.callCount(), 0)
    }
  })
}

test('Git history stays readable without carrying old commands or login settings', async t => {
  const f = await fixture(t)
  git(f.repo, 'init', '-q', '-b', 'main')
  git(f.repo, 'add', 'driver.c')
  git(f.repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'fixture')
  git(f.repo, 'remote', 'add', 'origin', 'https://example.test/team/main')
  git(f.repo, 'remote', 'set-url', '--push', 'origin', 'git@alias:me/fork.git')
  git(f.repo, 'config', 'credential.helper', 'old-credential')
  git(f.repo, 'config', 'core.sshCommand', 'old-ssh')
  await put(join(f.repo, '.git/hooks/pre-commit'), 'old hook')
  const source = await get(join(f.repo, '.git/config'))
  await importLegacyData(await f.preview(), f.home)
  const checkout = join(f.out, 'repositories', '驱动 + TCP')
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), git(f.repo, 'rev-parse', 'HEAD'))
  assert.equal(git(checkout, 'remote', 'get-url', 'origin'), 'https://example.test/team/main')
  assert.equal(git(checkout, 'remote', 'get-url', '--push', 'origin'), 'git@alias:me/fork.git')
  assert.doesNotMatch(await get(join(checkout, '.git/config')), /old-credential|old-ssh/)
  await absent(join(checkout, '.git/hooks'))
  assert.equal(await get(join(f.repo, '.git/config')), source)
})

test('a portable extracted package uses its own profile instead of the global one', async t => {
  const f = await fixture(t, '3.0.41')
  const unpacked = join(f.source, 'win-unpacked')
  await fs.mkdir(unpacked)
  await fs.rename(f.work, join(unpacked, 'launch-root'))
  const profile = join(f.source, 'data/profile/harness')
  await fs.mkdir(dirname(profile), { recursive: true })
  await fs.rename(f.profile, profile)
  const info = await f.preview()
  assert.equal(info.tasks, 2)
  await importLegacyData(info, f.home)
  assert.equal((await load(join(f.home, 'dsh', store))).tasks.done.workspace, join(f.home, 'work'))
})

test('overlap, changed selection, invalid roots and non-empty workspaces are refused without changing records', async t => {
  const f = await fixture(t)
  const snapshot = await f.preview()
  await assert.rejects(previewLegacyImport(f.home, f.home), /互相包含/)
  await assert.rejects(previewLegacyImport(f.repo, f.home), /未找到/)
  const profile = join(f.profile, store)
  const value = await load(profile)
  value.tasks.done.title = 'changed since preview'
  await put(profile, value)
  await assert.rejects(importLegacyData(snapshot, f.home), /重新预览/)
  const changed = await f.preview()
  await put(join(f.out, 'important.txt'), 'do not touch')
  await assert.rejects(importLegacyData(changed, f.home), /未覆盖/)
  assert.equal(await get(join(f.out, 'important.txt')), 'do not touch')
  await fs.rm(join(f.out, 'important.txt'))
  await put(join(f.home, 'dsh', store), 'my tasks')
  await assert.rejects(f.preview(), /未覆盖/)
  assert.equal(await get(join(f.home, 'dsh', store)), 'my tasks')
})

test('unchanged previews cannot follow source or destination junctions', async t => {
  const f = await fixture(t)
  const link = join(f.repo, 'alias')
  const original = await f.preview()
  await fs.symlink(f.profile, link, 'junction')
  await assert.rejects(importLegacyData(original, f.home), /链接/)
  await absent(join(f.out, 'repositories'))
  await fs.unlink(link)
  await fs.symlink(f.profile, join(f.home, 'dsh'), 'junction')
  await assert.rejects(f.preview(), /链接/)
  assert.equal((await load(join(f.profile, store))).tasks.active.execution_status, 'running')
})

for (const phase of ['copy', 'publish']) test('interruption during ' + phase + ' resumes without replacing the source or making duplicates', async t => {
  const f = await fixture(t)
  const preview = await f.preview()
  const key = phase === 'copy' ? 'copyFile' : 'rename'
  const real = fs[key]
  const method = t.mock.method(fs, key, async (from, to, ...args) => {
    if (phase === 'copy' ? from.endsWith('driver.c') : to === join(f.home, 'local-skills')) throw new Error('interrupted')
    return real(from, to, ...args)
  })
  try { await assert.rejects(importLegacyData(preview, f.home), /interrupted/) }
  finally { method.mock.restore() }
  const published = join(f.out, 'repositories', '驱动 + TCP', 'driver.c')
  let inode
  if (phase === 'copy') await absent(published)
  else inode = (await fs.stat(published, { bigint: true })).ino
  assert.equal((await f.preview()).alreadyImported, false)
  await importLegacyData(await f.preview(), f.home)
  if (inode) assert.equal((await fs.stat(published, { bigint: true })).ino, inode)
  assert.equal(await get(published), await get(join(f.repo, 'driver.c')))
  assert.deepEqual(await fs.readdir(join(f.out, 'repositories')), ['驱动 + TCP'])
  assert.equal((await f.preview()).alreadyImported, true)
})

test('an empty v1 task index is archived, while unknown metadata remains protected', async t => {
  const f = await fixture(t)
  const index = join(f.home, 'dsh', store)
  await put(index, { version: 1, tasks: {}, note: 'keep' })
  await assert.rejects(f.preview(), /未覆盖/)
  await put(index, { version: 1, tasks: {} })
  await importLegacyData(await f.preview(), f.home)
  assert.deepEqual(await load(join(f.home, '.pangea-legacy-import-v1', 'empty-index.json')), { version: 1, tasks: {} })
  assert.equal((await load(index)).tasks.done.run_id, 'run1')
  assert.equal((await load(join(f.home, '.pangea-legacy-import-v1', 'started.json'))).source, f.source)
})
