// Only the Companion can select a frozen artifact and a prepared local target.
// Fetch is separate from the four short build calls and never exposed as a tool.
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { buildCandidates } from './build-candidates.js'
import { executeAgentSkill } from './build-agent.js'
import { executeSkill, fetchErrors, matchesBuildIdentity } from './build-skill.js'

const ids = ['build_id','request_id','job_id','package_id','artifact_ref']
const identity = [...ids, 'package_sha256']
const messages = {
  ...fetchErrors,
  FETCH_BINDING: '取包绑定已变化，请检查「设置 → 流程绑定 → 构建包获取」。',
  FETCH_TARGET: '临时文件或长度已变化，请检查取包目录后重试。',
  FETCH_RECEIPT: '制品身份或下载进度不匹配，未发布文件。',
  FETCH_TIMEOUT: '取包超时，可从已下载的位置继续。',
  FETCH_ABORTED: '取包已停止，可保留进度继续。',
  FETCH_FAILED: '取包失败，请检查制品服务和保存位置后重试。',
}
const failure = code => Object.assign(new Error(messages[code]), { code })
const exact = (row, keys) => row && typeof row === 'object' && !Array.isArray(row) &&
  Object.keys(row).length === keys.length && keys.every(k => Object.hasOwn(row,k))

async function part(target) {
  if (typeof target !== 'string' || !isAbsolute(target) || !target.endsWith('.part') ||
      /^[\\/]{2}/.test(target) || (process.platform === 'win32' && !/^[a-z]:\\[^:]+$/i.test(target))) throw failure('FETCH_TARGET')
  const info = await lstat(target)
  const path = await realpath(target)
  const same = process.platform === 'win32' ? path.toLowerCase() === target.toLowerCase() : path === target
  if (!same || !info.isFile() || info.nlink !== 1) throw failure('FETCH_TARGET')
  return info
}

// Use the same check before launch, on every binding change, and on return.
// A dedicated transfer grant never authorizes a build or inherits its rules.
export function fetchGrant(request) {
  const { provider_id, build_provider_id, main_package } = request || {}
  const matches = b => b.execution === request?.execution && b.agent_provider === request?.agent_provider
  if (build_provider_id === undefined) {
    return rows => rows.find(b => b.kind === 'skill' && matches(b) && b.provider_id === provider_id &&
      !b.fetch_disabled && !b.fetch_only && b.tools.start === 'start' &&
      b.tools.status === 'status' && b.tools.artifacts === 'artifacts' &&
      isDeepStrictEqual(b.main_package, main_package))
  }
  let original
  return rows => {
    if (!build_provider_id || main_package !== undefined) return
    const build = rows.find(b => !b.fetch_only && b.fetch_disabled && b.provider_id === build_provider_id)
    if (!build) return
    original ??= build
    if (original.execution !== build.execution || original.agent_provider !== build.agent_provider ||
        !isDeepStrictEqual(original.tools, build.tools) || !isDeepStrictEqual(original.main_package, build.main_package)) return
    return rows.find(b => b.kind === 'skill' && matches(b) && b.fetch_only && b.fetch && !b.fetch_disabled &&
      b.build_provider_id === build_provider_id && b.provider_id === provider_id)
  }
}

