import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  changeExtensions, readExtensions, readExtensionSkill, resolveExtensionServer,
  type ExtensionAction, type ExtensionConfirmation, type ExtensionServer
} from '../../../packages/dsh-pangea-product/extensions-store.js'

export function extensionRoot(userData: string): string {
  return join(userData, 'pangea-extensions')
}

// Restrict this process-launching bridge to the current Harness document.
// A different localhost port or a recovery/splash document is not the app.
export function assertExtensionOrigin(frameUrl: string, harnessUrl?: string): void {
  if (harnessUrl && new URL(frameUrl).origin === new URL(harnessUrl).origin) return
  throw new Error('只有当前 PANGEA 工作台可以管理扩展。')
}

export async function probeExtensionServer(
  server: ExtensionServer, environment: NodeJS.ProcessEnv, cwd: string, timeout = 15_000
): Promise<{ tools: string[] }> {
  const resolved = resolveExtensionServer(server, environment)
  const bindings = Object.values(resolved.env ?? resolved.headers ?? {}).map(value => value.replace(/^Bearer /, ''))
  const signal = AbortSignal.timeout(timeout)
  const client = new Client({ name: 'pangea-desktop-connection-test', version: '1' })
  const transport = resolved.transport === 'stdio'
    ? new StdioClientTransport({
        command: resolved.command!, args: resolved.args, cwd, stderr: 'ignore',
        env: { PATH: environment.PATH ?? environment.Path ?? '', ...resolved.env }
      })
    : new StreamableHTTPClientTransport(new URL(resolved.url!), {
        requestInit: { headers: resolved.headers, redirect: 'error' },
        fetch: (url, init) => fetch(url, {
          ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
        })
      })
  try {
    await client.connect(transport, { signal })
    const names = new Set<string>()
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, { signal })
      for (const tool of page.tools) {
        if (names.has(tool.name) || tool.name.length > 512 || names.size >= 4096 ||
          bindings.some(value => value && tool.name.includes(value))) {
          throw new Error('Invalid tool list')
        }
        names.add(tool.name)
      }
      cursor = page.nextCursor
      if (cursor) {
        if (seen.has(cursor) || seen.size >= 128) throw new Error('Invalid pagination')
        seen.add(cursor)
      }
    } while (cursor)
    return { tools: [...names] }
  } catch (error) {
    // Do not forward server responses, full command lines or credentials to the renderer.
    if (signal.aborted) throw new Error('MCP 连接超时，请检查服务是否已启动。')
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') throw new Error('找不到 MCP 启动命令，请检查可执行文件路径。')
    if (code === 'EACCES') throw new Error('MCP 启动命令没有执行权限。')
    throw new Error('MCP 连接或工具列表读取失败，请检查配置、服务和授权。')
  } finally {
    await client.close().catch(() => {})
  }
}

export function extensionSettings(options: {
  root: string
  workspace: string
  localSkills?: string
  environment: () => Promise<NodeJS.ProcessEnv>
  pickDirectory: () => Promise<string | undefined>
  confirm: (server: ExtensionConfirmation, test: boolean) => Promise<void>
}) {
  const { root, workspace, localSkills } = options
  const sources = { workspace, localSkills }
  const list = () => readExtensions(root, sources)
  return {
    list,
    async read(path: string) {
      return readExtensionSkill(root, path, sources)
    },
    async change(action: ExtensionAction) {
      if (!action || typeof action !== 'object') throw new Error('无效的扩展操作。')
      // Only the native folder picker can authorize importing a bundle.
      if (action.type === 'importSkill') {
        const directory = await options.pickDirectory()
        if (!directory) return list()
        action = { type: 'importSkill', directory, revision: action.revision }
      }
      return changeExtensions(root, action, {
        ...sources, confirmServer: server => options.confirm(server, false)
      })
    },
    async test(name: string) {
      const server = (await readExtensions(root)).servers.find(item => item.name === name)
      if (!server) throw new Error('未找到已保存的 MCP 服务。')
      await options.confirm(server, true)
      return probeExtensionServer(server, await options.environment(), workspace)
    }
  }
}
