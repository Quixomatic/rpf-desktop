; React Portal Forge: additions to electron-builder's NSIS template (included through nsis.include), after the
; reference app's installer.nsh. Its customAppRunningMessages hook and the silent-relaunch it feeds need a patch to
; electron-builder's template (the reference app patches app-builder-lib); the in-app updater passes --force-run, which
; relaunches without it, so both are left out.

!macro customInstall
  ; The Start menu shortcut carries the app id (com.turboforge.rpf), so taskbar pins and notifications group with
  ; the running app.
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif
!macroend

; The app registers rpforge:// for the current user when it starts (app.setAsDefaultProtocolClient writes
; HKCU\Software\Classes\rpforge). Remove it with the app, so the link doesn't point at a missing exe; a later
; install registers it again on first start. An update runs the old uninstaller too: the key stays then.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\rpforge"
  ${endIf}
!macroend
