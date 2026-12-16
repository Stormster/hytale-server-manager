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
