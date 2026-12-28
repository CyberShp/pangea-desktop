import { open, realpath, lstat } from 'node:fs/promises'
import { join, relative, isAbsolute, basename, sep } from 'node:path'

// Recovery never starts a DSH session or executes the report HTML, scripts,
// template code, or Markdown links. Read only an existing run's text artifact.
export async function readHistoricalReport(home: string, file: string) {
  const root = join(home,'work','pangea-data','runs')
  const local = relative(root,file)
  if (!isAbsolute(file) || isAbsolute(local) || local.split(sep).length !== 2 || local.startsWith('..'+sep) ||
      !['report.md','report.html','progress.json'].includes(basename(file)) ||
      relative(await realpath(file),file) || !(await lstat(file)).isFile()) throw Error('INVALID_REPORT')
  const reader = await open(file,'r')
  try {
    const info = await reader.stat()
    if (!info.isFile()) throw Error('INVALID_REPORT')
    const data = Buffer.alloc(Math.min(info.size,1024*1024))
    const {bytesRead} = await reader.read(data,0,data.length,0)
    const escaped = data.toString('utf8',0,bytesRead).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    return '<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
      '<title>PANGEA · 只读报告</title><style>body{margin:40px auto;padding:0 5%;max-width:1080px;font:16px/1.7 system-ui;color:#192d44}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}</style>' +
      '<h2>历史报告 · 只读</h2>' + (bytesRead < info.size ? '<p>文件较大，仅预览前 1 MiB。</p>' : '') +
      '<pre>' + escaped + '</pre>'
  } finally { await reader.close() }
}
