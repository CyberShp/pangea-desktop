import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { runWriterIdle } from './isolation.mjs'
import { jobId, windowsJobDrained } from './windows-host.mjs'
import { browserCookie, readWorkspace } from './probe.mjs'

const object = value => value && typeof value === 'object' && !Array.isArray(value)
const id = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value)
const pid = value => Number.isInteger(value) && value > 1 && value <= 0x7fffffff
const identity = ['attempt_id', 'job_id', 'owner_session_id', 'runtime_instance_id', 'host_process_id', 'job_started_at', 'provider']
const previousFields = [...identity, 'run_id', 'agent_model']
const inProgress = new WeakMap()
const windows = process.platform === 'win32'
const canonical = async path => {
  const actual = await realpath(path)
  return windows ? actual.toLowerCase() === path.toLowerCase() : actual === path
}

class Skip extends Error {}
function check(ok, reason) {
  if (!ok) throw new Skip(reason)
}

async function readJson(path) {
  const stat = await lstat(path)
  check(await canonical(path) && stat.isFile() && stat.nlink === 1, 'UNSAFE_PATH')
  return JSON.parse(await readFile(path, 'utf8'))
}

async function readTasks(env) {
  const file = join(env.DSH_HOME, 'dsh-pangea-companion', 'tasks-v1.json')
  const store = await readJson(file)
  check(store.version === 1 && object(store.tasks), 'INVALID_TASK_STORE')
  return store.tasks
}

function absent(number) {
  try { process.kill(number, 0); return false }
  catch (error) { return error.code === 'ESRCH' }
}

function jobMissing(ctx, task) {
  try { ctx.jobs.get(task.job_id, task.owner_session_id) }
  catch (error) { return error instanceof Error && error.message === 'unknown job ' + task.job_id }
  return false
}

function validateTask(task, taskId, previousPid, env, ctx) {
  check(id(taskId) && task.task_id === taskId && id(task.run_id) && task.workflow_version === 'source-first-v1', 'INVALID_TASK')
  check(task.workspace === env.PANGEA_WORKSPACE_ROOT && task.data_root === env.PANGEA_DATA_ROOT, 'OTHER_WORKSPACE')
  check(task.status === 'running' && task.execution_status === 'running' && task.deleted_at == null
    && task.stop_operation == null && task.stop_confirmed_at == null && !task.launch_error_code, 'NOT_RUNNING')
  const last = Array.isArray(task.attempts) && task.attempts.at(-1)
  check(task.host_process_id === previousPid && id(task.job_id) && id(task.attempt_id)
    && id(task.owner_session_id) && id(task.runtime_instance_id) && Number.isSafeInteger(task.job_started_at)
    && last?.execution_status === 'running' && last.ended_at == null
    && identity.every(field => last[field] === task[field]), 'OWNER_MISMATCH')
  check(id(task.provider) && typeof task.agent_model === 'string' && task.agent_model.trim()
    && ctx.pangeaAcp?.getProvider?.(task.provider), 'PROVIDER_UNAVAILABLE')
  check(jobMissing(ctx, task), 'JOB_NOT_CONFIRMED_LOST')
}

