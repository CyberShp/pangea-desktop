import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { installAgentTemplate } from './agent-template.mjs'
import { enterIsolation, installDir, claimProfile } from './isolation.mjs'
import { containWindowsHost } from './windows-host.mjs'
import { probe } from './probe.mjs'
import { installCspEntry } from './csp-entry.mjs'

export async function boot({instance='local', acp=false, onProfileClaimed, agentProfile}={}) {
  const manifest = path => JSON.parse(readFileSync(join(installDir,path,'package.json'),'utf8'))
  const dsh = manifest('node_modules/@deepseek-ai/dsh').version
  if (dsh !== manifest('.').dependencies['@deepseek-ai/dsh']) throw Error('DSH_VERSION_MISMATCH')
  const env = enterIsolation(instance, acp)
  const hostJob = process.platform === 'win32' && acp ? containWindowsHost() : undefined
  const release = claimProfile(env.HOME, hostJob, {recover:acp})
  try {
    // Only the owner of this profile may start Electron against its user data.
    onProfileClaimed?.()
    const host = await start(env, acp, instance === 'workbench' ? agentProfile : undefined)
    host.evidence.dsh = dsh
    if (acp && release.previousPid) {
      // The profile is still exclusively held. A failure to resume a task
      // should leave the workbench available for inspection and manual resume.
      try {
        const {resumeCrashedTasks} = await import('./auto-resume.mjs')
        host.evidence.recovery = await resumeCrashedTasks({
          ctx:host.ctx, entry:host.entry, env, previousPid:release.previousPid, previousJob:release.previousJob,
          predecessors:release.predecessors, signal:AbortSignal.timeout(150000),
        })
      } catch {
        host.evidence.recovery = {resumed:[], skipped:[{reason:'RECOVERY_UNAVAILABLE'}]}
      }
    }
    try { release.finishRecovery() }
    catch (error) {
      // A running host must never outlive a failed bootstrap's guard.
      await host.stop().catch(()=>{})
      throw error
    }
    const stop = () => host.stop().finally(release)
    return Object.defineProperties({ evidence: host.evidence, stop }, {
      ctx: { value:host.ctx }, entry: { value:host.entry },
    })
  } catch (error) {
    release.rollback = true
    release()
    throw error
  }
}

async function start(env, acp, agentProfile) {
  if (acp) {
    const {prepareAcpSettings} = await import('./acp-settings.mjs')
    await prepareAcpSettings(env, agentProfile)
    const {hasPythonCache} = installAgentTemplate(join(installDir,'..','runtime','agent'),env.HOME)
    // Keep development Python off cwd, user site and work/__pycache__.
    // Embedded Windows Python already imports from the read-only bundle.
    if (process.platform !== 'win32') {
      const python = {PYTHONSAFEPATH:'1',PYTHONNOUSERSITE:'1'}
      if (hasPythonCache) python.PYTHONPYCACHEPREFIX = join(env.TMPDIR,'python-cache-'+randomUUID())
      Object.assign(env,python)
      Object.assign(process.env,python)
    }
    mkdirSync(join(env.DSH_HOME, 'skills'), {recursive:true})
    mkdirSync(join(env.PANGEA_DATA_ROOT, 'runs'), {recursive:true})
  }
  const { initProfile, loadProfileDirectory } = await import('@deepseek-ai/dsh-app-boot')
  const { PROFILE_TEMPLATES } = await import('@deepseek-ai/dsh-official-bundles')
  const { runProfile } = await import('@deepseek-ai/dsh/profile-boot')
  const { createLaunchEnvironmentSnapshot } = await import('@deepseek-ai/dsh-launch-environment')
  const installAnchor = join(installDir, 'package.json')
  const dir = join(env.DSH_HOME, 'profiles', 'web')
  const firstRun = !existsSync(join(dir, 'package.json'))
  const wanted = [...PROFILE_TEMPLATES.web.bundles]
  if (acp) wanted.push('@deepseek-ai/dsh-client-ui-connectors', 'dsh-pangea-product')
  if (firstRun) initProfile(dir, wanted)
  const profile = loadProfileDirectory('dsh', dir, installAnchor)
  if (profile.skippedBundles.length) throw new Error('SKIPPED_BUNDLE')
  const bundles = profile.layers.map(layer=>layer.packageName)
  if (wanted.some(pkg=>!bundles.includes(pkg))) throw new Error('MISSING_BUNDLE')
  const patchFiles = [join(installDir,'web.patch.yml')]
  const {ctx, shutdown} = await runProfile({
    profile:'web', resolvedProfile:{profile,installAnchor},
    environment:createLaunchEnvironmentSnapshot([{source:'process', values:env}]),
    patchFiles, args:['--no-open', '--host','127.0.0.1','--port','0'],
  })
  const stop = () => shutdown.shutdown(0)
  try {
    const required = ['webServer','webApp','connection','credentials','workspaceController','workspaceRegistry','sessionController','agentDefaultModel','mcpManager','skills','directoryPicker']
    if (acp) required.push('pangeaAcp', 'pangeaAcpPolicy', 'pangeaUpdateAdmission', 'connectors')
    for (const name of required) if (!ctx.get(name)) throw new Error('MISSING_SERVICE_' + name)
    if (acp && !['listProviders', 'discoverModels', 'start', 'dispose'].every(name=>typeof ctx.pangeaAcp[name] === 'function')) {
      throw new Error('ACP_SERVICE_INCOMPLETE')
    }
    if (acp) {
      const services = ['pangea_status', 'pangea_assets_list', 'pangea_action_dispatch']
      if (services.some(name => !ctx.tools.get(name))) throw new Error('PRODUCT_TOOLS_INCOMPLETE')
      const gate=ctx.pangeaUpdateAdmission
      if (gate.requiredParticipants.some(id=>!gate.participants.has(id))) throw new Error('PRODUCT_NOT_READY')
      const {workspace} = await ctx.workspaceController.create({path:env.PANGEA_WORKSPACE_ROOT})
      if (!workspace.sessionIds.length) await ctx.sessionController.create({workspaceId:workspace.workspaceId})
    }
    let selection
    try { selection = ctx.agentDefaultModel.currentSelection() }
    catch { throw new Error('UNEXPECTED_DEFAULT_MODEL') }
    if (!selection || typeof selection !== 'object' || selection.provider || selection.model) {
      throw new Error('UNEXPECTED_DEFAULT_MODEL')
    }
    const origin = ctx.webServer.getOrigin()
    const entries = []
    ctx.emit(ctx.webServer,'webserver/entry-url',origin,entries)
    const entry = entries.find(value=>value.open)?.url
    if (!entry || new URL(entry).origin !== origin) throw new Error('INVALID_ENTRY')
    await installCspEntry(ctx)
    const auth = await probe(entry)
    // Skills and MCP inventories are optional and read on demand by their
    // own pages or a run. Never wait for a provider to open historical work.
    const evidence = {
      firstRun, bundles, required, ...auth, modelConfigured:false,
      skillCount:null, mcpCount:null,
      ...(acp ? {acpProviders:ctx.pangeaAcp.listProviders()} : {}),
    }
    return { ctx, stop, evidence, entry }
  } catch (error) {
    await stop()
    throw error
  }
}
