@echo off
rem One-shot "npm install" for the GUI on China / restricted networks (Windows).
rem
rem Plain "npm install" usually hangs in electron's postinstall, which downloads
rem the electron binary from GitHub (ETIMEDOUT). This script:
rem   1. points the npm registry at npmmirror (writes gui\.npmrc, gitignored)
rem   2. installs deps with ELECTRON_SKIP_BINARY_DOWNLOAD=1 (no postinstall hang)
rem   3. downloads the electron binary from cdn.npmmirror.com and unpacks it
rem   4. verifies electron + esbuild, then runs "npm run build"
rem
rem Usage: install_cn.bat   (from anywhere; it cds into its own directory)
setlocal
set "NPM_REGISTRY=https://registry.npmmirror.com"
set "ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron"
set "ESBUILD_MIRROR=https://npmmirror.com/mirrors/esbuild"

cd /d "%~dp0"
echo ==^> workdir: %CD%

rem 1) registry only; do NOT set electron_mirror in .npmrc (npm 11 warns
rem    "Unknown project config" and the value overrides the working mirror)
call npm config set registry %NPM_REGISTRY% --location=project
if errorlevel 1 exit /b 1

rem esbuild binary via the China mirror (env var is the supported way)
set "npm_config_esbuild_binary_host=%ESBUILD_MIRROR%"

rem 2) clean
echo ==^> cleaning node_modules / package-lock.json
if exist node_modules rmdir /s /q node_modules
if exist package-lock.json del /q package-lock.json
call npm cache verify >nul 2>&1

rem 3) install deps, skip the electron binary download (no postinstall hang)
echo ==^> installing deps, electron binary download skipped
set "ELECTRON_SKIP_BINARY_DOWNLOAD=1"
call npm install --registry=%NPM_REGISTRY% --no-audit --no-fund --foreground-scripts
if errorlevel 1 exit /b 1

rem 4) fetch the electron binary from cdn.npmmirror.com
for /f "delims=" %%v in ('node -p "require('./node_modules/electron/package.json').version"') do set "ELECTRON_VERSION=%%v"
echo ==^> electron version: %ELECTRON_VERSION%
if not exist "node_modules\electron\dist\electron.exe" goto :dl_electron
echo ==^> electron binary already present, skipping download
goto :verify_electron

:dl_electron
echo ==^> downloading electron binary from %ELECTRON_MIRROR%
set "TMP_ZIP=%TEMP%\electron-v%ELECTRON_VERSION%-win32-x64.zip"
powershell -NoProfile -Command "Invoke-WebRequest -Uri '%ELECTRON_MIRROR%/v%ELECTRON_VERSION%/electron-v%ELECTRON_VERSION%-win32-x64.zip' -OutFile '%TMP_ZIP%'"
if errorlevel 1 goto :dl_fail
if not exist "node_modules\electron\dist" mkdir "node_modules\electron\dist"
powershell -NoProfile -Command "Expand-Archive -LiteralPath '%TMP_ZIP%' -DestinationPath 'node_modules\electron\dist' -Force"
if errorlevel 1 goto :dl_fail
rem path.txt must be exactly "electron" with no trailing newline
powershell -NoProfile -Command "[IO.File]::WriteAllText('node_modules\electron\path.txt','electron')"
del /q "%TMP_ZIP%" 2>nul
goto :verify_electron

:dl_fail
echo !! electron binary download failed, check the network and re-run
exit /b 1

:verify_electron
echo ==^> verifying electron
node -e "console.log(require('electron'))"
if errorlevel 1 exit /b 1

rem 5) make sure esbuild is usable
npx --no-install esbuild --version >nul 2>&1
if not errorlevel 1 goto :build
echo ==^> esbuild binary missing, installing platform package
call npm install --save-dev @esbuild/win32-x64 --registry=%NPM_REGISTRY% --no-audit --no-fund
if errorlevel 1 exit /b 1

:build

rem 6) build
echo ==^> npm run build
call npm run build
if errorlevel 1 exit /b 1

echo ==^> done
endlocal
exit /b 0
