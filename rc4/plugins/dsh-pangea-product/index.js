import { apply as applyNativeExtensions } from './native-extensions.js'
import { analysisMcpServers, prepareAnalysisExtensions } from './analysis-extensions.js'
import { installBuildProviders } from './build-providers.js'
import { discussionSsh } from './ssh-extension.js'
export { Config } from './native-extensions.js'

export const name = 'dsh-pangea-product'
export const inject = ['webServer', 'settings', 'mcpManager', 'tools', 'skills', 'credentials', 'connectors', 'configEditor', 'agents']

export function apply(ctx) {
  const buildGuard = installBuildProviders(ctx)
  ctx.provide('pangeaAcpPolicy', {
    analysisMcpServers,
    prepareAnalysisExtensions: (selection, options) => prepareAnalysisExtensions(selection, ctx, options, buildGuard),
  })
  applyNativeExtensions(ctx, buildGuard)
  discussionSsh(ctx, buildGuard)
}
