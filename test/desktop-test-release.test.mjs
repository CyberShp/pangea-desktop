import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { assertUpgradeableTarget } from '../scripts/historical-release-lib.mjs'
test('Desktop stable and test build targets can themselves be upgraded', async () => {
  for (const version of ['2.1.9', '2.99.99', '3.0.0', '3.0.0-test.999.abcdef0', '3.0.2', '3.0.2-test.999.abcdef0', '3.0.3', '3.0.3-test.999.abcdef0', '3.0.4', '3.0.4-test.999.abcdef0', '3.0.5', '3.0.5-test.999.abcdef0', '3.0.6', '3.0.6-test.999.abcdef0', '3.0.7', '3.0.7-test.999.abcdef0', '3.0.8', '3.0.8-test.999.abcdef0', '3.0.9', '3.0.9-test.999.abcdef0', '3.0.10', '3.0.10-test.999.abcdef0', '3.0.15', '3.0.15-test.999.abcdef0', '3.0.16', '3.0.16-test.999.abcdef0', '3.0.17', '3.0.17-test.999.abcdef0', '3.0.18', '3.0.18-test.999.abcdef0', '3.0.19', '3.0.19-test.999.abcdef0', '3.0.20', '3.0.20-test.999.abcdef0', '3.0.21', '3.0.21-test.999.abcdef0', '3.0.22', '3.0.22-test.999.abcdef0', '3.0.23', '3.0.23-test.999.abcdef0', '3.0.24', '3.0.24-test.999.abcdef0', '3.0.25', '3.0.25-test.999.abcdef0', '3.0.26', '3.0.26-test.999.abcdef0', '3.0.27', '3.0.27-test.999.abcdef0', '3.0.28', '3.0.28-test.999.abcdef0', '3.0.29', '3.0.29-test.999.abcdef0']) assert.throws(() => assertUpgradeableTarget(version), /baseline/)
  for (const version of ['3.0.30', '3.0.30-test.1.abcdef0', '3.0.31', '3.0.31-test.1.abcdef0', '3.0.32', '3.0.32-test.1.abcdef0', '3.0.33', '3.0.33-test.1.abcdef0', '3.0.34', '3.0.34-test.1.abcdef0', '3.0.35', '3.0.35-test.1.abcdef0', '3.0.36', '3.0.36-test.1.abcdef0', '3.0.37', '3.0.37-test.1.abcdef0', '3.0.38', '3.0.38-test.1.abcdef0', '3.0.39', '3.0.39-test.1.abcdef0', '3.0.40', '3.0.40-test.1.abcdef0', '3.0.41', '3.0.41-test.1.abcdef0']) assert.equal(assertUpgradeableTarget(version), version)
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  const version = /default: (\d+\.\d+\.\d+)/.exec(workflow)[1]
  assertUpgradeableTarget(version)
  assert.match(workflow, /assertUpgradeableTarget\(process.env.PANGEA_TARGET_VERSION\)/)
  const helperBytes = await readFile(new URL('../build/apply-portable-update.ps1', import.meta.url))
  assert.deepEqual([...helperBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'build/apply-portable-update.ps1 must keep UTF-8 BOM for Windows PowerShell 5.1')
  for (const dir of ['build', 'scripts']) {
    const root = new URL(`../${dir}/`, import.meta.url)
    for (const entry of await readdir(root, { recursive: true })) {
      if (!/\.(?:ps1|psm1|psd1)$/i.test(entry)) continue
      const bytes = await readFile(new URL(entry, root))
      assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${dir}/${entry} must keep UTF-8 BOM for Windows PowerShell 5.1`)
    }
  }
})
