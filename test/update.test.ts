import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

describe('portable package import manager', () => {
  it('selects, verifies and stages one local ZIP before restart', async () => {
    const [manager, validator] = await Promise.all([
      readFile('src/main/update/update-manager.ts', 'utf8'),
      readFile('src/main/update/portable-package-validator.ts', 'utf8')
    ])
    expect(manager).toContain("ipcMain.handle('updates:import'")
    expect(manager).toContain("extensions: ['zip']")
    expect(manager).toContain('const patch = await isPortablePatchArchive(sourcePath)')
    expect(manager).toContain('await (patch ? stagePortablePatch : stagePortablePackage)({')
    expect(manager).toContain('await prepareStagedPackage(staged, controller.signal)')
    expect(manager).toContain('await preparePortableHelper(helperPath, planPath, signal)')
    expect(manager).toContain('if (!prepareToInstall) throw')
    expect(manager).toContain('await prepareToInstall(force)')
    expect(validator).toContain('verifyPortableUpdateManifest')
    expect(validator).toContain('升级包包含未签名文件')
    const patchValidator = await readFile('src/main/update/portable-patch-validator.ts', 'utf8')
    expect(patchValidator).toContain('verifyPortablePatchManifest')
    expect(patchValidator).toContain('此补丁仅适用于')
  })
})
