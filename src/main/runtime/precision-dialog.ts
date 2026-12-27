import { dialog, type BrowserWindow } from 'electron'
import { checkedWorkInput, selectPrecisionInputs } from './precision-selection'

export async function showPrecisionDialog(owner: BrowserWindow, home: string, work?: string) {
  const { response: permission } = await dialog.showMessageBox(owner, {
    type: 'info', title: 'OpenCode 精准学习', message: '允许 OpenCode 阅读选定工程与完整 Topo？',
    detail: '模型为 ' + (process.env.PANGEA_PRECISION_MODEL || '本机 OpenCode 默认模型') +
      '。学习时不脱敏，所选模型可读取各类文件和原始拓扑，可能包含账号、密码和 IP。请确认模型获准处理这些资料。提交到团队前再检查，运行原脚本会另行确认。' +
      (work ? '\n仅可选择本实例工作目录中的资料。\n' + work : ''),
    buttons: ['取消', '选择已获授权的工程'], defaultId: 0, cancelId: 0, noLink: true
  })
  if (permission !== 1) return null
  return selectPrecisionInputs(home, async (title, file, defaultPath) => {
    const result = await dialog.showOpenDialog(owner, {
      title, defaultPath: defaultPath ?? work, properties: [file ? 'openFile' : 'openDirectory']
    })
    if (result.canceled || result.filePaths.length !== 1) return undefined
    const selected = result.filePaths[0]!
    return work ? checkedWorkInput(work, selected, file) : selected
  }, async project => {
    const { response } = await dialog.showMessageBox(owner, {
      type: 'warning', title: '未选择原脚本对照文件',
      message: '是否在当前电脑上运行原脚本进行离线对照？',
      detail: project + '\n\n自动对照会生成样本，并用 Python 子进程运行所选工程的用例，替换识别出的发送函数。其他初始化和文件操作仍可运行。子进程没有系统级沙箱，仅在无设备访问权限的隔离环境中运行已审查的可信工程。',
      buttons: ['只生成阅读稿', '运行可信工程并对照', '取消'], defaultId: 0, cancelId: 2, noLink: true
    })
    return response === 2 ? null : response === 1
  })
}
