; React Portal Forge: our additions to electron-builder's NSIS installer, pulled in through the `nsis.include` build
; option. The macros named custom* are hooks the template inserts when they are defined.

; The deep-link scheme this copy registers: the build stages this file with FORGE_SCHEME defined first (rpforge for the
; official app, rpforge-dev for the dev copy; scripts/build-desktop-artifact.ts installerInclude).
!ifndef FORGE_SCHEME
  !define FORGE_SCHEME "rpforge"
!endif

; electron-updater's download folder under %LOCALAPPDATA% (app-update.yml updaterCacheDirName), staged the same way.
!ifndef FORGE_UPDATER_DIR
  !define FORGE_UPDATER_DIR "react-portal-forge-updater"
!endif

!ifndef BUILD_UNINSTALLER
  ; 1 once the installer found the app running (and is about to close it); read again in customInstall.
  Var forgeClosedRunningApp
!endif

; Where an update runs the previous version's uninstaller (that version's own signed "Uninstall <product>.exe", copied
; out because its install folder is replaced). The stock template copies it to "old-uninstaller.exe" in %TEMP%, and
; antivirus tools flag an unknown-looking exe started from there on every update. A plain name in the app's own updater
; folder (where electron-updater already keeps the downloaded installer) is recognizable and takes one exclusion.
; The installer is per-user, so the path is the signed-in user's %LOCALAPPDATA%, whatever the shell context is.
!macro forgeOldUninstallerPath VAR
  SetShellVarContext current
  StrCpy ${VAR} "$LOCALAPPDATA\${FORGE_UPDATER_DIR}\${PRODUCT_NAME} Uninstaller (previous version).exe"
  ${If} $installMode == "all"
    SetShellVarContext all
  ${EndIf}
!macroend

; Our hook in the template's uninstallOldVersion (patches/app-builder-lib@26.16.1.patch adds the insert point; the
; stock template hardcodes $PLUGINSDIR\old-uninstaller.exe). It sets the path the old uninstaller is copied to and run
; from; customInstall deletes the copy once the update is in place.
!macro customOldUninstallerPath VAR
  !insertmacro forgeOldUninstallerPath ${VAR}
!macroend

; Our hook in the template's "is the app running" check (patches/app-builder-lib@26.16.1.patch adds the insert point;
; the stock template has none). It runs after a running copy was found and before the installer closes it. The
; uninstaller has the same check; it has nothing to remember.
!macro customOnAppRunning
  !ifndef BUILD_UNINSTALLER
    StrCpy $forgeClosedRunningApp 1
  !endif
!macroend

!macro customInstall
  ; Windows groups taskbar pins and notifications by the Start menu shortcut's app id (com.turboforge.rpf). The
  ; template creates the shortcut only on a fresh install; an update keeps whatever is there, so a shortcut the user
  ; deleted would stay gone. Make sure it exists, then stamp the app id on it.
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "" "" "" "" "${APP_DESCRIPTION}"
    ${EndIf}
    ClearErrors
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  !endif

  ; The previous version's uninstaller has run (customOldUninstallerPath): remove the copy. A failed update leaves it
  ; for the next one to overwrite.
  !insertmacro forgeOldUninstallerPath $0
  Delete "$0"

  ; After a silent install the template starts the app only when --force-run was passed. The in-app updater passes it;
  ; a package manager (WinGet) upgrading in the background doesn't, so the app it closed would stay closed. Start it
  ; again in that one case, as the signed-in user (the installer may run elevated).
  ${If} ${Silent}
    ${If} $forgeClosedRunningApp == 1
      ${IfNot} ${isForceRun}
        HideWindow
        ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" ""
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

; The app registers its scheme (FORGE_SCHEME: rpforge://, or rpforge-dev:// for the dev copy) for the current user on
; start (app.setAsDefaultProtocolClient writes HKCU\Software\Classes\<scheme>, command `"<exe>" "%1"`). A real uninstall removes it, so the scheme doesn't point at
; a deleted exe; an update also runs the old uninstaller, and then the key stays. A later install registers it again
; on first start. Only this install's registration is removed: another copy of the app (the main install while a
; test copy is uninstalled, or the other way round) may own the scheme, and its links must keep working.
; (NSIS string comparison ignores case, as Windows paths do.)
!macro customUnInstall
  ${IfNot} ${isUpdated}
    ReadRegStr $0 HKCU "Software\Classes\${FORGE_SCHEME}\shell\open\command" ""
    ${If} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
      DeleteRegKey HKCU "Software\Classes\${FORGE_SCHEME}"
    ${EndIf}
  ${EndIf}
!macroend
