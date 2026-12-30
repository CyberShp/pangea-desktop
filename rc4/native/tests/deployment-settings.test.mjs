import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isolatedEnvironment } from '../isolation.mjs'

test('Windows deployment settings reach the workbench only, without changing its home or creating external mounts', t => {
  const base = mkdtempSync(join(tmpdir(), 'deployment-'))
  const keys = {
    PANGEA_CASE_SEMANTIC_CLI: join(base, 'tool', 'cli.exe'),
    PANGEA_LIVE_READ_GRANTS: JSON.stringify([{domain: 'fixture'}]),
    PANGEA_CASE_SEMANTIC_MODEL: 'local-model',
    PANGEA_CASE_SEMANTIC_CACHE: join(base, 'cache'),
    PANGEA_LOCAL_SKILLS_ROOT: join(base, 'skills'),
    PANGEA_TEAM_KNOWLEDGE_DIR: join(base, 'guides'),
    PANGEA_TEAM_KNOWLEDGE_ID: 'fixture-team',
  }
  const retired = {
    PANGEA_VERIFY_KNOWLEDGE_PACK: join(base, 'pack'),
    PANGEA_VERIFY_OFFICIAL_KNOWLEDGE_PACK: join(base, 'official'),
  }
  const initial = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in initial)) delete process.env[key]
    Object.assign(process.env, initial)
    rmSync(base, {recursive: true, force: true})
  })
  Object.assign(process.env, keys, retired, {PANGEA_RC4_INSTANCE_ROOT: resolve(base, 'instances'),
    PANGEA_KNOWLEDGE_HOME: base, PANGEA_CASE_SEMANTIC_TOKEN: 'private'})
  const product = isolatedEnvironment('main', true)
  const other = isolatedEnvironment('test')
  const launcher = readFileSync(new URL('../../windows/launcher_windows.go', import.meta.url), 'utf8')
  for (const [key, value] of Object.entries(keys)) {
    assert.ok(launcher.includes('"' + key + '"'), key)
    assert.equal(product[key], value)
    assert.equal(other[key], undefined)
  }
  for (const key of Object.keys(retired)) {
    assert.ok(!launcher.includes('"' + key + '"'), key)
    assert.equal(product[key], undefined)
    assert.equal(other[key], undefined)
  }
  assert.equal(existsSync(keys.PANGEA_TEAM_KNOWLEDGE_DIR), false)
  assert.equal(existsSync(keys.PANGEA_LOCAL_SKILLS_ROOT), false)
  assert.equal(product.PANGEA_CASE_SEMANTIC_TOKEN, undefined)
  assert.equal(product.HOME, join(base, 'instances', 'main'))
  assert.equal(product.PANGEA_KNOWLEDGE_HOME, join(product.HOME, 'knowledge'))
  delete process.env.PANGEA_LOCAL_SKILLS_ROOT
  const defaults = isolatedEnvironment('main', true)
  assert.equal(defaults.PANGEA_LOCAL_SKILLS_ROOT, join(product.HOME, 'local-skills'))
  assert.ok(existsSync(defaults.PANGEA_LOCAL_SKILLS_ROOT))
})
