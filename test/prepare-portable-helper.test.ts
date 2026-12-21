import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { preparePortableHelper } from '../src/main/update/prepare-portable-helper'

const execFile = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile }))
let root: string
let plan: string
let helper: string
let controller: AbortController
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pangea prepare-'))
  plan = join(root, 'update-plan.json')
  helper = join(root, 'apply-update.ps1')
  controller = new AbortController()
  execFile.mockReset()
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('uses a hidden preparation process without waiting for activation or a UI handoff', async () => {
  execFile.mockImplementationOnce((_file, _args, _options, done) => done(null))
  await preparePortableHelper(helper, plan, controller.signal)
  expect(execFile).toHaveBeenCalledWith('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', helper, '-PlanPath', plan, '-PrepareOnly'
  ], expect.objectContaining({ cwd: root, windowsHide: true, signal: controller.signal }), expect.any(Function))
})

it('stops preparation on shutdown without reporting a baseline problem', async () => {
  execFile.mockImplementationOnce((_file, _args, _options, done) => {
    controller.abort()
    done(new Error('worker aborted'))
  })
  await expect(preparePortableHelper(helper, plan, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(preparePortableHelper(helper, plan, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(execFile).toHaveBeenCalledOnce()
})

it('recognizes only an explicit local baseline error from the preparation report', async () => {
  execFile.mockImplementation((_file, _args, _options, done) => done(new Error('command failed')))
  await writeFile(plan + '.prepare-error', '\ufeffPATCH_BASE_UNAVAILABLE: 缺少原文件')
  await expect(preparePortableHelper(helper, plan, controller.signal)).rejects.toMatchObject({
    code: 'PATCH_BASE_UNAVAILABLE', message: expect.stringMatching(/缺少原文件.*完整包/)
  })
  await writeFile(plan + '.prepare-error', '签名错误 PATCH_BASE_UNAVAILABLE:')
  await expect(preparePortableHelper(helper, plan, controller.signal)).rejects.toThrow('新版准备失败：签名错误')
})
