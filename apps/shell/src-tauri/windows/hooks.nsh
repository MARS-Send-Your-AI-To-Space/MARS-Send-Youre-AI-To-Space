; The workbench ships without its workspace junctions; windows-junctions.ts
; recreates them in place and removes them before any installed file is touched.
!macro MARS_JUNCTIONS ARGS
  ${If} ${FileExists} "$INSTDIR\workbench\windows-junctions.ts"
  ${AndIf} ${FileExists} "$INSTDIR\workbench\bun.exe"
    nsExec::Exec '"$INSTDIR\workbench\bun.exe" --no-env-file "$INSTDIR\workbench\windows-junctions.ts" ${ARGS}'
    Pop $0
    ${If} $0 != "0"
      SetErrorLevel 1
      Abort "Could not update the bundled MARS workbench. Close MARS and try again."
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro MARS_JUNCTIONS "--remove"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro MARS_JUNCTIONS ""
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro MARS_JUNCTIONS "--remove"
!macroend
