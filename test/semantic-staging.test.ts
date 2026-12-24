import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

it('accepts matching staging metadata and rejects a stale Agent lock or missing OpenCode tools', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'semantic-staging-'))
  const project = path.resolve(import.meta.dirname, '..')
  const write = async (file: string, value: string) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await writeFile(path.join(root, file), value)
  }
  try {
    await mkdir(path.join(root, 'scripts'))
    for (const script of ['verify-pangea-staging.mjs', 'product-agent-assets.mjs']) {
      await cp(path.join(project, 'scripts', script), path.join(root, 'scripts', script))
    }
    const components = JSON.parse(await readFile(path.join(project, 'pangea.components.json'), 'utf8'))
    await write('pangea.components.json', JSON.stringify(components))
    const manifest = { components: {
      dsh_pangea: { commit: components.dshPangea.commit },
      pangea_agent: { commit: components.pangeaAgent.commit },
      pangea_verify: { commit: components.pangeaVerify.commit },
    } }
    await write('.pangea-build/manifest.json', JSON.stringify(manifest))
    await write('.pangea-build/plugins/dsh-pangea/package.json', '{"version":"fixture"}')
    await write('.pangea-build/plugins/dsh-pangea-companion/package.json', '{"exports":{"./report-policy":"./src/report-policy.js"}}')
    await write('.pangea-build/plugins/dsh-pangea-asset-catalog/package.json', '{}')
    await write('.pangea-build/plugins/dsh-pangea/cordis.patch.yml', '- id: pangea-report-policy\n')
    const runtime = '.pangea-build/runtime/pangea-runtime/'
    await write(runtime + 'src/pangea_agent/cli/main.py', '# adapter fixture\n')
    await write(runtime + 'src/pangea_agent/cli/adapter_api.py', '# source-first-v1 next_actions fixture\n')
    await write('agent/.agents/pangea/dsh.md', '# source-first-v1 fixture\n')
    await write('agent/.agents/skills/private-house-code/SKILL.md', 'development')
    await write('agent/.opencode/skills/unreleased/SKILL.md', 'development')
    await write('agent/.opencode/skills/product-blackbox-test-case/SKILL.md', 'bundled')
    execFileSync(process.execPath, [path.join(root, 'scripts/product-agent-assets.mjs'), path.join(root, 'agent'), path.join(root, runtime)])
    for (const file of [
      '.pangea-build/plugins/dsh-pangea-companion/vendor/pangea-verify/src/index.js',
      '.pangea-build/plugins/dsh-pangea-companion/vendor/pangea-verify/bin/cli.mjs',
      '.pangea-build/plugins/dsh-pangea-companion/vendor/pangea-verify/skills/live-test-expert/SKILL.md',
      runtime + 'docs/source-first-cli-worker.md',
      ...['planning', 'analysis', 'review'].flatMap(role =>
        ['.agents/pangea', '.opencode/agents'].map(directory => `${runtime}${directory}/${role}-worker.md`)),
      runtime + 'src/pangea_agent/graph/nodes/source_first.py',
      runtime + 'src/pangea_agent/rubrics/builtin/behavior_test_generation.md',
      runtime + 'src/pangea_agent/analysis_scenarios.py',
      ...['common_generation', 'common_review', 'flow', 'planning', 'module', 'risk', 'risk_review', 'branch', 'coverage'].map(name =>
        `${runtime}src/pangea_agent/rubrics/builtin/scene_${name}.md`),
      ...['c_cpp_risk_methods', 'lua_risk_methods'].map(name => `${runtime}src/pangea_agent/rubrics/builtin/${name}.md`),
      runtime + '.opencode/agents/pangea-agent.md',
      runtime + '.opencode/plugins/pangea.ts',
      '.pangea-build/runtime/python/python.exe',
      '.pangea-build/update/pangea-update.json',
      'build/apply-portable-update.ps1',
      'node_modules/dsh-pangea-product/cordis.patch.yml',
    ]) await write(file, 'metadata test fixture')
    const verify = () => execFileSync(process.execPath, [path.join(root, 'scripts/verify-pangea-staging.mjs')], { encoding: 'utf8', stdio: 'pipe' })
    expect(verify()).toContain('staging verified')
    for (const directory of ['.agents/skills', '.opencode/skills/unreleased']) {
      await write(runtime + directory + '/SKILL.md', 'stale staging')
      expect(verify).toThrow(/Unexpected PANGEA runtime asset/)
      await rm(path.join(root, runtime + directory), { recursive: true })
    }
    // Windows PowerShell 5.1 Set-Content -Encoding UTF8 emits a BOM.
    await write('.pangea-build/manifest.json', '\uFEFF' + JSON.stringify(manifest))
    expect(verify()).toContain('staging verified')
    manifest.components.pangea_agent.commit = '0'.repeat(40)
    await write('.pangea-build/manifest.json', '\uFEFF' + JSON.stringify(manifest))
    expect(verify).toThrow(/does not match the locked pangea-agent commit/)
    manifest.components.pangea_agent.commit = components.pangeaAgent.commit
    await write('.pangea-build/manifest.json', JSON.stringify(manifest))
    await rm(path.join(root, runtime + '.opencode/plugins/pangea.ts'))
    expect(verify).toThrow(/staging is incomplete/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
