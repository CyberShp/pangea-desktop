#!/usr/bin/env node
// Only initialize a fresh local team. This utility never starts a listener.
import { dirname, isAbsolute, join, resolve, basename } from 'node:path'
import { createSecureContext, checkServerIdentity } from 'node:tls'
import { lstat, mkdir, realpath, unlink } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { parseSetup } from './plan.mjs'
import { check, bytes, create, exists, publicPEM } from '../试用目录/Pilot/team-ops.mjs'
import { verify, checksum } from '../试用目录/Pilot/payload.mjs'
import { parseMembers } from '../试用目录/Pilot/batch.mjs'

process.umask(0o077)
const kit = join(import.meta.dirname, '..', '试用目录')
const execute = promisify(execFile)
const child = { windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024, shell: false }
let stage = '读取方案'
let reserved = false
const ensure = check
async function run(script, ...args) {
  let output
  try {
    output = await execute(process.execPath, [join(kit, script + '.mjs'), ...args], child)
  } catch (err) {
    const safe = String(err.stderr || '').trim().split('\n')[0]
    throw new Error(/^[\u4e00-\u9fa5]/.test(safe) && safe.length < 130 && !safe.includes('-----') ?
      safe : '请检查对应工具、输入材料、文件权限和剩余空间。')
  }
  try { return JSON.parse(output.stdout) } catch { throw Error('工具没有返回有效的结果，请保留目录进行排查。') }
}
async function chain(path, anchor, purpose, location) {
  let result
  try {
    result = await execute('openssl', ['verify', '-trusted', anchor, '-untrusted', path, '-purpose', purpose, path],
      { ...child, timeout: 15000 })
  } catch (err) {
    throw Error(err.code === 'ENOENT' ? '开组助手需要服务器已有的 openssl。或使用手册的分步开组流程。' :
      location + '的签发链或证书用途验证失败。请核对签发机构、中间证书与有效期。')
  }
  ensure(/: OK\s*$/.test(result.stdout) && !result.stderr.trim(), location + '的证书核对未通过。')
}
async function prepare() {
  const file = process.argv[2]
  ensure(process.argv.length === 3 && file && isAbsolute(file) && basename(file) === 'plan.json',
    '用法 node 开组助手/prepare.mjs 后接 plan.json 的绝对路径。')
  const root = dirname(resolve(file))
  const at = (...parts) => join(root, ...parts)
  const out = at('runtime')
  const tls = name => at('tls', name)
  ensure(await realpath(root) === root, '请使用管理员工作目录的真实绝对路径。')
  ensure(!await exists(out), '输出目录 runtime 已存在。不会覆盖、重新开组或接管旧库。已有库请按运维手册处理。')
  const snapshots = new Map()
  const snapshot = async (path, limit) => {
    const data = await bytes(path, limit)
    snapshots.set(path, checksum(data))
    return data
  }
  const stable = async () => {
    for (const [path, hash] of snapshots) {
      check(checksum(await bytes(path)) === hash, '准备期间输入已变化。本次结果请勿分发。')
    }
  }
  const raw = await snapshot(file, 8192)
  let plan
  try { plan = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')) } catch { throw Error('下载的 plan.json 不是有效的开组方案。') }
  const { editor, reader, localOnly } = parseSetup(plan)
  stage = '核对配套组件'
  await verify()
  const app = await run('Pilot/team', 'verify')
  ensure(app.ok, '核验组件未就绪。')
  stage = '核对名册和资料目录'
  for (const folder of ['tls', 'public']) {
    check((await lstat(at(folder))).isDirectory(), '请使用普通目录 ' + folder + '。')
  }
  const rows = parseMembers(await snapshot(at('staff.csv')))
  check(rows.length === plan.seats, '名册 ' + rows.length + ' 人，方案 ' + plan.seats + ' 人。请核对后重新准备。')
  const roles = { maintainer: 0, contributor: 0, reader: 0 }
  for (const row of rows) roles[row.role]++
  const warnings = []
  if (localOnly) warnings.push('存在回环地址，仅限服务主机本机演练。')
  if (roles.maintainer < 2) warnings.push('维护者不足两人，请补足审核和替补安排后再开放。')
  stage = '核对服务证书和密钥'
  for (const name of ['client-ca.pem', 'server-ca.pem', 'service.pem']) await snapshot(tls(name))
  const ca = await publicPEM(tls('client-ca.pem'), true)
  const trust = await publicPEM(tls('server-ca.pem'), true)
  const cert = await publicPEM(tls('service.pem'))
  const key = await snapshot(tls('service.key'))
  try { createSecureContext({ ca: ca.raw, cert: cert.raw, key }) }
  catch { throw Error('请确认服务端 PEM 私钥与证书匹配，并可用于非交互启动。') }
  finally { key.fill(0) }
  if (process.platform !== 'win32' && ((await lstat(tls('service.key'))).mode & 0o077)) {
    warnings.push('服务密钥设置了组或其他用户权限。请核对文件访问权限后再启动。')
  }
  check(!checkServerIdentity(plan.host, cert.leaf.toLegacyObject()), '访问域名或地址与服务端证书不匹配。')
  await chain(tls('service.pem'), tls('server-ca.pem'), 'sslserver', '服务端')
  if (Math.min(ca.remainingDays, trust.remainingDays, cert.remainingDays) < 30) warnings.push('服务证书或签发链在 30 天内到期。')
  stage = '核对成员公开证书'
  const seen = new Set([cert.sha256])
  for (const row of rows) {
    const path = at('public', row.name)
    stage = '核对名册第 ' + row.n + ' 行'
    await snapshot(path)
    const pem = await publicPEM(path)
    check(!seen.has(pem.sha256), '同一张证书不能用于多个成员或兼作服务端证书。')
    seen.add(pem.sha256)
    await chain(path, tls('client-ca.pem'), 'sslclient', '本行成员')
  }
  stage = '创建新团队'
  await stable()
  await mkdir(out, { mode: 0o700 })
  reserved = true
  const source = join(out, 'library')
  const batch = join(out, 'group-01')
  await mkdir(source, { mode: 0o700 })
  const team = await run('Pilot/team', 'init', source, plan.display)
  ensure(team.id && team.name === plan.display, '新团队初始化记录不完整。')
  const service = { schema: 1, teamId: team.id, source: 'library', state: 'state', members: 'group-01/members.json',
    ca: '../tls/client-ca.pem', serverCa: '../tls/server-ca.pem', cert: '../tls/service.pem', key: '../tls/service.key',
    listen: plan.listen, port: plan.collaboration, separateReview: true, allowIsolatedRehearsal: false }
  const temp = join(out, '.checking-' + randomUUID() + '.json')
  const saved = Buffer.from(JSON.stringify(service, null, 2) + '\n')
  await create(temp, saved)
  let report
  try {
    stage = '生成分发目录'
    const issued = await run('Pilot/admin', 'batch', temp, editor, at('staff.csv'), at('public'), batch)
    ensure(issued.teamId === team.id && issued.origin === editor && issued.issued === plan.seats, '批次和方案不一致。')
    const diff = await run('Pilot/admin', 'plan', temp, batch)
    ensure(diff.changes.length === 0, '待分发的名册与新团队不一致。')
    stage = '联合预检'
    const status = await run('Continuity/team-service', 'check', temp, reader)
    ensure(status.status === 'checked' && status.teamId === team.id && status.origin === reader &&
      status.servicePort === plan.collaboration && status.separateReview && !status.isolatedRehearsal &&
      Object.keys(roles).every(k => roles[k] === status.roles[k]), '预检结果与方案不一致。')
    if (issued.expiring) warnings.push(issued.expiring + ' 位成员的证书在 30 天内到期。')
    for (const msg of status.warnings) warnings.push(msg)
    await stable()
    ensure(saved.equals(await bytes(temp)), '预检期间配置已发生变化。')
    report = { schema: 'pangea.prepared/1', status: 'prepared', online: false, issued: plan.seats,
      planDigest: checksum(raw), locationDigest: checksum(Buffer.from(root.normalize('NFC'))),
      roles, localOnly, separateReview: true, rehearsal: false, expiring: issued.expiring, warnings }
  } finally { await unlink(temp) }
  stage = '保存结果'
  await create(join(out, 'service.json'), saved)
  await create(join(out, 'prepared.json'), report)
  console.log(JSON.stringify(report, null, 2))
}
try { await prepare() } catch (error) {
  const why = ['ENOENT','EACCES','EPERM','EEXIST','ENOSPC'].includes(error.code)
    ? (error.code + '，请核对文件是否齐全、目标是否空闲、权限和空间是否足够。') :
    /^[\u4e00-\u9fa5]/.test(error.message) && !error.message.includes('-----') ? error.message.slice(0, 180) : '材料不完整或工具返回异常。'
  console.error(stage + '未完成。' + why)
  if (reserved) console.error('请保留未完成的 runtime 目录排查，不能使用或分发。')
  process.exitCode = 1
}
