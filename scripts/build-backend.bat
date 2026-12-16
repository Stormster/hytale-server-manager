
@echo off
setlocal

rem Stop any running backend (avoids "Access is denied" when exe is locked)
taskkill /F /IM server-manager-backend-x86_64-pc-windows-msvc.exe 2>nul
taskkill /F /IM server-manager-backend.exe 2>nul

where python >nul 2>&1
if %ERRORLEVEL%==0 (
    set PYTHON_CMD=python
) else (
    set PYTHON_CMD=py -3
)

echo ==^> Building backend with PyInstaller...
cd backend
%PYTHON_CMD% -m PyInstaller build.spec --noconfirm
set PYINSTALLER_EXIT=%ERRORLEVEL%
cd ..

if not %PYINSTALLER_EXIT%==0 (
    echo ERROR: PyInstaller exited with code %PYINSTALLER_EXIT%.
    echo Install deps for the same Python if needed: %PYTHON_CMD% -m pip install --require-hashes --only-binary :all: -r backend\requirements.txt -r backend\requirements-build.txt
    exit /b 1
)

if not exist "backend\dist\server-manager-backend.exe" (
    echo Exe not found immediately; waiting 3s in case of AV/filesystem delay...
    timeout /t 3 /nobreak >nul
)
if not exist "backend\dist\server-manager-backend.exe" (
    echo ERROR: Build failed - backend\dist\server-manager-backend.exe not found.
    echo PyInstaller reported success but the file is missing. Try running build:backend again.
    exit /b 1
)

if not exist "src-tauri\binaries" mkdir "src-tauri\binaries"
copy /Y "backend\dist\server-manager-backend.exe" "src-tauri\binaries\server-manager-backend-x86_64-pc-windows-msvc.exe"

rem Copy to src-tauri root for externalBin "server-manager-backend" (no path)
copy /Y "backend\dist\server-manager-backend.exe" "src-tauri\server-manager-backend-x86_64-pc-windows-msvc.exe"

rem Also copy next to exe for tauri dev
if exist "src-tauri\target\debug" (
    copy /Y "backend\dist\server-manager-backend.exe" "src-tauri\target\debug\server-manager-backend-x86_64-pc-windows-msvc.exe"
)

echo ==^> Backend sidecar copied to src-tauri\binaries\
echo ==^> Done! Run npm run tauri build to create the installer.
exit /b 0
