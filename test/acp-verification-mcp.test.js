import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply, Config } from '@deepseek-ai/dsh-subagent-acp'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { expect, it, vi } from 'vitest'

// Check the actual JSON-RPC wire requests. The fixture never executes a gateway command.
async function withWorker(test, providerName = 'pangea-opencode', failure = null) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'acp-live-'))
  const log = path.join(cwd, 'requests.jsonl')
  const scratchDirectory = path.join(cwd, '核验 one')
  const server = {
    name: 'liveverify', command: process.execPath, env: [],
    args: [path.join(cwd, 'plugin files', 'live-verification-mcp.mjs'), '--config', path.join(scratchDirectory, '.gateway.json')],
  }
  const context = new Context()
  let provider, diagnostics
  apply({ logger: { warn() {} }, subprocess: new LocalSubprocessRuntime(context),
    subagents: { registerProvider(value) { provider = value } } }, Config({
    providerName, command: process.execPath, args: [path.resolve('scripts/fixtures/acp-model-agent.mjs')],
    env: { PANGEA_FIXTURE_MODE: 'mcp', PANGEA_FIXTURE_LOG: log, PANGEA_FIXTURE_FAILURE: JSON.stringify(failure) },
    disposeEofGraceMs: 200, disposeGraceMs: 200,
  }))
  const start = async (overrides, stopReason = 'completed') => {
    const run = await provider.start({
      parent: { session: { header: { cwd } } }, prompt: [{ type: 'text', text: 'verify' }],
      signal: AbortSignal.timeout(5000), pangeaCliWorker: true, scratchDirectory, pangeaVerificationMcp: server,
      ...overrides,
    })
    if (overrides?.discoverOnly) return
    try {
      expect((await run.result).stopReason).toBe(stopReason)
      diagnostics = run.readDiagnostics()
      return { taskId: run.id, remoteSessionId: run.remoteSessionId }
    } finally { await run.dispose() }
  }
  try {
    await test({ start, server, cwd, diagnostics: () => diagnostics,
      requests: async () => (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse) })
  } finally {
    await context.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
}

for (const providerName of ['pangea-opencode', 'pangea-codeagent', 'pangea-nga']) {
  it(`sends one liveverify stdio server on ACP creation and restore (${providerName} adapter)`, async () => {
    await withWorker(async ({ start, requests, server, cwd }) => {
      const resume = await start()
      expect(await start({ resume, prompt: [] })).toEqual(resume)
      const messages = await requests()
      expect(messages.filter(row => row.method === 'session/new').map(row => row.params))
        .toEqual([{ cwd, mcpServers: [server] }])
      expect(messages.filter(row => row.method === 'session/load').map(row => row.params))
        .toEqual([{ cwd, sessionId: resume.remoteSessionId, mcpServers: [server] }])
      expect(messages.filter(row => row.method === 'session/prompt')).toHaveLength(1)
    }, providerName)
  }, 15000)
}

it('keeps the bridge out of ordinary workers, model discovery and unbound tasks', async () => {
  await withWorker(async ({ start, requests }) => {
    await start()
    await start({ pangeaVerificationMcp: undefined })
    await start({ pangeaCliWorker: 'true' })
    await start({ scratchDirectory: undefined })
    await start({ discoverOnly: true })
    expect((await requests()).filter(row => row.method === 'session/new').map(row => row.params.mcpServers.length))
      .toEqual([1, 0, 0, 0, 0])
  })
}, 15000)

it('rejects invalid launch options and other tasks’ gateway files', async () => {
  await withWorker(async ({ start, server, cwd }) => {
    const [entry, flag, config] = server.args
    for (const change of [
      { name: 'other' }, { command: 'node' }, { args: ['relative.mjs', flag, config] },
      { args: [entry, flag, path.join(cwd, 'another', '.gateway.json')] },
      { args: [...server.args, 'extra'] }, { env: [{ name: 'CUSTOM', value: 'custom' }] },
    ]) {
      await expect(start({ pangeaVerificationMcp: { ...server, ...change } })).rejects.toThrow(/invalid verification MCP/)
    }
  })
})

