import { mkdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { portableInstallRoot } from './portable-layout'

export interface LaunchRootRuntime {
  defaultApp?: boolean
  resourcesPath?: string
}

function currentRuntime(): LaunchRootRuntime {
  const runtime = process as NodeJS.Process & LaunchRootRuntime
  return {
    defaultApp: runtime.defaultApp,
    resourcesPath: runtime.resourcesPath
  }
}

export function launchRootBasePath(
  userDataPath: string,
  runtime: LaunchRootRuntime = currentRuntime()
): string {
  if (runtime.defaultApp === true || !runtime.resourcesPath) return userDataPath
  return portableInstallRoot(dirname(runtime.resourcesPath))
}

export function launchRootPath(
  userDataPath: string,
  runtime: LaunchRootRuntime = currentRuntime()
): string {
  return join(launchRootBasePath(userDataPath, runtime), 'launch-root')
}

export async function ensureLaunchRoot(
  userDataPath: string,
  runtime: LaunchRootRuntime = currentRuntime()
): Promise<string> {
  const launchRoot = launchRootPath(userDataPath, runtime)
  if (runtime.resourcesPath && !runtime.defaultApp && dirname(runtime.resourcesPath) !== dirname(launchRoot)) {
    // Never mask a missing workspace/junction after migration by creating an empty one.
    if (!(await stat(launchRoot)).isDirectory()) throw new Error(`原工作区无效：${launchRoot}`)
  } else {
    await mkdir(launchRoot, { recursive: true })
  }
  return launchRoot
}