// A task row alone cannot prove that its workers were running when this host died.
// Cross-check the Graph, the ACP coordinator and each interrupted execution.
async function workerPids(task) {
  const dir = join(task.data_root, 'runs', task.run_id)
  check(await canonical(dir), 'UNSAFE_PATH')
  const marker = await lstat(join(dir, 'report-complete.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  check(!marker, 'ALREADY_REPORTED')
  const graph = await readJson(join(dir, 'progress.json'))
  check(graph.run_id === task.run_id && graph.workflow_version === task.workflow_version
    && graph.model_id === task.agent_model && graph.lifecycle_status === 'running'
    && ['planning', 'analyzing', 'closing'].includes(graph.stage) && graph.needs_user === false
    && !graph.partial_delivery && !graph.blocking_reason && object(graph.actions), 'RUN_NOT_ACTIVE')
  const { runId, owner, workers } = await readJson(join(dir, 'acp-workers.json'))
  check(runId === task.run_id && owner?.pid === task.host_process_id && owner.active === true
    && id(owner.instance_id) && owner.attempt_id === task.attempt_id && Array.isArray(owner.pending_starts)
    && !owner.pending_starts.length && object(workers), 'ACP_OWNER_MISMATCH')
  const active = new Set()
  for (const [key, action] of Object.entries(graph.actions)) {
    check(!action.attention_required && !['paused', 'failed'].includes(action.status), 'ACTION_BLOCKED')
    if (action.status !== 'dispatched') continue
    const worker = workers[action.task_id]
    check(key === action.action_id && key.startsWith(task.run_id + ':') && !active.has(action.task_id)
      && typeof action.execution_id === 'string' && action.execution_id.startsWith(task.attempt_id + ':' + key + ':')
      && worker?.execution_id === action.execution_id && worker.last_prompt_action_id === key
      && worker.inflight === true && worker.quiescent === false, 'ACTION_UNBOUND')
    active.add(action.task_id)
  }
  check(active.size, 'NO_ACTIVE_ACTION')
  const processes = []
  const sessions = new Set()
  for (const [key, worker] of Object.entries(workers)) {
    check(id(key) && pid(worker.process_id) && worker.providerId === task.provider && worker.agentModel === task.agent_model
      && typeof worker.remoteSessionId === 'string' && worker.remoteSessionId.trim() && !sessions.has(worker.remoteSessionId)
      && typeof worker.scratchDirectory === 'string' && dirname(worker.scratchDirectory) === join(dir, 'worker-scratch')
      && !worker.blocked && !worker.requires_process_tree_confirmation
      && (active.has(key) || (worker.inflight === false && worker.quiescent === true)), 'WORKER_UNVERIFIED')
    sessions.add(worker.remoteSessionId)
    processes.push(worker.process_id)
  }
  return processes
}

// A detached ACP process may exit before the last tool in its process group.
// EPERM, live PIDs and live groups all block takeover. Never send a signal.
function drained(processes, owners) {
  if (!owners.every(owner=>absent(owner.pid))) return false
  if (windows) return owners.every(owner=>windowsJobDrained(owner.job)) && processes.every(absent)
  return processes.every(number => absent(number) && absent(-number))
}

// The task owner changes on every new Job. Only follow an unambiguous
// user discussion carried across both snapshots, in its original workspace.
export function discussionTarget(task, next, rows) {
  const discussions = value => Array.isArray(value?.conversations)
    ? value.conversations.filter(row=>row?.kind === 'assistant') : []
  const before = discussions(task), after = discussions(next)
  if (before.length !== 1 || after.length !== 1) return
  const sessionId = before[0].session_id
  if (!id(sessionId) || sessionId !== after[0].session_id || !id(task.task_id) ||
      task.task_id !== next.task_id || task.workspace !== next.workspace ||
      [task.owner_session_id,next.owner_session_id].includes(sessionId)) return
  const workspaces = rows.filter(row=>Array.isArray(row?.sessionIds) && row.sessionIds.includes(sessionId))
  if (workspaces.length !== 1 || workspaces[0].path !== task.workspace || !id(workspaces[0].workspaceId)) return
  return {sessionId,taskId:task.task_id,workspaceId:workspaces[0].workspaceId}
}

async function launch(ctx, origin, cookie, task, signal) {
  const url = new URL('/api/pangea-companion/workbench', origin)
  url.search = new URLSearchParams({ cwd: task.workspace, data_root: task.data_root })
  const timeout = AbortSignal.timeout(120000)
  const response = await fetch(url, {
    method: 'POST', redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { cookie, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'task-start', task_id: task.task_id, resume: true, provider_id: task.provider,
      resume_after_crash: Object.fromEntries(previousFields.map(field => [field, task[field]])),
    }),
  })
  if (response.status !== 200) {
    await response.body?.cancel()
    throw new Skip('RESUME_REJECTED')
  }
  const { task: next } = await response.json()
  check(next?.task_id === task.task_id && next.run_id === task.run_id && next.workspace === task.workspace
    && next.data_root === task.data_root && next.agent_model === task.agent_model && next.provider === task.provider
    && next.host_process_id === process.pid && id(next.job_id) && next.job_id !== task.job_id
    && id(next.attempt_id) && next.attempt_id !== task.attempt_id && id(next.owner_session_id)
    && ctx.jobs.get(next.job_id, next.owner_session_id)?.owner === next.owner_session_id, 'RESUME_UNCONFIRMED')
  const receipt = { task_id: task.task_id, run_id: task.run_id, job_id: next.job_id, previous_job_id: task.job_id }
  // Navigation is optional. A failed UI lookup must never repeat a successful POST.
  if (Array.isArray(task.conversations) && task.conversations.some(row=>row?.kind==='assistant')) {
    try {
      const chat = discussionTarget(task,next,await readWorkspace(origin,cookie))
      if (chat) receipt.chat = chat
    } catch { /* default to workbench */ }
  }
  return receipt
}

function uniqueTask(tasks, task) {
  check(!Object.values(tasks).some(other => other !== task && other?.data_root === task.data_root
    && (other.run_id === task.run_id || other.job_id === task.job_id)), 'AMBIGUOUS_BINDING')
}

async function recover({ ctx, entry, env, previousPid, previousJob, predecessors=[], signal }) {
  const result = { resumed: [], skipped: [] }
  const skip = (key, error) => result.skipped.push({
    task_id: id(key) ? key : null,
    reason: signal?.aborted ? 'CANCELLED' : error instanceof Skip ? error.message : 'RECOVERY_UNVERIFIED',
  })
  const owners = [{pid:previousPid, job:previousJob}, ...predecessors]
  let tasks, origin
  try {
    check(!signal?.aborted && owners.every(owner=>pid(owner.pid)
      && owner.pid !== process.pid && absent(owner.pid)) &&
      new Set(owners.map(owner=>owner.pid)).size===owners.length, 'PREVIOUS_HOST_UNVERIFIED')
    check(!windows || owners.every(owner=>jobId(owner.job)), 'PREVIOUS_JOB_UNVERIFIED')
    origin = new URL(entry).origin
    check(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin), 'UNSAFE_HANDOFF')
    // A normal workbench GET reconciles *all* tasks. Capture the original
    // store first, then only let task-start reconcile the selected attempt.
    tasks = await readTasks(env)
  } catch (error) {
    if (error.code !== 'ENOENT') skip(null, error)
    return result
  }
  const deadline = performance.now() + 15000
  let cookie
  for (const [key, task] of Object.entries(tasks)) {
    if (signal?.aborted) break
    try {
      const owner = owners.find(candidate=>candidate.pid===task?.host_process_id)
      check(owner, 'OWNER_MISMATCH')
      validateTask(task, key, owner.pid, env, ctx)
      uniqueTask(tasks, task)
      const processes = await workerPids(task)
      const run = join(task.data_root,'runs',task.run_id)
      while (!drained(processes, owners) || !runWriterIdle(run)) {
        const left = deadline - performance.now()
        check(left > 0, 'WORKERS_STILL_PRESENT')
        await delay(Math.min(200, left), undefined, { signal })
      }
      cookie ??= await browserCookie(entry)
      const latest = await readTasks(env)
      const current = latest[key]
      validateTask(current, key, owner.pid, env, ctx)
      uniqueTask(latest, current)
      check(previousFields.every(field => current[field] === task[field]), 'TASK_CHANGED')
      check(!signal?.aborted && drained(await workerPids(current), owners)
        && runWriterIdle(run), 'WORKERS_STILL_PRESENT')
      result.resumed.push(await launch(ctx, origin, cookie, task, signal))
    } catch (error) {
      skip(key, error)
    }
  }
  return result
}

// Startup can only take over one stale lease. Share its receipt across
// concurrent callers, including when the response to a POST is ambiguous.
export async function resumeCrashedTasks(options) {
  const { ctx } = options
  if (!inProgress.has(ctx)) inProgress.set(ctx, recover(options))
  return inProgress.get(ctx)
}
