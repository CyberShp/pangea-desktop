; Exercise the installer's real edit controls and their synchronous callbacks.
; Supply the picker return values without opening a modal Windows folder tree.
Unicode true
RequestExecutionLevel user
Name "PANGEA directory selection test"
OutFile "${OUTPUT}"
!include "FileFunc.nsh"
!include "nsDialogs.nsh"
!include "../rc4/windows/locations.nsh"

Page custom TestLocations
Page instfiles
Section
  ; A successful test exits directly from the custom page.
  SetErrorLevel 99
SectionEnd

Var DataDir
Function RefreshSpace
  ${NSD_GetText} $ProgramField $INSTDIR
  ${NSD_GetText} $DataField $DataDir
FunctionEnd

!macro Pick control folder
  Push "${folder}"
  Push ${control}
  Call ApplyFolder
!macroend

!macro Expect program data
  ${If} $INSTDIR S!= "${program}"
  ${OrIf} $DataDir S!= "${data}"
    SetErrorLevel ${__LINE__}
    Quit
  ${EndIf}
!macroend

Function TestLocations
  SetErrorLevel 98
  InitPluginsDir
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Quit
  ${EndIf}
  ${NSD_CreateDirRequest} 0 0 100% 14u "C:\Programs\PANGEA"
  Pop $ProgramField
  !insertmacro DefaultDataDirectory "$PLUGINSDIR\PANGEA-Data"
  ${NSD_CreateDirRequest} 0 20u 100% 14u "$DataDir"
  Pop $DataField
  Call BindLocations
  !insertmacro Expect "C:\Programs\PANGEA" "$PLUGINSDIR\PANGEA-Data"
  !insertmacro Pick $ProgramField "D:\"
  !insertmacro Expect "D:\PANGEA" "D:\PANGEA-Data"
  !insertmacro Pick $DataField "error"
  !insertmacro Pick $ProgramField "D:\测试 工具\"
  !insertmacro Expect "D:\测试 工具\PANGEA" "D:\测试 工具\PANGEA-Data"
  !insertmacro Pick $ProgramField "E:\Tools\pangea\"
  !insertmacro Expect "E:\Tools\pangea" "E:\Tools\PANGEA-Data"
  !insertmacro Pick $ProgramField "error"
  !insertmacro Pick $DataField "$PLUGINSDIR"
  !insertmacro Expect "E:\Tools\pangea" "$PLUGINSDIR\PANGEA-Data"
  !insertmacro Pick $ProgramField "D:\Tools\PANGEA"
  !insertmacro Expect "D:\Tools\PANGEA" "$PLUGINSDIR\PANGEA-Data"
  !insertmacro Pick $DataField "E:\Other\pangea-data\"
  !insertmacro Expect "D:\Tools\PANGEA" "E:\Other\pangea-data"

  StrCpy $FollowProgram 1
  ${NSD_SetText} $DataField "E:\手动指定"
  ${NSD_SetText} $ProgramField "D:\Apps\PANGEA"
  !insertmacro Expect "D:\Apps\PANGEA" "E:\手动指定"
  CreateDirectory "$PLUGINSDIR\旧工作区"
  FileOpen $0 "$PLUGINSDIR\旧工作区\manager.lock" w
  FileClose $0
  !insertmacro Pick $DataField "$PLUGINSDIR\旧工作区"
  !insertmacro Pick $ProgramField "D:\MyPANGEA"
  !insertmacro Expect "D:\MyPANGEA\PANGEA" "$PLUGINSDIR\旧工作区"

  ; Re-entering the wizard must not relink either kind of retained data.
  StrCpy $DataDir ""
  !insertmacro DefaultDataDirectory "$PLUGINSDIR\旧工作区"
  !insertmacro Pick $ProgramField "C:\New"
  !insertmacro Expect "C:\New\PANGEA" "$PLUGINSDIR\旧工作区"
  !insertmacro DefaultDataDirectory "$PLUGINSDIR\unused"
  !insertmacro Pick $ProgramField "D:\New"
  !insertmacro Expect "D:\New\PANGEA" "$PLUGINSDIR\旧工作区"
  SetErrorLevel 0
  Quit
FunctionEnd
