; NSIS installer hooks for Hytale Server Manager (bundle.windows.nsis.installerHooks).
;
; The template's CheckIfAppIsRunning only covers the main exe. The backend sidecar
; (server-manager-backend.exe, a PyInstaller onefile: bootloader + child, same name)
; can outlive it, and a running exe stays locked, so the installer could not replace it.
;
; Order matters. Tauri inserts NSIS_HOOK_PREINSTALL *before* its own
; CheckIfAppIsRunning, so we run that check here first: the user sees the
; "stop your servers" prompt (windows/English.nsh) before anything is killed, and
; the app is gone before the sidecar is, so its supervisor cannot respawn it.
; The template's own check that follows is then a no-op.
;
; In-app updates already stop the sidecar before the installer starts
; (begin_shutdown in src-tauri/src/lib.rs); this is the safety net for manual
; installs and for a sidecar left behind by a crash.

!macro HSM_KILL_BACKEND_SIDECAR
  ; taskkill exit codes: 0 = killed, 128 = no such process. Anything else (for
  ; example "access denied" for another user's process) is logged and ignored:
  ; it must never block the install.
  nsExec::ExecToLog 'taskkill /F /IM server-manager-backend.exe'
  Pop $0
  ${If} $0 = 0
    DetailPrint "Stopped the running Hytale Server Manager backend."
    ; Give Windows a moment to release the file handles.
    Sleep 1000
  ${ElseIf} $0 = 128
    DetailPrint "No running Hytale Server Manager backend found."
  ${Else}
    DetailPrint "Could not stop server-manager-backend.exe (taskkill exit $0); continuing."
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro HSM_KILL_BACKEND_SIDECAR
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro HSM_KILL_BACKEND_SIDECAR
!macroend

; "Start with Windows" (tauri-plugin-autostart, via auto-launch) writes a value
; named after the product (package_info().name = productName, the same string as
; ${PRODUCTNAME}) to ...\CurrentVersion\Run, plus a matching value under
; ...\Explorer\StartupApproved\Run that Task Manager reads. It writes HKCU
; normally, but HKLM when the manager ran elevated. The template already removes
; the HKCU Run value; this also removes the rest (HKLM only when it points at
; this install), so an uninstalled manager is
; never started at login.
;
; Not in update mode (in-app updates pass /UPDATE): an update must keep the
; user's "Start with Windows" choice, exactly like the template's own delete.
; The registry view is already 64-bit here (the template's un.onInit runs
; SetContext), which is the view the 64-bit app wrote to. HKLM needs admin
; rights the uninstaller usually lacks; a failed delete (or a missing value)
; only sets the error flag, which is cleared, and never stops the uninstall.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
    ; HKLM is machine-wide: only remove it when it starts this install's exe
    ; (auto-launch writes "<exe>" --minimized). StartupApproved holds no command
    ; line, so it follows the Run value.
    Push $R0
    ReadRegStr $R0 HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
    StrCmp $R0 "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" --minimized" 0 +3
      DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
      DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
    Pop $R0
    ClearErrors
  ${EndIf}
!macroend
