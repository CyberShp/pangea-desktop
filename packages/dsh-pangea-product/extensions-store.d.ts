export type ExtensionScope = 'analysis' | 'assistant'
export interface ExtensionOptions {
  workspace?: string
  localSkills?: string
  assistantContent?: boolean
  confirmServer?: (server: ExtensionConfirmation) => Promise<void>
}
export interface SshBinding {
  environmentId: string
  environmentUpdatedAt: string
  analysis: boolean
  assistant: boolean
}
export type ExtensionConfirmation = ExtensionServer | (SshBinding & { name: 'liveverify'; transport: 'ssh' })
export interface ExtensionServer {
  name: string
  transport: 'stdio' | 'streamable-http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  analysis: boolean
  assistant: boolean
}
export interface ExtensionSkill {
  name: string
  description: string
  path: string
  source: 'managed' | 'builtin' | 'local'
  analysis: boolean
  assistant: boolean
  error?: string
  content?: string
  userInvocable?: boolean
}
export interface ExtensionSnapshot {
  revision: string
  ssh: SshBinding
  servers: ExtensionServer[]
  skills: ExtensionSkill[]
}
export type ExtensionAction = { revision: string } & (
  | { type: 'setSshEnvironment'; environmentId: string; environmentUpdatedAt: string }
  | { type: 'setScope'; kind: 'ssh'; name: 'liveverify'; scope: ExtensionScope; enabled: boolean }
  | { type: 'saveServer'; server: ExtensionServer; previousName?: string }
  | { type: 'removeServer' | 'removeSkill'; name: string }
  | { type: 'setScope'; kind: 'server' | 'skill'; name: string; scope: ExtensionScope; enabled: boolean }
  | { type: 'importSkill'; directory: string }
)
export function readExtensions(root: string, options?: ExtensionOptions): Promise<ExtensionSnapshot>
export function changeExtensions(root: string, action: ExtensionAction, options?: ExtensionOptions): Promise<ExtensionSnapshot>
export function readExtensionSkill(root: string, path: string, options?: ExtensionOptions): Promise<string>
export function resolveExtensionServer(server: ExtensionServer, env?: NodeJS.ProcessEnv): ExtensionServer
export function sshEnabled(root: string, binding: SshBinding, scope: ExtensionScope): Promise<boolean>
