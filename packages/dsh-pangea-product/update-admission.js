import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Product-owned, reversible upgrade admission. The installed Harness does not
// expose a reversible global shutdown gate; its closeInitiators() is terminal.
export const name = 'pangea-update-admission'
export const inject = ['webServer', 'apiProxy', 'agents', 'subagents', 'jobs', 'tools', 'subprocess']
export const UPDATE_ADMISSION_PATH = '/api/pangea-product/update-admission'
export const FROZEN_MESSAGE = '正在准备升级，暂时不能新建、继续任务或执行工具；升级取消后可重试。'

const original = value => value?.[Symbol.for('cordis.original')] ?? value
const terminalJobs = new Set(['completed', 'killed', 'failed'])
const safeHttp = new Set([
  '/api/session.list', '/api/session.history', '/api/session.models',
  '/api/session.cancel', '/api/subagent.cancel', '/api/workspace.list',
  '/api/events.mux', '/api/events.host',
])

// The product opens a workspace and may need an empty session before it can
// signal readiness. Keep those bootstrap operations separate from work itself.
const trialBootstrap = new Set(['/api/workspace.create', '/api/session.create'])

function trialGuard() {
  const journal = process.env.PANGEA_TRIAL_TRANSACTION
  const id = process.env.PANGEA_TRIAL_ID
  if (!journal || !id) return undefined
  const pointer = join(dirname(journal), 'current.json')
  const active = process.env.PANGEA_TRIAL_CANDIDATE
  const version = process.env.PANGEA_TRIAL_VERSION
  const generation = Number(process.env.PANGEA_TRIAL_GENERATION)
  const manifest = process.env.PANGEA_TRIAL_MANIFEST
  return () => {
    try {
      const current = JSON.parse(readFileSync(pointer, 'utf8').replace(/^\uFEFF/, ''))
      return current?.schema_version !== 1 || current.transaction_id !== id ||
        !active || current.active !== active || !version || current.version !== version ||
        !manifest || current.manifest_sha256 !== manifest || current.generation !== generation
    } catch { return true }
  }
}

function failure(code, message) { return Object.assign(new Error(message), { code }) }