export async function fetchArtifact(ctx, guard, request, revoked, grant = fetchGrant(request)) {
  const { provider_id, input, signal: caller, target, timeout_ms = 30 * 60000 } = request || {}
  if (!Number.isInteger(timeout_ms) || timeout_ms < 60000 || timeout_ms > 1440 * 60000) throw failure('FETCH_RECEIPT')
  if (!exact(input,[...identity,'offset']) ||
      !ids.every(k => typeof input[k] === 'string' && /^[A-Za-z0-9_.+-]{1,120}$/.test(input[k]) &&
        !/^(sk-|token|password|secret|bearer)/i.test(input[k])) ||
      typeof input.package_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.package_sha256) ||
      !Number.isSafeInteger(input.offset) || input.offset < 0) throw failure('FETCH_RECEIPT')
  const frozen = { ...input }
  const deadline = AbortSignal.timeout(timeout_ms)
  const signal = AbortSignal.any([deadline, revoked, ...(caller ? [caller] : [])])
  const authorize = async () => {
    signal.throwIfAborted()
    const rows = await guard.refresh()
    const row = grant(rows)
    if (!row) throw failure('FETCH_BINDING')
    return row
  }
  let stage = 'FETCH_BINDING'
  try {
    const binding = await authorize()
    const name = binding.provider
    const bundle = (await buildCandidates(ctx, signal, name)).find(({descriptor}) =>
      matchesBuildIdentity(descriptor, binding) && descriptor.name === name && descriptor.fetch === true &&
      (!descriptor.fetch_only || binding.fetch_only))
    if (!bundle || bundle.descriptor.execution !== binding.execution) throw failure('FETCH_BINDING')
    let before
    const prepare = async () => {
      await authorize()
      stage = 'FETCH_TARGET'
      const info = await part(target)
      if (info.size !== frozen.offset || (before && (before.dev !== info.dev || before.ino !== info.ino)))
        throw failure('FETCH_TARGET')
      before = info
      stage = 'FETCH_FAILED'
    }
    // Wait for the process to close on abort before allowing a retry on the
    // same file. A Promise.race here would leave the previous writer alive.
    const reply = binding.execution === 'agent'
      ? await executeAgentSkill(ctx, bundle, binding, 'fetch', frozen, signal,
          beforePrompt => !before || beforePrompt ? prepare() : authorize(), target)
      : await executeSkill(bundle, 'fetch', JSON.stringify(frozen), signal, prepare,
          { target, main_package: binding.fetch_only ? undefined : binding.main_package })
    stage = 'FETCH_BINDING'
    await authorize()
    stage = 'FETCH_TARGET'
    const after = await part(target)
    if (before.dev !== after.dev || before.ino !== after.ino) throw failure('FETCH_TARGET')
    stage = 'FETCH_RECEIPT'
    // Missing echoes and extra platform fields are harmless. Do not propagate
    // those extras, especially URLs or diagnostics, out of the host.
    if (!reply || typeof reply !== 'object' || Array.isArray(reply) ||
        identity.some(k => reply[k] !== undefined && frozen[k] !== reply[k])) throw failure('FETCH_RECEIPT')
    const size = after.size
    const total = reply.total_bytes
    const complete = reply.complete ?? (total != null && size === total)
    if (reply.bytes_written != null && reply.bytes_written !== size ||
        total != null && (!Number.isSafeInteger(total) || total <= 0 || size > total || complete !== (size === total)) ||
        typeof complete !== 'boolean' || size < frozen.offset || (complete ? !size : size === frozen.offset)) {
      throw failure('FETCH_RECEIPT')
    }
    signal.throwIfAborted()
    const { offset, ...receipt } = frozen
    return { ...receipt, bytes_written:size, ...(total != null && { total_bytes:total }),
      ...(reply.complete != null || total != null ? { complete } : {}) }
  } catch (error) {
    if (revoked.aborted) throw failure('FETCH_BINDING')
    if (deadline.aborted || caller?.reason?.name === 'TimeoutError' || error?.name === 'TimeoutError') throw failure('FETCH_TIMEOUT')
    if (caller?.aborted) throw failure('FETCH_ABORTED')
    // Only explicitly recognized adapter diagnostics may cross this boundary.
    if (error?.code === 'BUILD_AGENT_UNAVAILABLE' || error?.code === 'INVALID_STATE_DIR' || error?.code === 'BUILD_BINDING_MISMATCH' ||
        (stage === 'FETCH_FAILED' && Object.hasOwn(fetchErrors, error?.code))) throw failure(error.code)
    throw failure(stage)
  }
}
