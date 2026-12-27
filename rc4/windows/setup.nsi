Unicode true
RequestExecutionLevel user
ManifestDPIAware true
CRCCheck force
SetCompress off
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!define APP "PANGEA Desktop"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\PANGEADesktop"
Name "${APP} ${VERSION}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\PANGEA"
VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "${APP}"
VIAddVersionKey /LANG=2052 "FileDescription" "${APP} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "CyberShp"
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_WELCOMEPAGE_TITLE "安装 ${APP} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "将为当前用户安装工作台，并创建桌面和开始菜单快捷方式。$\r$\n$\r$\n安装前请等待任务结束并关闭工作台。升级会保留任务、报告和个人设置。首次安装使用独立工作区。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\PANGEA.exe"
!define MUI_FINISHPAGE_RUN_TEXT "启动 ${APP}"
!define MUI_FINISHPAGE_TEXT "安装已完成。启动工作台时会检查新版本。如果升级后首次启动失败，将自动恢复上一个可用版本。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "将移除 ${APP} 和快捷方式。任务、报告、个人技能及设置会保留在 PANGEA-Data 中，重新安装后可继续使用。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro Initialize
  SetShellVarContext current
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "需要 64 位 Windows。" /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  SetRegView 64
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\PANGEADesktopSetup") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    MessageBox MB_OK|MB_ICONSTOP "另一个安装或卸载程序正在运行。" /SD IDOK
    SetErrorLevel 10
    Abort
  ${EndIf}
!macroend
Function .onInit
  !insertmacro Initialize
FunctionEnd
Function un.onInit
  !insertmacro Initialize
FunctionEnd

!macro Manage action
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\PANGEA"
  retry:
  ClearErrors
  ExecWait '"$PLUGINSDIR\manager.exe" --${action}' $0
  IfErrors failed
  ${If} $0 == 10
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "工作台仍在运行。请等待任务完成，正常退出工作台后再重试。" /SD IDCANCEL IDRETRY retry
    SetErrorLevel 10
    Abort
  ${EndIf}
  ${If} $0 != 0
    failed:
    MessageBox MB_OK|MB_ICONSTOP "操作未完成。请检查磁盘空间和目录权限，确认使用的是完整的最新版安装包。" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

Section "安装工作台"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=manager.exe "${MANAGER}"
  File /oname=payload.zip "${PAYLOAD}"
  DetailPrint "正在校验并部署 ${APP} ${VERSION}…"
  !insertmacro Manage install
  SetOutPath "$INSTDIR"
  File /oname=PANGEA.ico "${ICON}"
  ClearErrors
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\PANGEA.exe" "" "$INSTDIR\PANGEA.ico"
  CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\PANGEA.exe" "" "$INSTDIR\PANGEA.ico"
  WriteRegStr HKCU "${ARP}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${ARP}" "Publisher" "CyberShp"
  WriteRegStr HKCU "${ARP}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${ARP}" "DisplayIcon" "$INSTDIR\PANGEA.ico"
  WriteRegStr HKCU "${ARP}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${ARP}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${ARP}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${ARP}" "NoModify" 1
  WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
  IfErrors 0 done
    MessageBox MB_OK|MB_ICONSTOP "快捷方式或卸载信息写入失败，请重新运行安装程序修复。" /SD IDOK
    SetErrorLevel 1
    Abort
  done:
SectionEnd

Section "Uninstall"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=manager.exe "${MANAGER}"
  !insertmacro Manage uninstall
  Delete "$DESKTOP\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP}.lnk"
  Delete "$INSTDIR\PANGEA.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${ARP}"
SectionEnd
