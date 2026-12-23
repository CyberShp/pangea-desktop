import type { ExtensionAction, ExtensionSnapshot } from '../../packages/dsh-pangea-product/extensions-store.js'
import type { UpdateInstallResult, UpdateStatus } from '../shared/contracts'

interface DesktopBridgeIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  on(channel: string, listener: (...args: unknown[]) => void): unknown
  removeListener(channel: string, listener: (...args: unknown[]) => void): unknown
}

export interface DshDesktopBridge {
  listExtensions(): Promise<ExtensionSnapshot>
  changeExtensions(action: ExtensionAction | { type: 'importSkill'; revision: string }): Promise<ExtensionSnapshot>
  readExtensionSkill(path: string): Promise<string>
  testExtensionServer(name: string): Promise<{ tools: string[] }>
  productWorkspace(): Promise<string>
  productWorkspaceReady(): Promise<{ ok: boolean }>
  restartHarness(): Promise<{ ok: boolean }>
  getUpdateStatus(): Promise<UpdateStatus>
  checkForUpdates(): Promise<UpdateStatus>
  showUpdateNotes(): Promise<void>
  downloadUpdate(): Promise<UpdateStatus>
  importUpdatePackage(): Promise<UpdateStatus>
  installUpdate(): Promise<UpdateInstallResult>
  subscribeUpdateStatus(listener: (status: UpdateStatus) => void): number
  unsubscribeUpdateStatus(subscriptionId: number): void
}

export function createDesktopBridge(ipc: DesktopBridgeIpc, showUpdateNotes: () => Promise<void> = async () => {}): Readonly<DshDesktopBridge> {
  let subscriptionSequence = 0
  const subscriptions = new Map<number, (...args: unknown[]) => void>()

  return Object.freeze({
    listExtensions: () => ipc.invoke('pangea:extensions:list') as Promise<ExtensionSnapshot>,
    changeExtensions: (action: Parameters<DshDesktopBridge['changeExtensions']>[0]) =>
      ipc.invoke('pangea:extensions:change', action) as Promise<ExtensionSnapshot>,
    readExtensionSkill: (path: string) => ipc.invoke('pangea:extensions:read', path) as Promise<string>,
    testExtensionServer: (name: string) =>
      ipc.invoke('pangea:extensions:test', name) as Promise<{ tools: string[] }>,
    productWorkspace: (): Promise<string> =>
      ipc.invoke('pangea:product-workspace') as Promise<string>,
    productWorkspaceReady: (): Promise<{ ok: boolean }> =>
      ipc.invoke('pangea:product-workspace-ready') as Promise<{ ok: boolean }>,
    restartHarness: (): Promise<{ ok: boolean }> =>
      ipc.invoke('harness:restart') as Promise<{ ok: boolean }>,
    getUpdateStatus: (): Promise<UpdateStatus> =>
      ipc.invoke('updates:status') as Promise<UpdateStatus>,
    checkForUpdates: (): Promise<UpdateStatus> => ipc.invoke('updates:check') as Promise<UpdateStatus>,
    showUpdateNotes,
    downloadUpdate: (): Promise<UpdateStatus> => ipc.invoke('updates:download') as Promise<UpdateStatus>,
    importUpdatePackage: (): Promise<UpdateStatus> =>
      ipc.invoke('updates:import') as Promise<UpdateStatus>,
    installUpdate: (): Promise<UpdateInstallResult> => ipc.invoke('updates:install') as Promise<UpdateInstallResult>,
    subscribeUpdateStatus: (listener: (status: UpdateStatus) => void): number => {
      if (typeof listener !== 'function') throw new TypeError('Update status listener must be a function.')
      const subscriptionId = ++subscriptionSequence
      const handleStatus = (_event: unknown, status: unknown): void => listener(status as UpdateStatus)
      subscriptions.set(subscriptionId, handleStatus)
      ipc.on('updates:status-changed', handleStatus)
      return subscriptionId
    },
    unsubscribeUpdateStatus: (subscriptionId: number): void => {
      const handleStatus = subscriptions.get(subscriptionId)
      if (!handleStatus) return
      subscriptions.delete(subscriptionId)
      ipc.removeListener('updates:status-changed', handleStatus)
    }
  })
}
