import { BrowserWindow, dialog } from 'electron'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { previewLegacyImport, importLegacyData } from './legacy-import'
import { readHistoricalReport } from './history-reader'

type Maintenance = {action:'template',count:number,paths:string[]} | {action:'restored',backupDir:string}
  | {action:'readonly',reason:string} | {action:'import',source:string,roaming?:string,automatic?:boolean,interrupted?:boolean}
  | {action:'invalid-request'}
export type MaintenanceRequest = { kind:'maintenance', payload:Maintenance }
const title = 'PANGEA Desktop'
const describe = (e:unknown) => e instanceof Error && /[\u4e00-\u9fa5]/u.test(e.message)
  ? e.message.slice(0,400) : '请检查源目录、当前工作区和可用空间，关闭旧版后再试。'

export async function queueImport(win:BrowserWindow, home:string) {
  const chosen = await dialog.showOpenDialog(win,{title:'选择旧版工作数据或 launch-root',properties:['openDirectory']})
  const source = chosen.filePaths[0]
  if (chosen.canceled || !source) return
  try {
    const snapshot = await previewLegacyImport(source,home)
    if (snapshot.alreadyImported) {
      await dialog.showMessageBox(win,{title,message:'这个工作区已经导入，无需再次复制。'})
      return
    }
    const {response} = await dialog.showMessageBox(win,{type:'question',title,
      message:'下次启动时预览并导入旧版数据？', detail:source+'\n请先结束当前工作并关闭旧版。重开工作台后会列出数据数量，再由你确认复制。当前任务不受影响。',
      buttons:['安排预览','取消'],cancelId:1})
    if (response !== 0) return
    await writeFile(join(home,'.legacy-import.json'), JSON.stringify({source}), {flag:'wx',mode:0o600,flush:true})
    await dialog.showMessageBox(win,{title,message:'已安排预览。请在任务完成后退出并重新打开 PANGEA。'})
  } catch (error) {
    await dialog.showMessageBox(win,{type:'warning',title,message:'未能安排导入',
      detail:(error as NodeJS.ErrnoException)?.code==='EEXIST' ? '已有待预览的旧数据，请重新打开工作台。' : describe(error)})
  }
}

async function offerImport(home:string, request:Extract<Maintenance,{action:'import'}>) {
  let source = request.source
  for (;;) {
    try {
      const info = await previewLegacyImport(source,home,request.roaming)
      if (info.alreadyImported) {
        await dialog.showMessageBox({title,message:'旧工作区已经导入，已保留现有数据。'})
        return 'done'
      }
      const {response} = await dialog.showMessageBox({title,type:'question',message:request.interrupted?'上次导入中断，继续完成复制？':'导入旧版工作数据？',
        detail:[info.source,info.layout,
          '仓库 '+info.repositories+' 个，任务 '+info.tasks+' 个，报告 '+info.reports+' 份，技能 '+info.skills+' 个，配置 '+info.settings+' 项。',
          '请先关闭旧版。原目录保持不变，当前数据不会被覆盖。登录凭据、启动命令和受管模板需另行配置。',
          '旧活动任务 '+info.paused+' 个。导入后标记为已中断，核对后可手动继续。'].join('\n'),
        buttons:['复制导入','选择其他目录','暂不导入'],defaultId:2,cancelId:2})
      if (response===2) return 'dismiss'
      if (response===0) {
        const progress = new BrowserWindow({show:false, width:490,height:245, resizable:false, closable:false, backgroundColor:'#f2f5fb',
          webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,javascript:false}})
        try {
          progress.removeMenu()
          await progress.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
            `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
            <title>PANGEA Desktop</title>
            <style>
              body{font:14px/1.55 system-ui;color:#52637c;background:#f2f5fb;margin:0;min-height:100vh;display:grid}
              main{margin:auto 20px;padding:24px 26px;border:1px solid #e0e7f1;border-radius:16px;background:white}
              h1{font-size:20px;margin:0 0 6px;color:#14213b}p{margin:0}
              progress{width:100%;height:8px;margin-top:18px;accent-color:#0868ee}
            </style>
            <main><h1>正在复制旧版工作数据</h1><p>导入完成前，请保持 PANGEA 打开。</p>
            <progress aria-label="正在复制旧版工作数据"></progress></main></html>`))
          progress.show()
          await importLegacyData(info,home)
        } finally { progress.destroy() }
        await dialog.showMessageBox({title,message:'旧版数据已导入。请核对仓库和任务，按需重新配置登录信息。'})
        return 'done'
      }
    } catch (error) {
      const {response} = await dialog.showMessageBox({title,type:'warning',message:'本次导入未完成',detail:describe(error),
        buttons:['重新选择','稍后重试','取消导入'],cancelId:1})
      if (response!==0) return response===1?'retry':'dismiss'
    }
    const choice = await dialog.showOpenDialog({title:'选择旧版工作数据目录',properties:['openDirectory']})
    if (choice.canceled || !choice.filePaths[0]) return 'dismiss'
    source = choice.filePaths[0]
  }
}

