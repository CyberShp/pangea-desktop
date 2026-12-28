Var ProgramField
Var DataField
Var FollowProgram
Var UpdatingData

; Respect /DATA and LastDataLocation. A 5.0.0 uninstall retained the
; workbench at the default location without saving a registry preference.
!macro DefaultDataDirectory folder
  StrCpy $FollowProgram 0
  ${If} $DataDir == ""
    StrCpy $DataDir "${folder}"
    ${IfNot} ${FileExists} "$DataDir\manager.lock"
      StrCpy $FollowProgram 1
    ${EndIf}
  ${EndIf}
!macroend

Function BindLocations
  ${NSD_OnChange} $ProgramField PathChanged
  ${NSD_OnChange} $DataField PathChanged
  Call RefreshSpace
FunctionEnd

Function PathChanged
  Pop $0
  ${If} $0 == $DataField
    ; WM_SETTEXT fires EN_CHANGE synchronously, including our own updates.
    ${If} $UpdatingData == 1
      Return
    ${EndIf}
    StrCpy $FollowProgram 0
  ${ElseIf} $FollowProgram == 1
    ${NSD_GetText} $ProgramField $1
    ${GetParent} "$1" $2
    ${If} $2 != ""
      StrCpy $UpdatingData 1
      ${NSD_SetText} $DataField "$2\PANGEA-Data"
      StrCpy $UpdatingData 0
    ${EndIf}
  ${EndIf}
  Call RefreshSpace
FunctionEnd

; A folder picker returns a parent or the intended leaf. Text fields,
; registry entries and silent-install arguments always contain final paths.
Function ApplyFolder
  Pop $2 ; destination edit control
  Pop $0 ; SelectFolderDialog result
  ${If} $0 == error
  ${OrIf} $0 == ""
    Return
  ${EndIf}
  ${Do}
    StrCpy $1 "$0" 1 -1
    ${If} $1 != "\"
      ${ExitDo}
    ${EndIf}
    StrCpy $0 "$0" -1
  ${Loop}
  ${GetFileName} "$0" $1
  ${If} $2 == $ProgramField
    ${If} $1 != "PANGEA"
      StrCpy $0 "$0\PANGEA"
    ${EndIf}
    ${NSD_SetText} $ProgramField "$0"
  ${Else}
    ; Retained workbenches may have custom names (see validateInstall).
    ${If} $1 != "PANGEA-Data"
    ${AndIfNot} ${FileExists} "$0\manager.lock"
      StrCpy $0 "$0\PANGEA-Data"
    ${EndIf}
    StrCpy $FollowProgram 0
    ${NSD_SetText} $DataField "$0"
  ${EndIf}
FunctionEnd
