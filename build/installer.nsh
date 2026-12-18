; Content Engine NSIS reliability fixes.
; The stock update uninstaller moves files one by one into $PLUGINSDIR. On this
; workstation that handoff fails and leaves the old installation untouched.
; Move the whole old directory on its own volume instead, without deleting a
; pre-existing path or partially removing files when the directory is busy.

!macro ContentEngineRemoveInstallDirectory
  SetOutPath $TEMP
  System::Call 'kernel32::GetTickCount() i .R0'
  StrCpy $R1 "$INSTDIR.content-engine-old-$R0"
  Rename "$INSTDIR" "$R1"
  ${if} ${Errors}
    SetErrorLevel 2
    Quit
  ${endif}
  RMDir /r "$R1"
!macroend

!macro ContentEngineLegacyUninstallFallback ROOT_KEY
  ${if} $R0 != 0
    !insertmacro ContentEngineRemoveInstallDirectory
    StrCpy $R0 0
    ClearErrors
  ${endif}
!macroend

!macro customUnInstallCheck
  !insertmacro ContentEngineLegacyUninstallFallback SHELL_CONTEXT
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro ContentEngineLegacyUninstallFallback HKEY_CURRENT_USER
!macroend

!macro customRemoveFiles
  ${if} ${isUpdated}
    !insertmacro ContentEngineRemoveInstallDirectory
  ${else}
    SetOutPath $TEMP
    RMDir /r $INSTDIR
  ${endif}
!macroend
