Unicode true
RequestExecutionLevel user
ManifestDPIAware true
CRCCheck force
SetCompress off
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "nsDialogs.nsh"
!define APP "PANGEA Desktop"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\PANGEADesktop"
!define PREFS "Software\PANGEA Desktop"
Name "${APP} ${VERSION}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\PANGEA"
VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "${APP}"
VIAddVersionKey /LANG=2052 "FileDescription" "${APP} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "CyberShp"

Var DataDir
Var Existing
Var RestartApp
Var ProgramField
Var DataField
Var SpaceLabel
Var SpaceText
Var SpaceError

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_WELCOMEPAGE_TITLE "安装 ${APP} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "将为当前用户安装工作台，并创建桌面和开始菜单快捷方式。$\r$\n$\r$\n安装前请等待任务结束并关闭工作台。升级会沿用原目录，并保留任务、报告和个人设置。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\PANGEA.exe"
!define MUI_FINISHPAGE_RUN_TEXT "启动 ${APP}"
!define MUI_FINISHPAGE_TEXT "安装已完成。启动工作台时会检查新版本。如果升级后首次启动失败，将自动恢复上一个可用版本。"
!insertmacro MUI_PAGE_WELCOME
Page custom ChooseLocations LeaveLocations
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "将移除 ${APP} 和快捷方式。任务、报告、个人技能及设置会保留在原数据目录，重新安装后可继续使用。"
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

!macro ExistingData
  ReadRegStr $DataDir HKCU "${ARP}" "DataLocation"
  ; 5.0.0 used this fixed path and had no DataLocation.
  ${If} $DataDir == ""
    StrCpy $DataDir "$LOCALAPPDATA\PANGEA-Data"
  ${EndIf}
!macroend

Function .onInit
  !insertmacro Initialize
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/RESTARTPANGEA" $0
  ${IfNot} ${Errors}
    StrCpy $RestartApp 1
  ${EndIf}
  ReadRegStr $0 HKCU "${ARP}" "InstallLocation"
  ${If} $RestartApp == 1
    ${If} $0 == ""
    ${OrIfNot} ${FileExists} "$0\current.json"
      MessageBox MB_OK|MB_ICONSTOP "未找到原安装目录。请直接运行新版安装程序，检查安装位置。"
      SetErrorLevel 1
      Abort
    ${EndIf}
  ${EndIf}
  ${If} $0 != ""
    StrCpy $Existing 1
    StrCpy $INSTDIR "$0"
    !insertmacro ExistingData
  ${Else}
    ; Only a fresh install can take /DATA="..." /D=... or edit both paths.
    ; On reinstall, preselect the retained workbench instead of creating a new one.
    ReadRegStr $0 HKCU "${PREFS}" "LastInstallLocation"
    ${If} $0 != ""
    ${AndIf} $INSTDIR == "$LOCALAPPDATA\Programs\PANGEA"
      StrCpy $INSTDIR "$0"
    ${EndIf}
    ${GetOptions} $R0 "/DATA=" $DataDir
    ${If} $DataDir == ""
      ReadRegStr $DataDir HKCU "${PREFS}" "LastDataLocation"
    ${EndIf}
    ${If} $DataDir == ""
      StrCpy $DataDir "$LOCALAPPDATA\PANGEA-Data"
    ${EndIf}
  ${EndIf}
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=manager.exe "${MANAGER}"
FunctionEnd

Function un.onInit
  !insertmacro Initialize
  ReadRegStr $0 HKCU "${ARP}" "InstallLocation"
  ${If} $0 == ""
  ${OrIf} $INSTDIR != $0
    MessageBox MB_OK|MB_ICONSTOP "请通过 Windows 已安装的应用卸载当前版本。" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  !insertmacro ExistingData
FunctionEnd

; Also check the temporary drive. It holds payload.zip while the new version
; is extracted, even when the program and data are on other drives.
Function MeasureSpace
  ${GetRoot} "$INSTDIR" $0
  ${GetRoot} "$DataDir" $1
  ${GetRoot} "$PLUGINSDIR" $2
  StrCpy $SpaceError "请选择可用的本地磁盘和完整目录。"
  StrCpy $SpaceText "$SpaceError"
  StrLen $3 $0
  StrLen $4 $1
  ${If} $3 != 2
  ${OrIf} $4 != 2
    Return
  ${EndIf}
  ${DriveSpace} "$0\" "/D=F /S=M" $3
  ${DriveSpace} "$1\" "/D=F /S=M" $4
  ${DriveSpace} "$2\" "/D=F /S=M" $5
  ${If} $3 == ""
  ${OrIf} $4 == ""
  ${OrIf} $5 == ""
    Return
  ${EndIf}
  StrCpy $SpaceText "程序需要约 ${PROGRAM_MB} MB，临时解包需要约 ${TEMP_MB} MB。$\r$\n程序盘 $0 可用 $3 MB   数据盘 $1 可用 $4 MB$\r$\n临时盘 $2 可用 $5 MB"
  StrCpy $6 ${PROGRAM_MB}
  ${If} $0 == $2
    IntOp $6 $6 + ${TEMP_MB}
  ${EndIf}
  StrCpy $SpaceError ""
  ${If} $3 < $6
  ${OrIf} $4 < 1
  ${OrIf} $5 < ${TEMP_MB}
    StrCpy $SpaceError "磁盘空间不足，请调整目录或释放空间。"
  ${EndIf}
