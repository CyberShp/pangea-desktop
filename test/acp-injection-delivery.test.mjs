import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'

const companionRoot = process.env.PANGEA_TEST_COMPANION_ROOT
// Resolve the same provider as the selected Companion. A missing standalone
// installation must fail the test rather than silently use the legacy adapter.
const standalone = companionRoot && existsSync(path.join(companionRoot, 'src/acp-runtime.js'))
const serviceName = standalone ? 'pangeaAcp' : 'subagents'
const providerModule = process.env.PANGEA_TEST_ACP_MODULE || (standalone &&
  createRequire(path.resolve(companionRoot, 'package.json')).resolve('dsh-pangea-acp'))
const { apply, Config, createAcpService } = await import(providerModule
  ? pathToFileURL(path.resolve(providerModule)).href : '@deepseek-ai/dsh-subagent-acp')
const companion = companionRoot && await import(pathToFileURL(path.join(companionRoot, 'src/fault-injection-agent.js')).href)
// Release regression also runs against the previously locked Companion.
// Keep its original eight checks and add continuation checks on capable builds.
const longTasks = companion?.INJECTION_BUDGET_DEFAULTS?.streamQuietMs != null
// Real companion generator, shipped ACP adapter, SDK, subprocess and filesystem.
// The JSON-RPC CLI is a deterministic fixture, not the internal CodeAgent binary.
for (const [mode, error] of [
  ['injection-result', null],
  ['connection-error', /Unable to connect: ConnectionRefused/],
  ['silent-session-error', failure => {
    assert.match(failure.message, /未交付.*task-fixture.*remote-fixture/)
    if (longTasks) assert.match(failure.message, /ConnectionRefused/)
    return true
  }],
  ['injection-invalid-json', /打桩生成结果不可读取.*JSON/],
  ...(longTasks ? [
    ['injection-session-error', /ConnectionRefused upstream/],
    ['injection-late-bash', null],
    ['injection-max-tokens', null],
    ['injection-length-meta', null],
  ] : []),
  ['max_tokens', /打桩生成结束：max-tokens/],
  ['cancelled', /打桩生成结束：aborted/],
  ['mid-turn-crash-open-pipe', /exitCode=2/],
  ['mid-turn-stall-resume', null],
]) test(`ACP → injection delivery: ${mode}`, {
  skip: !companionRoot && 'Set PANGEA_TEST_COMPANION_ROOT to the pinned Companion plugin directory',
  timeout: mode === 'injection-late-bash' ? 25000 : 10000,
}, async t => {
  const { createInjectionGenerator } = companion
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'acp-injection-'))
  const outputPath = path.join(cwd, 'result.json')
  await mkdir(path.join(cwd, '.agents/pangea'), { recursive: true })
  await writeFile(path.join(cwd, '.agents/pangea/dsh.md'), '# fixture')
  const context = new Context(), events = [], workers = []
  let provider, worker, telemetry, disposed = 0
  const config = {
    providerName: 'pangea-nga', command: process.execPath,
    args: [path.resolve('scripts/fixtures/acp-diagnostic-agent.mjs')],
    env: { PANGEA_FIXTURE_MODE: mode, PANGEA_FIXTURE_OUTPUT: outputPath }, disposeEofGraceMs: 100, disposeGraceMs: 100,
  }
  if (standalone) {
    const service = createAcpService({ providers: [config] })
    t.after(() => service.dispose())
    provider = service.getProvider(config.providerName)
  } else {
    apply({ logger: { warn() {} }, subprocess: new LocalSubprocessRuntime(context),
      subagents: { registerProvider(value) { provider = value } } }, Config(config))
  }
  const runtime = { agents: { get: () => ({ session: { header: { cwd } } }) }, [serviceName]: {
    start: async (_, request) => {
      worker = await provider.start({ ...request, onSessionEvent: value => { events.push(value); request.onSessionEvent?.(value) } })
      workers.push(worker)
      const dispose = worker.dispose.bind(worker)
      worker.dispose = async () => { disposed++; await dispose() }
      return worker
    },
  } }
  try {
    const lateBash = mode === 'injection-late-bash'
    const truncated = longTasks && ['injection-max-tokens', 'injection-length-meta', 'max_tokens'].includes(mode)
    const budget = {
      'mid-turn-stall-resume': { stallDurationMs: 120, cancelGraceMs: 40, pollMs: 25, hardDurationMs: 5000 },
      'injection-late-bash': { softToolCalls: 1, pollMs: 25 },
    }[mode] ?? {}
    const generate = createInjectionGenerator(runtime, { resolveModel: async () => 'fixture/model', createSession: async () => 'parent', budget })
    const result = generate({ record: { id: 'task-fixture', provider_id: 'pangea-nga', agent_model: 'fixture/model' },
      cwd, scratchDirectory: cwd, outputPath, prompt: 'generate fixture result',
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(lateBash ? 22000 : 7000)]),
      onStarted: async () => {}, onTelemetry: value => { telemetry = value } })
    if (error) await assert.rejects(result, error)
    else if (lateBash || truncated) {
      assert.deepEqual(await result, { summary: 'continued delivery', edits: [{ repo_id: 'r', path: 'a.c', before: '0', after: '1' }] })
    } else if (mode === 'mid-turn-stall-resume') {
      assert.deepEqual(await result, { summary: 'resumed delivery', edits: [{ repo_id: 'r', path: 'a.c', before: '0', after: '1' }] })
      assert.equal(workers.length, 2, 'must spawn resumed worker via session/load')
    } else assert.deepEqual(await result, { summary: 'fixture delivery', edits: [] })
    assert.equal(disposed, workers.length)
    for (const w of workers) assert.equal(w.readDiagnostics().processExited, true)
    const prompts = events.filter(event => event.type === 'prompt')
    const turns = events.filter(event => event.type === 'turn_end')
    if (lateBash || truncated) {
      assert.equal(workers.length, 1)
      assert.equal(prompts.length, 2, 'exactly one continuation must reach the original session')
      assert.equal(turns.length, 2)
      assert.notEqual(prompts[0].request_id, prompts[1].request_id)
      assert.match(prompts[1].prompt[0].text, /result\.json/)
    }
    if (truncated) {
      assert.equal(telemetry.length_continuations, 1)
      assert.deepEqual(turns.map(turn => turn.protocol_stop_reason),
        [mode === 'injection-length-meta' ? 'end_turn' : 'max_tokens', mode === 'max_tokens' ? 'max_tokens' : 'end_turn'])
    }
    if (lateBash) {
      assert.equal(telemetry.budget_wrapup_reason, 'tool_budget')
      assert.ok(telemetry.quiescence_wait_ms >= 11000, 'wait must cover the delayed tool close at 12 seconds')
      assert.deepEqual(turns.map(turn => turn.protocol_stop_reason), ['cancelled', 'end_turn'])
      const updates = events.filter(event => event.type === 'session_update' && event.update.toolCallId)
      assert.deepEqual(updates.map(({ update }) => [update.toolCallId, update.status]), [
        ['initial-read', 'in_progress'], ['late-bash', 'in_progress'], ['initial-read', 'completed'], ['late-bash', 'failed'],
      ])
      assert.ok(events.indexOf(turns[0]) < events.indexOf(updates[1]), 'Bash must arrive after the prompt cancellation response')
      assert.ok(events.indexOf(updates[3]) < events.indexOf(prompts[1]), 'wait for the late Bash terminal event before continuing')
      assert.equal(events.some(event => event.type === 'continuation_rejected'), false)
    }
    if (mode === 'connection-error') {
      assert.equal(events.find(event => event.type === 'turn_end').stop_reason, 'error')
      assert.match(worker.readDiagnostics().errorSummary, /ConnectionRefused/)
    }
    if (mode === 'injection-session-error') {
      assert.equal(events.filter(event => event.type === 'session.error').length, 1)
      assert.equal(telemetry.diagnostic.kind, 'connection')
      assert.equal(telemetry.diagnostic.error_code, '503')
    }
    if (mode === 'silent-session-error') {
      assert.equal(turns[0].protocol_stop_reason, 'end_turn')
      assert.equal(prompts.length, 1)
      if (longTasks) assert.match(telemetry.diagnostic.stderr_tail, /session\.error ConnectionRefused/)
    }
  } finally {
    for (const w of workers) await w?.dispose()
    await context.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