async function reports(home:string) {
  for (;;) {
    const result = await dialog.showOpenDialog({title:'选择任务目录中的 report.md、report.html 或 progress.json',
      defaultPath:join(home,'work','pangea-data','runs'),properties:['openFile'],
      filters:[{name:'历史结果',extensions:['md','html','json']}]})
    if (result.canceled || !result.filePaths[0]) return
    try {
      const content=await readHistoricalReport(home,result.filePaths[0])
      const viewer=new BrowserWindow({show:false,width:1050,height:760,
        webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,javascript:false}})
      viewer.removeMenu()
      viewer.webContents.setWindowOpenHandler(()=>({action:'deny'}))
      viewer.webContents.on('will-navigate',event=>event.preventDefault())
      try {
        await viewer.loadURL('data:text/html;base64,'+Buffer.from(content).toString('base64'))
        viewer.show()
        await new Promise<void>(resolve=>viewer.once('closed',()=>resolve()))
      } finally { if (!viewer.isDestroyed()) viewer.destroy() }
    } catch {
      await dialog.showMessageBox({title,type:'warning',message:'请选择本工作区任务目录中的 report.md、report.html 或 progress.json。'})
    }
  }
}

export async function maintenanceDialog(home:string, request:Maintenance) {
  if (request.action==='import') return offerImport(home,request)
  if (request.action==='invalid-request') {
    await dialog.showMessageBox({title,message:'无法读取导入请求，请在“版本与升级”重新选择旧数据目录。'})
    return 'dismiss'
  }
  if (request.action==='restored') {
    await dialog.showMessageBox({title,message:'受管模板已恢复，个人改动已备份。',detail:request.backupDir})
    return 'done'
  }
  if (request.action==='template') {
    const {response} = await dialog.showMessageBox({title,type:'warning',
      message:'检测到 '+request.count+' 处模板改动，分析程序尚未启动。',
      detail:['工作目录下的冲突文件',...request.paths,request.count>request.paths.length?'…':'',
        '恢复前会把冲突文件备份到 template-backups，并从应用恢复内置模板。个人技能不会被覆盖。'].filter(Boolean).join('\n'),
      buttons:['备份并恢复模板','只读查看历史报告','退出'],defaultId:1,cancelId:2})
    if (response===0) return 'restore'
    if (response===1) await reports(home)
    return 'dismiss'
  }
  const {response} = await dialog.showMessageBox({title,type:'warning',
    message:request.reason==='IMPORT_INCOMPLETE' ? '上次导入尚未完成，已暂停写入。请保持原目录可用，重开工作台后继续。' :
      request.reason==='UNEXPECTED_DEFAULT_MODEL' ? '内置模型设置异常，已停止调用模型。' :
      request.reason==='AGENT_TEMPLATE_BACKUP_FAILED' ? '模板备份或恢复未完成，请检查存储空间和文件占用。' :
      request.reason.startsWith('AGENT_TEMPLATE_') ? '模板或清单状态异常，未启动分析。请检查文件后重开。' : '必要服务未就绪，暂时无法创建任务。',
    detail:request.reason,buttons:['只读查看历史报告','退出'],cancelId:1})
  if (response===0) await reports(home)
  return 'dismiss'
}