it('allows only the exact absolute host Python path, including alongside the Electron marker', async () => {
  const original = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  try {
    await withWorker(async ({ start, server, requests, cwd }) => {
      const python = { name: 'PANGEA_PYTHON', value: path.join(cwd, 'embedded Python', 'python.exe') }
      const electron = { name: 'ELECTRON_RUN_AS_NODE', value: '1' }
      const run = (env, resume) => start({ pangeaVerificationMcp: { ...server, env }, resume })
      vi.stubEnv(python.name, python.value)
      const resume = await run([python])
      await expect(run([{ ...python, value: path.join(cwd, 'other.exe') }])).rejects.toThrow(/invalid verification MCP/)
      await expect(run([python, python])).rejects.toThrow(/invalid verification MCP/)
      Object.defineProperty(process.versions, 'electron', { value: 'fixture', configurable: true })
      await run([electron, python], resume)
      await expect(run([{ ...electron, value: '0' }])).rejects.toThrow(/invalid verification MCP/)
      vi.stubEnv(python.name, 'relative.exe')
      await expect(run([{ ...python, value: 'relative.exe' }])).rejects.toThrow(/invalid verification MCP/)
      const sessions = (await requests()).filter(row => ['session/new', 'session/load'].includes(row.method))
      expect(sessions.map(row => row.params.mcpServers[0].env)).toEqual([[python], [electron, python]])
    })
  } finally {
    vi.unstubAllEnvs()
    if (original) Object.defineProperty(process.versions, 'electron', original)
    else delete process.versions.electron
  }
})

const unsupported = { code: -32602, message: 'Unsupported MCP server' }
for (const message of [unsupported.message, 'Invalid params: unknown field "mcpServers"', 'mcpServers is not supported', '不支持 MCP 服务器']) {
  it(`retries only session/new on the same legacy child before one CLI prompt (${message})`, async () => {
    await withWorker(async ({ start, requests, server, diagnostics }) => {
      const prompt = [{ type: 'text', text: 'Use gateway-cli.txt when liveverify is unavailable.' }]
      await start({ prompt })
      const rows = await requests()
      expect(rows.map(row => row.method)).toEqual(['initialize', 'session/new', 'session/new', 'session/prompt'])
      expect(rows[1].params.mcpServers).toEqual([server])
      expect(rows[2].params).toEqual({ ...rows[1].params, mcpServers: [] })
      expect(rows[3].params.prompt).toEqual(prompt)
      expect(diagnostics().verificationMcpFallback).toBe(true)
    }, 'pangea-nga', { method: 'session/new', onlyWithMcp: true, error: { code: -32602, message } })
  })
}

it.each([
  { code: -32602, message: 'Permission denied: unsupported MCP server' },
  { ...unsupported, data: { reason: 'Permission denied' } },
  { code: -32602, message: 'Invalid params: missing cwd' },
  { code: -32602, message: 'MCP server connection timed out' },
  { code: -32001, message: 'Unsupported MCP server' },
])('propagates an unrelated or ambiguous rejection ($code $message) without a retry', async error => {
  await withWorker(async ({ start, requests }) => {
    await expect(start()).rejects.toThrow(error.message)
    expect((await requests()).map(row => row.method)).toEqual(['initialize', 'session/new'])
  }, 'pangea-nga', { method: 'session/new', error })
})

it('allows no further retries if the empty list also fails', async () => {
  await withWorker(async ({ start, requests }) => {
    await expect(start()).rejects.toThrow(unsupported.message)
    expect((await requests()).map(row => row.method)).toEqual(['initialize', 'session/new', 'session/new'])
  }, 'pangea-nga', { method: 'session/new', error: unsupported })
})

it('never retries a first request that already had no server', async () => {
  await withWorker(async ({ start, requests }) => {
    await expect(start({ pangeaVerificationMcp: undefined })).rejects.toThrow(unsupported.message)
    expect((await requests()).map(row => row.method)).toEqual(['initialize', 'session/new'])
  }, 'pangea-nga', { method: 'session/new', error: unsupported })
})

it('does not create another session after receiving a session update', async () => {
  await withWorker(async ({ start, requests }) => {
    await expect(start()).rejects.toThrow(unsupported.message)
    expect((await requests()).map(row => row.method)).toEqual(['initialize', 'session/new'])
  }, 'pangea-nga', { method: 'session/new', sessionStarted: true, error: unsupported })
})