export class UpdateAdmission {
  constructor(checkBusy = () => [], requiredParticipants = []) {
    this.checkBusy = checkBusy
    this.requiredParticipants = requiredParticipants
    this.participants = new Map()
    this.stoppers = new Map()
    this.pendingStoppers = new Map()
    this.failedStoppers = new Map()
    this.inFlight = 0
    this.token = null
    this.trial = trialGuard()
  }
  get testing() {
    if (!this.trial) return false
    if (this.trial()) return true
    this.trial = undefined
    return false
  }
  assertOpen() {
    if (this.token || this.testing) throw failure('PANGEA_UPDATE_FROZEN', FROZEN_MESSAGE)
  }
  _busyReasons() {
    const busy = this.inFlight ? ['在途请求或工具操作'] : []
    busy.push(...this.checkBusy())
    for (const [id, check] of this.participants) if (check()) busy.push(id)
    for (const id of this.pendingStoppers.keys()) busy.push(id)
    for (const id of this.failedStoppers.keys()) busy.push(id)
    return [...new Set(busy)]
  }
  _trackStopper(id, operation) {
    const existing = this.pendingStoppers.get(id)
    if (existing) return existing
    const run = Promise.resolve().then(operation).then(
      value => {
        this.failedStoppers.delete(id)
        return value
      },
      error => {
        this.failedStoppers.set(id, error?.message ?? String(error))
        throw error
      },
    ).finally(() => {
      if (this.pendingStoppers.get(id) === run) this.pendingStoppers.delete(id)
    })
    this.pendingStoppers.set(id, run)
    return run
  }
  // Keep synchronous APIs synchronous, and keep admission until async work
  // settles. Nested calls are deliberately counted too: zero is authoritative.
  run(operation) {
    this.assertOpen()
    this.inFlight++
    let result
    try { result = operation() } catch (error) { this.inFlight--; throw error }
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).finally(() => { this.inFlight-- })
    }
    this.inFlight--
    return result
  }
  registerParticipant(id, checkBusy, stop) {
    if (this.participants.has(id)) throw new Error(`Duplicate upgrade participant: ${id}`)
    this.participants.set(id, checkBusy)
    if (stop) this.stoppers.set(id, stop)
    return () => { if (this.participants.get(id) === checkBusy) this.participants.delete(id); this.stoppers.delete(id) }
  }
  freeze(token, allowBusy = false) {
    if (this.testing) throw failure('PANGEA_UPDATE_FROZEN', FROZEN_MESSAGE)
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
      throw failure('PANGEA_UPDATE_BAD_TOKEN', '升级锁标识无效。')
    }
    if (this.token === token) return { ok: true, frozen: true, token }
    if (this.token) throw failure('PANGEA_UPDATE_BUSY', '另一项升级正在准备，请等待其完成。')
    // No await between closing admission, inspecting every owner and rollback.
    // A busy rejection cannot interrupt any existing task in this JS turn.
    this.token = token
    try {
      const missing = this.requiredParticipants.filter(id => !this.participants.has(id))
      if (missing.length) throw failure('PANGEA_UPDATE_UNAVAILABLE', `升级任务检查尚未就绪：${missing.join(', ')}。请重启工作台后重试。`)
      const busy = this._busyReasons()
      if (busy.length && !allowBusy) throw failure('PANGEA_UPDATE_BUSY', `当前仍有运行、排队或收尾中的任务，请结束后再升级（${busy.join('、')}）。`)
      return { ok: true, frozen: true, token }
    } catch (error) {
      this.token = null
      throw error
    }
  }
  async forceStop(token, { timeoutMs = 15000 } = {}) {
    if (this.forcing) throw failure('PANGEA_UPDATE_BUSY', '正在强制停止任务，请等待清理完成。')
    this.freeze(token, true)
    this.forcing = true
    const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 15000)
    const remainingMs = () => Math.max(0, deadline - Date.now())
    const raceDeadline = promise => new Promise((resolve, reject) => {
      const ms = remainingMs()
      if (ms <= 0) return reject(failure('PANGEA_UPDATE_BUSY', '强制停止超时，已解除阻塞；仍有任务正在收尾，请稍后查询或重试强制停止。'))
      const timer = setTimeout(() => reject(failure('PANGEA_UPDATE_BUSY', '强制停止超时，已解除阻塞；仍有任务正在收尾，请稍后查询或重试强制停止。')), ms)
      promise.then(
        value => { clearTimeout(timer); resolve(value) },
        error => { clearTimeout(timer); reject(error) },
      )
    })
    try {
      const missing = this.requiredParticipants.filter(id => !this.stoppers.has(id))
      if (missing.length) throw failure('PANGEA_UPDATE_UNAVAILABLE', `当前组件不支持强制停止：${missing.join('、')}。`)
      const stopperIds = new Set([...this.pendingStoppers.keys(), ...this.stoppers.keys()])
      const stopperRuns = [...stopperIds].map(async id => {
        const existing = this.pendingStoppers.get(id)
        if (existing) {
          await existing
          const check = this.participants.get(id)
          const stop = this.stoppers.get(id)
          if (check?.() && stop) await this._trackStopper(id, stop)
          return
        }
        const stop = this.stoppers.get(id)
        if (stop) await this._trackStopper(id, stop)
      })
      const results = await raceDeadline(Promise.allSettled(stopperRuns))
      const errors = results.filter(result => result.status === 'rejected')
      if (errors.length) throw failure('PANGEA_UPDATE_BUSY', errors.map(result => result.reason?.message ?? String(result.reason)).join('；'))
      // Requests admitted before the freeze may still be unwinding. Never
      // hand off the installation while their writers are alive.
      while (this.inFlight || this.checkBusy().length || [...this.participants.values()].some(check => check()) || this.pendingStoppers.size > 0
        || [...this.failedStoppers.keys()].some(id => id !== 'processes')) {
        if (Date.now() >= deadline) throw failure('PANGEA_UPDATE_BUSY', '停止尚未确认，已保留升级包并解除阻塞，请重试强制停止。')
        await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, remainingMs()))))
      }
      if (this.cleanupProcesses) {
        await raceDeadline(this._trackStopper('processes', () => this.cleanupProcesses()))
      }
      if (this.failedStoppers.size > 0) {
        throw failure('PANGEA_UPDATE_BUSY', `仍有未清理完成的升级资源（${[...this.failedStoppers.keys()].join('、')}），请重试强制停止。`)
      }
      return { ok: true, frozen: true, token }
    } catch (error) {
      this.token = null
      throw error
    } finally {
      this.forcing = false
      if (this.releaseRequested === token) { this.token = null; this.releaseRequested = null }
    }
  }
  status() {
    return {
      ok: true,
      frozen: Boolean(this.token) || this.testing,
      forcing: Boolean(this.forcing),
      busy: this._busyReasons(),
      pendingStoppers: [...this.pendingStoppers.keys()],
      failedStoppers: Object.fromEntries(this.failedStoppers.entries()),
    }
  }
  release(token) {
    if (this.token && this.token !== token) throw failure('PANGEA_UPDATE_BAD_TOKEN', '不能释放另一项升级的任务锁。')
    if (this.forcing) {
      this.releaseRequested = token
      throw failure('PANGEA_UPDATE_BUSY', '停止操作尚未结束，暂不能解除升级保护。')
    }
    this.token = null
    return { ok: true, frozen: false }
  }
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

