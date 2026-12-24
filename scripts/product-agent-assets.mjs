import { cpSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Agent's developer skills share the repository with the product's worker rules.
// Keep the package boundary explicit for both new builds and reused staging trees.
const workspaceAssets = {
  '.agents': ['pangea'],
  '.opencode/skills': ['product-blackbox-test-case']
}

export function verifyAgentAssets(runtime) {
  for (const [base, allowed] of Object.entries(workspaceAssets)) {
    const root = join(runtime, base)
    if (!existsSync(root)) continue
    for (const item of readdirSync(root, { withFileTypes: true })) {
      if (!item.isDirectory() || !allowed.includes(item.name)) {
        throw new Error(`Unexpected PANGEA runtime asset: ${base}/${item.name}`)
      }
    }
  }
}

if (import.meta.main) {
  const [source, runtime] = process.argv.slice(2)
  for (const [base, allowed] of Object.entries(workspaceAssets)) {
    for (const name of allowed) {
      cpSync(join(source, base, name), join(runtime, base, name), { recursive: true })
    }
  }
  verifyAgentAssets(runtime)
}