it('does not fall back after cancellation during session creation', async () => {
  await withWorker(async ({ start, requests }) => {
    const controller = new AbortController()
    await expect(start({ signal: controller.signal, onDiagnostic: ({ stage }) => {
      if (stage === 'session_new') queueMicrotask(() => controller.abort(new Error('fixture cancelled')))
    } })).rejects.toThrow(/fixture cancelled/)
    const messages = await requests()
    expect(messages.some(row => row.method === 'session/prompt')).toBe(false)
    expect(messages.some(row => row.method === 'session/new' && !row.params.mcpServers.length)).toBe(false)
  }, 'pangea-nga', { method: 'session/new', error: unsupported })
})

it('never replaces a resumed session after an unsupported server response', async () => {
  await withWorker(async ({ start, requests }) => {
    await expect(start({ resume: { taskId: 'original', remoteSessionId: 'models-session' } })).rejects.toThrow(unsupported.message)
    expect((await requests()).map(row => row.method)).toEqual(['initialize', 'session/load'])
  }, 'pangea-nga', { method: 'session/load', error: unsupported })
})

it('does not replay any prompt on an unsupported server error during execution', async () => {
  await withWorker(async ({ start, requests, diagnostics }) => {
    await start({}, 'error')
    expect((await requests()).map(row => row.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
    expect(diagnostics().verificationMcpFallback).toBeUndefined()
  }, 'pangea-nga', { method: 'session/prompt', error: unsupported })
})

it('applies a live-only effort after switching to the selected model, before any prompt', async () => {
  await withWorker(async ({ start, requests, diagnostics }) => {
    await start({ agentOptions: { model: 'fixture/selected', verificationEffort: 'low' } })
    const rows = await requests()
    expect(rows.map(row => row.method)).toEqual(['initialize', 'session/new', 'session/set_config_option',
      'session/set_config_option', 'session/prompt'])
    expect(rows.filter(row => row.method === 'session/set_config_option').map(row => row.params))
      .toEqual([{ sessionId: 'models-session', configId: 'llm', value: 'fixture/selected' },
        { sessionId: 'models-session', configId: 'effort', value: 'low' }])
    expect(diagnostics()).toMatchObject({ model: 'fixture/selected', verificationEffortRequested: 'low',
      verificationEffortStatus: 'applied', verificationEffortActual: 'low' })
  })
})

it('keeps the default for unsupported efforts and skips an already active value', async () => {
  await withWorker(async ({ start, requests, diagnostics }) => {
    for (const [model, verificationEffort, status, actual] of [
      ['fixture/default', 'low', 'unsupported', null],
      ['fixture/selected', 'high', 'unsupported', 'medium'],
      ['fixture/selected', 'medium', 'applied', 'medium'],
    ]) {
      await start({ agentOptions: { model, verificationEffort } })
      expect(diagnostics()).toMatchObject({ verificationEffortRequested: verificationEffort,
        verificationEffortStatus: status, verificationEffortActual: actual })
    }
    expect((await requests()).filter(row => row.params?.configId === 'effort')).toHaveLength(0)
  })
})

it('never leaks verification preferences into skill workers or relaxes explicit reasoningEffort', async () => {
  await withWorker(async ({ start, requests, diagnostics }) => {
    const agentOptions = { model: 'fixture/selected', verificationEffort: 'low' }
    await start({ agentOptions, pangeaVerificationMcp: undefined })
    expect(diagnostics().verificationEffortStatus).toBeUndefined()
    await expect(start({ agentOptions: { ...agentOptions, reasoningEffort: 'high' } }))
      .rejects.toThrow(/does not support requested reasoning effort/)
    expect((await requests()).filter(row => row.params?.configId === 'effort')).toHaveLength(0)
  })
})

it('does not claim a requested effort was applied when the worker ignored it', async () => {
  await withWorker(async ({ start, diagnostics }) => {
    await start({ agentOptions: { model: 'fixture/selected', verificationEffort: 'low' } })
    expect(diagnostics()).toMatchObject({ verificationEffortStatus: 'unconfirmed', verificationEffortActual: 'medium' })
  }, 'pangea-opencode', { ignoreEffort: true })
})

it('stops before prompting if a thought-level update silently switches the selected model', async () => {
  await withWorker(async ({ start, requests }) => {
    await expect(start({ agentOptions: { model: 'fixture/selected', verificationEffort: 'low' } }))
      .rejects.toThrow(/model changed/)
    expect((await requests()).some(row => row.method === 'session/prompt')).toBe(false)
  }, 'pangea-opencode', { switchModel: true })
})
