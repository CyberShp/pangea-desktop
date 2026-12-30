import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { instanceDir } from '../isolation.mjs'
import { startHost } from '../launcher.mjs'
import { browserCookie } from '../probe.mjs'

// Only the MR HTTP API is simulated. The actual companion talks to a real
// bare Git repository through the Desktop worker's private Git profile.
async function mockCodeHub(t, git, token, arts) {
  let mr, approved = false
  const api = arts ? '/v4' : '/api/v4'
  const path = api + (arts ? '/repositories/123/merge-requests' : '/projects/123/merge_requests')
  const server = createServer(async (req, res) => {
    const send = (value, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.headers[arts ? 'x-auth-token' : 'private-token'] !== token) return send({}, 401)
    try {
      const url = new URL(req.url, 'http://localhost')
      let text = ''
      for await (const part of req) text += part
      const body = text && JSON.parse(text)
      if (url.pathname === path && req.method === 'GET') {
        const state = url.searchParams.get('state')
        return send(mr && (state === 'all' || state === mr.state) ? [mr] : [])
      }
      if (url.pathname === path && req.method === 'POST' && !mr) {
        if (body.target_branch !== 'master' || !body.source_branch.startsWith('pangea/knowledge/')) return send({}, 400)
        mr = { iid: 1, ...body, state: 'opened', sha: git('rev-parse', body.source_branch) }
        return send(mr, 201)
      }
      if (mr && req.method === 'GET' && url.pathname === path + '/1') return send(mr)
      // CodeArts installations requiring a file_path do not provide a list
      // of changes here. Desktop must fetch the full MR head from Git.
      if (!arts && mr && req.method === 'GET' && url.pathname === path + '/1/diffs') {
        const names = git('diff', '--name-only', '--no-renames', 'master', mr.sha).split('\n')
        return send(names.map(name => ({
          old_path: name, new_path: name,
          diff: git('diff', '--no-ext-diff', 'master', mr.sha, '--', name),
        })))
      }
      const approval = arts
        ? body?.action_type === 'approve' && req.method === 'PUT' && url.pathname === path + '/1/approval'
        : body?.sha === mr?.sha && req.method === 'POST' && url.pathname === path + '/1/approve'
      if (mr && approval) {
        approved = true
        return send({ approved })
      }
      const canMerge = arts ? body?.force_merge === false : body?.sha === mr?.sha
      if (mr && approved && canMerge && req.method === 'PUT' && url.pathname === path + '/1/merge') {
        git('update-ref', 'refs/heads/master', mr.sha, mr.sha + '^')
        mr.state = 'merged'
        return send(mr)
      }
      send({}, 404)
    } catch { send({}, 500) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return 'http://127.0.0.1:' + server.address().port + api
}

for (const adapter of ['GitLab', 'CodeArts']) test('Desktop worker uses private Git and ' + adapter +
  ' profiles for a knowledge contribution, MR review and incremental publication', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pangea-codehub-'))
  const previous = process.env.PANGEA_RC4_INSTANCE_ROOT
  process.env.PANGEA_RC4_INSTANCE_ROOT = join(root, 'instances')
  t.after(async () => {
    if (previous === undefined) delete process.env.PANGEA_RC4_INSTANCE_ROOT
    else process.env.PANGEA_RC4_INSTANCE_ROOT = previous
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const home = join(root, '用户 home')
  const repo = join(root, 'team.git')
  await mkdir(home)
  await mkdir(repo)
  const projectGitProfile = {
    HOME: home, USERPROFILE: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
    GIT_SSH_COMMAND: 'false', SSH_AUTH_SOCK: 'codehub-fixture-socket',
  }
  const configText = '[user]\n  name = Knowledge Author\n  email = author@example.test\n'
  await writeFile(join(home, '.gitconfig'), configText)
  const git = (...args) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', input: '', windowsHide: true,
    env: { ...process.env, ...projectGitProfile, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_LFS_SKIP_SMUDGE: '1' },
  }).trim()
  git('init', '--bare', '-q', '-b', 'master')
  const seed = git('commit-tree', git('mktree'), '-m', 'Empty knowledge repository')
  git('update-ref', 'refs/heads/master', seed)

  const token = 'fixture-' + randomUUID()
  const apiUrl = await mockCodeHub(t, git, token, adapter === 'CodeArts')
  const codeHubProfile = { PANGEA_CODEHUB_TOKEN: token, PANGEA_CODEHUB_API_URL: apiUrl }
  const host = await startHost({ instance: 'workbench', acp: true, projectGitProfile, codeHubProfile })
  const checkPrivate = text => {
    assert.equal(text.includes(token), false, 'private API token leaked')
    assert.equal(text.includes(projectGitProfile.SSH_AUTH_SOCK), false, 'private Git profile leaked')
  }
  try {
    checkPrivate(JSON.stringify(host.evidence))
    const origin = new URL(host.entry).origin
    const cookie = await browserCookie(host.entry)
    async function knowledge(action, payload = {}) {
      const response = await fetch(origin + '/api/pangea-companion/knowledge', {
        method: action ? 'POST' : 'GET', headers: { cookie, origin, 'Content-Type': 'application/json' },
        body: action ? JSON.stringify({ action, ...payload }) : undefined,
        redirect: 'manual', signal: AbortSignal.timeout(30000),
      })
      const raw = await response.text()
      checkPrivate(raw)
      const result = JSON.parse(raw)
      assert.equal(result.status, 'ok', (action || 'overview') + ' ' + result.error)
      return action ? result.data : result
    }
    const config = { enabled: true, url: repo, branch: 'master', directory: 'knowledge', intervalMinutes: 0,
      webUrl: '', apiUrl, project: '123' }
    const initial = await knowledge('codehub-configure', { config })
    assert.equal(initial.commit, seed, initial.warning)
    const doc = { topic: 'NOF', category: '特性知识', title: '账号：qa_demo 192.0.2.45', version: '1.2.3.4',
      body: 'ssh qa_demo@192.0.2.45\n    密码=example token=fixture 2001:db8::1\n对照各路径在线状态。' }
    const draft = await knowledge('save', doc)
    await knowledge('submit', { draftId: draft.id, etag: draft.etag })
    const [proposal] = await knowledge('codehub-list')
    assert.equal(proposal?.iid, 1)
    assert.equal(git('show', '-s', '--format=%an', proposal.sha), 'Knowledge Author')
    assert.equal(git('rev-parse', 'master'), seed)
    assert.deepEqual((await knowledge()).releases, [])
    const { mr, diff } = await knowledge('codehub-diff', { iid: 1 })
    assert.equal(mr.sha, proposal.sha)
    assert.ok(diff.includes('+' + doc.body.replaceAll('\n', '\n+')))
    const review = decision => knowledge('codehub-review', { iid: 1, sha: mr.sha, decision })
    await review('approve')
    assert.equal(git('rev-parse', 'master'), seed)
    await review('merge')
    assert.equal(git('rev-parse', 'master'), mr.sha)
    const synced = await knowledge('codehub-sync')
    assert.equal(synced.commit, mr.sha, synced.warning)
    assert.equal((await knowledge('codehub-sync')).changed, 0)
    const overview = await knowledge()
    assert.equal(overview.releases.length, 1, overview.warning)
    assert.equal(overview.releases[0].title, doc.title)
    assert.equal(overview.releases[0].version, doc.version)
    assert.equal((await knowledge('read', { digest: overview.releases[0].digest })).body, doc.body)
    assert.equal(await readFile(join(home, '.gitconfig'), 'utf8'), configText)
    checkPrivate(git('log', '--all', '-p'))
  } finally { await host.stop() }

  const knowledgeRoot = join(instanceDir('workbench'), 'knowledge')
  for (const name of await readdir(knowledgeRoot, { recursive: true })) {
    if (name.endsWith('.json')) checkPrivate(await readFile(join(knowledgeRoot, name), 'utf8'))
  }
})
