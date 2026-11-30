; React Portal Forge: additions to electron-builder's NSIS template (included through nsis.include), after the
; reference app's installer.nsh. customAppRunningMessages is a hook the reference app's patch to app-builder-lib adds to
; the template's "app is running" check (patches/app-builder-lib@26.16.1.patch, applied through bun's
; patchedDependencies): it runs when the app is found running, before the installer closes it.

!ifndef BUILD_UNINSTALLER
  Var forgeAppWasRunning
!endif

; The app was running when the installer started. The reference app also renames the messages after the branding of
; the copy that runs (its Alpha/Beta/Nightly builds share an install folder); Forge has one product name, so the
; template's messages already name it.
!macro customAppRunningMessages
  !ifndef BUILD_UNINSTALLER
    StrCpy $forgeAppWasRunning 1
  !endif
!macroend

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

  ; The template relaunches after a silent install only with --force-run (which the in-app updater passes); a silent
  ; install from a package manager (WinGet) doesn't, so start the app again here when it was running.
  ${If} ${Silent}
  ${AndIfNot} ${isForceRun}
  ${AndIf} $forgeAppWasRunning == 1
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" ""
  ${EndIf}
!macroend

; The app registers rpforge:// for the current user when it starts (app.setAsDefaultProtocolClient writes
; HKCU\Software\Classes\rpforge). Remove it with the app, so the link doesn't point at a missing exe; a later
; install registers it again on first start. An update runs the old uninstaller too: the key stays then.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\rpforge"
  ${endIf}
!macroend
