import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// rc.5's web entry eagerly constructs a Cordis YAML !!js evaluator, even
// though the product's browser configuration is declarative. The Node host
// retains its own loader. No renderer configuration may execute source text.
const entry = 'index-DhwETCdw.js'
const digest = 'fa5e7c3de1ce21db37cc95ab88214e12127ddd3f1a25dec898c1fa81a58df504'
const evaluator = 'new Function("ctx","expr",`\n  with (ctx) {\n    return eval(expr)\n  }\n`)'
const rejectExpression = '(()=>{throw new Error("CSP_UNSUPPORTED_BROWSER_EXPRESSION")})'

export function adaptEntry(bytes) {
  const js = bytes.toString('utf8')
  if (createHash('sha256').update(bytes).digest('hex') !== digest ||
      !js.includes(evaluator) || js.indexOf(evaluator) !== js.lastIndexOf(evaluator)) {
    throw new Error('CSP_UNRECOGNIZED_ENTRY')
  }
  return js.replace(evaluator, rejectExpression)
}

export async function installCspEntry(ctx) {
  // Resolve the same package as dsh-web-app, even in a nested installation.
  const require = createRequire(import.meta.resolve('@deepseek-ai/dsh-web-app'))
  const dist = join(dirname(require.resolve('@deepseek-ai/dsh-web-frontend/package.json')), 'dist')
  const index = await readFile(join(dist, 'index.html'), 'utf8')
  if (!index.includes('src="./assets/' + entry + '"')) throw new Error('CSP_UNRECOGNIZED_INDEX')
  const source = adaptEntry(await readFile(join(dist, 'assets', entry)))
  // The named resource takes precedence over DSH's public static fallback.
  // Keep the original module URL so relative imports use the native base.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/assets/' + entry, auth: 'required',
    resource: async request => new Response(request.method === 'HEAD' ? null : source, {
      headers: {
        'content-type': 'text/javascript; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    }),
  }), 'pangea: CSP-compatible DSH web entry')
}
