import type { OpenDialogOptions } from 'electron'
import { realpath, stat } from 'node:fs/promises'

type Kind = 'openDirectory' | 'openFile'
type Dialog = (options: OpenDialogOptions) => Promise<{ canceled: boolean, filePaths: string[] }>

// A path returned by the native dialog is an input selection only. Repository
// import owns the copy and recursion checks, workspace creation owns registration.
export async function selectNativeInput(kind: Kind, purpose: unknown, show: Dialog) {
  const file = kind === 'openFile'
  const options: OpenDialogOptions = {properties:[kind]}
  if (file) {
    if (purpose === 'coverage') {
      options.title = '选择覆盖率文件'
      options.filters = [{name:'覆盖率文件',extensions:['xlsx','json','csv']}]
    } else if (purpose === 'dts-file') {
      options.title = '选择 DTS 离线文件'
      options.filters = [{name:'DTS 离线文件',extensions:['xlsx','csv','json','md','txt','diff','patch']}]
    } else return null
    options.filters.push({name:'所有文件',extensions:['*']})
  } else if (purpose === 'repository') options.title = '选择源码仓库目录'
  else if (purpose === 'build-packages') options.title = '选择构建包保存目录'
  else if (purpose === undefined || purpose === 'workspace') options.title = '选择工作区目录'
  else return null

  const {canceled, filePaths} = await show(options)
  if (canceled || filePaths.length !== 1 || !filePaths[0]) return null
  try {
    const path = await realpath(filePaths[0])
    const info = await stat(path)
    if (file ? info.isFile() : info.isDirectory()) return path
  } catch { /* selection disappeared, disconnected or no longer readable */ }
  throw Error(file ? '所选文件不可用，请检查路径和读取权限。' : '所选目录不可用，请检查路径和读取权限。')
}