FunctionEnd

Function RefreshSpace
  ${NSD_GetText} $ProgramField $INSTDIR
  ${NSD_GetText} $DataField $DataDir
  Call MeasureSpace
  ${NSD_SetText} $SpaceLabel "$SpaceText"
FunctionEnd

Function PathChanged
  Pop $0
  Call RefreshSpace
FunctionEnd

Function BrowseProgram
  Pop $0
  nsDialogs::SelectFolderDialog "选择程序安装目录" "$INSTDIR"
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $ProgramField "$0"
  ${EndIf}
FunctionEnd

Function BrowseData
  Pop $0
  nsDialogs::SelectFolderDialog "选择工作数据目录" "$DataDir"
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $DataField "$0"
  ${EndIf}
FunctionEnd

Function ChooseLocations
  ${If} $Existing == 1
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "选择安装位置" "程序和工作数据可放在不同的磁盘，升级会继续使用这两个目录。"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    MessageBox MB_OK|MB_ICONSTOP "无法创建目录选择页面，请重新运行安装程序。"
    SetErrorLevel 1
    Quit
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 11u "程序安装目录"
  Pop $0
  ${NSD_CreateDirRequest} 0 13u -54u 14u "$INSTDIR"
  Pop $ProgramField
  ${NSD_CreateBrowseButton} -50u 12u 50u 16u "浏览…"
  Pop $0
  ${NSD_OnClick} $0 BrowseProgram
  ${NSD_CreateLabel} 0 34u 100% 11u "工作数据目录（任务、代码仓、报告、个人技能，卸载后保留）"
  Pop $0
  ${NSD_CreateDirRequest} 0 47u -54u 14u "$DataDir"
  Pop $DataField
  ${NSD_CreateBrowseButton} -50u 46u 50u 16u "浏览…"
  Pop $0
  ${NSD_OnClick} $0 BrowseData
  ${NSD_CreateLabel} 0 69u 100% 25u "请选择两个互不包含的独立目录。可使用新目录、空目录或原有的 PANGEA 工作数据目录。"
  Pop $0
  ${NSD_CreateLabel} 0 97u 100% 42u ""
  Pop $SpaceLabel
  ${NSD_OnChange} $ProgramField PathChanged
  ${NSD_OnChange} $DataField PathChanged
  Call RefreshSpace
  nsDialogs::Show
FunctionEnd

Function LeaveLocations
  Call RefreshSpace
  ; NSIS sanitizes $INSTDIR on expansion. Never accept a different path
  ; from the one still displayed to the user.
  ${NSD_GetText} $ProgramField $0
  ${If} $0 != "$INSTDIR"
    MessageBox MB_OK|MB_ICONEXCLAMATION "程序目录包含无效字符，请重新选择。"
    Abort
  ${EndIf}
  ${If} $SpaceError != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "$SpaceError"
    Abort
  ${EndIf}
  ClearErrors
  ExecWait '"$PLUGINSDIR\manager.exe" --validate "$INSTDIR" "$DataDir"' $0
  ${If} ${Errors}
  ${OrIf} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "请使用两个互不包含的本地目录，避免分号、盘符根目录和链接。程序目录应为空，数据目录可为空或使用原工作数据目录。"
    Abort
  ${EndIf}
FunctionEnd

!macro Manage action
  ; The parent application has finished its work but may still be releasing
  ; its last handle. Bound retries to a short handoff, never stop processes.
  StrCpy $R8 8
  retry:
  ClearErrors
  ExecWait '"$PLUGINSDIR\manager.exe" --${action} "$INSTDIR" "$DataDir"' $0
  IfErrors failed
  ${If} $0 == 10
    ${If} $RestartApp == 1
    ${AndIf} $R8 > 0
      IntOp $R8 $R8 - 1
      Sleep 250
      Goto retry
    ${EndIf}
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

Function .onInstFailed
  ${If} $RestartApp == 1
    MessageBox MB_OK|MB_ICONSTOP "自动更新未完成。请检查工作台是否已关闭、磁盘空间和目录权限，再运行新版安装程序。"
  ${EndIf}
FunctionEnd

Section "安装工作台"
  Call MeasureSpace
  ${If} $SpaceError != ""
    MessageBox MB_OK|MB_ICONSTOP "$SpaceError" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  SetOutPath "$PLUGINSDIR"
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
  WriteRegStr HKCU "${ARP}" "DataLocation" "$DataDir"
  WriteRegStr HKCU "${PREFS}" "LastInstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${PREFS}" "LastDataLocation" "$DataDir"
  WriteRegStr HKCU "${ARP}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${ARP}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${ARP}" "NoModify" 1
  WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
  IfErrors 0 done
    MessageBox MB_OK|MB_ICONSTOP "快捷方式或卸载信息写入失败，请重新运行安装程序修复。" /SD IDOK
    SetErrorLevel 1
    Abort
  done:
  ${If} $RestartApp == 1
    ClearErrors
    Exec '"$INSTDIR\PANGEA.exe"'
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "已安装更新，请从开始菜单重新打开 PANGEA Desktop。"
    ${EndIf}
  ${EndIf}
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
