// Used both by the offline form and by the server-side preparation tool.
export function parseSetup(plan) {
  function expect(value, message) {
    if (!value) throw new Error(message)
  }
  expect(plan?.schema === 'pangea.setup/1' &&
    Object.keys(plan).sort().join(',') === 'collaboration,display,host,listen,reading,ref,schema,seats',
  '请选择开组助手下载的 plan.json。不要添加名册、口令或密钥。')
  expect(typeof plan.ref === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(plan.ref),
    '请重新下载带有本批编号的方案。')
  const { display, host, listen, collaboration, reading, seats } = plan
  expect(typeof display === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} _·.（）()-]{0,59}$/u.test(display) &&
    display === display.trim(), '请填写 1 至 60 字的团队名称，以文字或数字开头。')
  expect(Number.isInteger(seats) && seats >= 1 && seats <= 10000, '请填写本批名册的总人数，范围为 1 至 10000。')
  const ipv4 = s => typeof s === 'string' && s.split('.').length === 4 &&
    s.split('.').every(o => /^(0|[1-9]\d{0,2})$/.test(o) && Number(o) < 256) &&
    Number(s.split('.')[0]) > 0 && Number(s.split('.')[0]) < 224
  const domain = s => typeof s === 'string' && s.length <= 253 &&
    s.split('.').every(t => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(t)) && /[a-z]/i.test(s.split('.').at(-1))
  expect(ipv4(listen), '请填写服务器的具体 IPv4 地址。不要使用 0.0.0.0 或组播地址。')
  expect(ipv4(host) || domain(host), '只需填域名或 IPv4 地址，不含 https、端口或路径。')
  let normal
  try { normal = new URL('https://' + host).hostname } catch {}
  expect(normal === host.toLowerCase(), '域名或地址格式有误，请使用证书覆盖的完整主机名。')
  expect([reading, collaboration].every(p => Number.isInteger(p) && p >= 1 && p <= 65535),
    '端口应为 1 至 65535 之间的整数。')
  expect(reading !== collaboration, '阅读和协作需要两个不同的端口。')
  const address = n => new URL('https://' + normal + ':' + n).origin
  return { editor: address(collaboration), reader: address(reading),
    localOnly: listen.startsWith('127.') || normal.startsWith('127.') || normal === 'localhost' }
}