export function createControlHandler(admission) {
  return async (req, res) => {
    const address = req.socket?.remoteAddress
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)
      || req.headers.origin || req.headers['x-pangea-desktop-update'] !== '1') {
      return json(res, 403, { ok: false, code: 'PANGEA_UPDATE_FORBIDDEN', message: '仅桌面宿主可准备升级。' })
    }
    if (req.method !== 'POST' || req.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
      return json(res, 400, { ok: false, code: 'PANGEA_UPDATE_BAD_REQUEST', message: '升级请求格式无效。' })
    }
    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk.toString()
        if (body.length > 2048) throw failure('PANGEA_UPDATE_BAD_REQUEST', '升级请求过大。')
      }
      const input = JSON.parse(body)
      if (!['freeze', 'force-stop', 'release', 'status'].includes(input.action)) throw failure('PANGEA_UPDATE_BAD_REQUEST', '未知升级操作。')
      const result = input.action === 'force-stop'
        ? await admission.forceStop(input.token)
        : input.action === 'status'
          ? admission.status()
          : await admission[input.action](input.token)
      json(res, 200, result)
    } catch (error) {
      json(res, error.code === 'PANGEA_UPDATE_BUSY' ? 409 : 400, {
        ok: false, code: error.code ?? 'PANGEA_UPDATE_UNAVAILABLE', message: error.message,
      })
    }
  }
}

