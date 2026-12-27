import { expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { selectPrecisionInputs } from '../src/main/runtime/precision-selection'

it('only grants the chosen project, descendant scripts and optional comparison', async () => {
  const home = await mkdtemp(join(tmpdir(), 'precision-'))
  try {
    const project = join(home, 'source')
    const scripts = join(project, 'tests')
    const topo = join(home, 'topo.json')
    await mkdir(scripts, { recursive: true })
    await writeFile(topo, '{}')
    const paths = [project, scripts, topo]
    const chosen = await selectPrecisionInputs(home, async () => paths.shift())
    expect(chosen).toMatchObject({ project: 'source', scripts: 'tests', topo: 'topo.json' })
    expect(JSON.parse(await readFile(join(home, 'tickets', chosen!.ticket + '.json'), 'utf8'))).toMatchObject({ scripts: 'tests' })
    expect(chosen?.trustedComparison).toBe(false)
    paths.push(project, scripts, topo)
    const trusted = await selectPrecisionInputs(home, async () => paths.shift(), async () => true)
    expect(trusted?.trustedComparison).toBe(true)
    paths.push(project, scripts, topo)
    expect(await selectPrecisionInputs(home, async () => paths.shift(), async () => null)).toBeNull()
    const custom = join(home, 'layout.topology')
    await writeFile(custom, '{}')
    paths.push(project, scripts, custom)
    expect((await selectPrecisionInputs(home, async () => paths.shift()))?.topo).toBe('layout.topology')
    paths.push(project, home)
    await expect(selectPrecisionInputs(home, async () => paths.shift())).rejects.toThrow('工程内')
    expect(await selectPrecisionInputs(home, async () => undefined)).toBeNull()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
