// Only an explicit action in the product window can request a browser hand-off.
// Do not allow embedded credentials, OS handlers or an untrusted frame to open it.
export async function openBuildLink(value: unknown, open: (url: string) => Promise<void>) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/\\]/i.test(value) ||
      /[\u0000-\u001f\u007f\\]/.test(value)) return 'invalid'
  const url = URL.parse(value)
  if (!url?.hostname || url.username || url.password) return 'invalid'
  try {
    await open(url.href)
    return 'opened'
  } catch {
    return 'failed'
  }
}