// Wrap the actual service object, preserving Cordis's scoped `this` receiver.
// Carriers resolve apiProxy methods at invocation, so existing browser/mobile
// connections and direct in-process calls all see the same admission boundary.
export function installUpdateAdmission(ctx, { requiredParticipants = ['companion', 'asset-catalog'] } = {}) {
  const agents = original(ctx.agents)
  const jobs = original(ctx.jobs)
  const subprocess = original(ctx.subprocess)
  const disposers = []
  const attached = new WeakSet()
  const runningSubagents = new Set()
  const admission = new UpdateAdmission(() => {
    const live = agents.list()
    const busy = []
    if (live.some(agent => agent.status !== 'idle'
      || (agent.phase && agent.phase.kind !== 'idle') || agent.inbox?.hasPending)) busy.push('分析会话')
    // Include a stopping job whose owner has already left the agent registry.
    // The packaged LocalJobRegistry exposes its complete store; alternate
    // implementations are queried through every currently attached owner.
    const snapshots = jobs.store instanceof Map
      ? [...jobs.store.values()] : [jobs.list(), ...live.map(agent => jobs.list(agent))].flat()
    if (snapshots.some(job => !terminalJobs.has(job.status))) busy.push('后台作业')
    if (runningSubagents.size) busy.push('执行器回合')
    // Idle reusable ACP workers and idle terminals are not work. The updater
    // owns their verified shutdown; active work is represented by agents,
    // jobs, participants or an admitted tool/request, not process existence.
    return busy
  }, requiredParticipants)
  admission.stoppers.set('harness', async () => {
    const live = agents.list()
    const operations = live.map(agent => (async () => {
      agent.cancel({ kind: 'user' }, { keepInbox: false })
      await agent.whenIdle?.()
    })())
    if (jobs.store instanceof Map) for (const job of jobs.store.values()) {
      if (!terminalJobs.has(job.status)) operations.push(Promise.resolve().then(() => jobs.kill(job.id, job.owner, '强制停止并升级')))
    }
    // Escalate owned process/terminal trees now; waiting for whenIdle first
    // would deadlock on an executor that ignores cancellation.
    if (typeof subprocess.disposeManagedProcesses !== 'function') throw new Error('当前运行时不支持进程清理')
    const settled = Promise.allSettled(operations)
    await subprocess.disposeManagedProcesses()
    const results = await settled
    const errors = results.filter(result => result.status === 'rejected')
    if (errors.length) throw new AggregateError(errors.map(result => result.reason), '分析会话停止失败')
  })
  admission.cleanupProcesses = async () => {
    if (typeof subprocess.disposeManagedProcesses !== 'function') throw new Error('当前运行时不支持进程清理，无法确认升级安全。')
    await subprocess.disposeManagedProcesses()
  }
  function wrap(target, key, make, required = true) {
    target = original(target)
    const previous = target?.[key]
    if (typeof previous !== 'function') {
      if (required) throw new Error(`Upgrade admission requires ${key}()`)
      return
    }
    const descriptor = Object.getOwnPropertyDescriptor(target, key)
    const replacement = make(previous)
    Object.defineProperty(target, key, { configurable: true, writable: true, value: replacement })
    disposers.push(() => {
      if (target[key] !== replacement) return
      if (descriptor) Object.defineProperty(target, key, descriptor)
      else delete target[key]
    })
  }
  const guard = previous => function (...args) { return admission.run(() => previous.apply(this, args)) }
  function attach(agent) {
    agent = original(agent)
    if (attached.has(agent)) return
    attached.add(agent)
    wrap(agent, 'send', guard)
    wrap(agent, 'runMaintenance', guard, false)
  }
  try {
    for (const key of ['create', 'resume']) wrap(agents, key, previous => function (...args) {
      if (admission.testing) return previous.apply(this, args)
      return admission.run(() => previous.apply(this, args))
    })
    wrap(agents, 'enter', previous => function (agent, ...args) {
      if (admission.testing) { attach(agent); return previous.call(this, agent, ...args) }
      return admission.run(() => { attach(agent); return previous.call(this, agent, ...args) })
    })
    for (const agent of agents.list()) attach(agent)
    wrap(ctx.subagents, 'start', previous => function (...args) {
      return admission.run(async () => {
        const run = await previous.apply(this, args)
        // A one-shot remote run need not have a native Agent or a jobs record.
        // Its published result, rather than its process lifetime, owns busy.
        if (run?.result && typeof run.result.then === 'function') {
          runningSubagents.add(run)
          Promise.resolve(run.result).then(() => runningSubagents.delete(run), () => runningSubagents.delete(run))
        }
        wrap(run, 'continuePrompt', guard, false)
        return run
      })
    })
    for (const key of ['startContinuable', 'followup']) wrap(ctx.subagents, key, guard)
    wrap(jobs, 'start', guard)
    for (const key of ['spawn', 'spawnTerminal']) wrap(subprocess, key, guard)
    // This also covers a pending tool approval before tools/execute begins.
    wrap(ctx.tools, 'prepareExecution', guard)
    disposers.push(ctx.tools.guard(() => admission.token || admission.testing ? FROZEN_MESSAGE : undefined))
    disposers.push(ctx.on('tools/execute', (_exec, next) => admission.run(next)))
    for (const [domain, methods] of [
      ['sessions', ['create', 'fork', 'prompt', 'updateQueue']],
      ['subagents', ['prompt']],
      ['goals', ['create']],
    ]) for (const key of methods) wrap(ctx.apiProxy[domain], key, previous => function (request, ...args) {
      if (domain === 'sessions' && key === 'create' && request?.payload?.workspaceId && admission.testing) {
        return previous.call(this, request, ...args)
      }
      try { return admission.run(() => previous.call(this, request, ...args)) } catch (error) {
        if (error.code !== 'PANGEA_UPDATE_FROZEN') throw error
        return Promise.resolve({ rpcId: request.rpcId, result: { ok: false, error: {
          code: 'agent-busy', message: FROZEN_MESSAGE, details: { reason: error.code },
        } } })
      }
    })
    wrap(ctx.apiProxy, 'respond', guard)
    wrap(ctx.webServer, 'match', previous => function (pathname) {
      const route = previous.call(this, pathname)
      if (!route || pathname === UPDATE_ADMISSION_PATH || !pathname.startsWith('/api/')) return route
      return { ...route, handler: (req, res) => {
        if (safeHttp.has(pathname) || (trialBootstrap.has(pathname) && admission.testing)) return route.handler(req, res)
        try { return admission.run(() => route.handler(req, res)) } catch (error) {
          if (error.code !== 'PANGEA_UPDATE_FROZEN') throw error
          return json(res, 503, { ok: false, status: 'error', code: error.code, message: error.message, error: error.message })
        }
      } }
    })
    disposers.push(ctx.webServer.register({ kind: 'exact', path: UPDATE_ADMISSION_PATH, handler: createControlHandler(admission) }))
    disposers.push(ctx.provide('pangeaUpdateAdmission', admission))
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose()
    throw error
  }
  const dispose = () => { for (const cleanup of disposers.reverse()) cleanup() }
  return { admission, dispose }
}

export function apply(ctx) {
  const { dispose } = installUpdateAdmission(ctx)
  ctx.effect(() => dispose, 'PANGEA reversible update admission')
}
