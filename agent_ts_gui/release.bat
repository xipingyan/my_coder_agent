@echo off
rem Build the Windows NSIS installer for the Coder Agent GUI.
rem Requirements: Node 20+ and a venv at backend\.venv
rem   (PyInstaller is a build-time tool; it is auto-installed below if missing,
rem    same as release.sh)
rem Run from an ELEVATED (administrator) prompt: electron-builder unpacks its
rem winCodeSign tooling with 7-Zip, which creates symbolic links that a normal
rem user cannot make ("Cannot create symbolic link : A required privilege is
rem not held by the client"). Alternatively enable Windows Developer Mode.
setlocal
cd /d "%~dp0"

rem node/npm may not be on PATH in every shell; add the known install dir
where npm.exe >nul 2^>^&1
if errorlevel 1 set "PATH=C:\Users\emily\nodejs;%PATH%"

rem ---- network detection -----------------------------------------------------
rem On CN networks the default download hosts (registry.npmjs.org, github.com,
rem pypi.org) are usually unreachable and the build HANGS on the first download
rem (electron / electron-builder binaries, npm packages, pip). Detect that and
rem switch to mirrors automatically. Manual override: set FORCE_CN_MIRROR=1
rem NOTE: no multi-line if (...) blocks here - cmd mis-parses them ("此时不应有 :").
rem Label/goto style, per the windows-linux-scripts skill.
if defined FORCE_CN_MIRROR goto :cn_forced
set "USE_CN_MIRROR=0"
curl -fsS -m 5 -o nul https://registry.npmjs.org
if errorlevel 1 set "USE_CN_MIRROR=1"
curl -fsS -m 5 -o nul https://github.com
if errorlevel 1 set "USE_CN_MIRROR=1"
goto :mirror_done
:cn_forced
set "USE_CN_MIRROR=%FORCE_CN_MIRROR%"
:mirror_done
if "%USE_CN_MIRROR%"=="1" goto :use_mirror
echo ==^> default network: using official download sources
set "PIP_MIRROR="
goto :mirror_set
:use_mirror
echo ==^> CN network detected (or forced): using mirrors
echo     npm registry: https://registry.npmmirror.com
echo     electron / electron-builder binaries: npmmirror.com
echo     pip: aliyun mirror
set "npm_config_registry=https://registry.npmmirror.com"
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
set "PIP_MIRROR=-i https://mirrors.aliyun.com/pypi/simple/"
:mirror_set

rem electron-builder unpacks winCodeSign with 7-Zip, which creates symbolic
rem links - that needs an elevated prompt or Windows Developer Mode. Fail fast
rem (before the ~111 MB electron download) with a clear message if we lack it.
del "%TEMP%\cb-symlink-ok" 2>nul
powershell -NoProfile -Command "try { $l = New-Item -ItemType SymbolicLink -Path $env:TEMP\cb-symlink-test -Target C:\; Remove-Item $l.FullName -Force; Set-Content -Path $env:TEMP\cb-symlink-ok -Value 1 } catch {}" 2>nul
if exist "%TEMP%\cb-symlink-ok" goto :admin_ok
net session >nul 2>nul
if errorlevel 1 goto :need_admin
rem clear the winCodeSign cache: a half-extracted dir from a previous failed
rem run (symlink error) makes electron-builder retry forever
if exist "%LOCALAPPDATA%\electron-builder\Cache\winCodeSign" rmdir /s /q "%LOCALAPPDATA%\electron-builder\Cache\winCodeSign"
goto :admin_ok
:need_admin
echo [release] this prompt is NOT elevated - electron-builder cannot unpack
echo [release] winCodeSign (it needs symbolic-link rights).
echo [release] re-launching release.bat elevated (a UAC prompt will appear)...
powershell -NoProfile -Command "Start-Process -FilePath '%~dp0release.bat' -Verb RunAs"
if not errorlevel 1 goto :elev_ok
echo [release] auto-elevation failed. Re-run release.bat from an ADMIN cmd prompt
echo [release] or enable Windows Developer Mode (Settings - Privacy - For developers)
exit /b 1
:elev_ok
echo [release] the elevated window is now running the release - keep it open.
pause
exit /b 0
:admin_ok

echo ==^> building backend standalone executable
rem PyInstaller is a build-time tool, not a runtime dependency, so it may be
rem missing from a freshly created venv - install it automatically (as release.sh does).
backend\.venv\Scripts\python -m PyInstaller --version >nul 2^>^&1
if errorlevel 1 (
  echo PyInstaller not found in backend\.venv, installing...
  rem PIP_MIRROR is empty on non-CN networks, aliyun mirror on CN
  backend\.venv\Scripts\python -m pip install %PIP_MIRROR% pyinstaller
  if errorlevel 1 exit /b 1
)
backend\.venv\Scripts\python backend\build_standalone.py gui\build-resources\backend
if errorlevel 1 exit /b 1

echo ==^> building GUI (electron-builder)
cd gui
call npm run dist:win
if errorlevel 1 exit /b 1

echo ==^> collecting server artifact
cd ..
for /f "delims=" %%v in ('node -p "require('./gui/package.json').version"') do set VER=%%v
rem unpacked runnable binary (release\coder-agent-<ver>-win)
if exist "release\coder-agent-%VER%-win" rmdir /s /q "release\coder-agent-%VER%-win"
move "release\win-unpacked" "release\coder-agent-%VER%-win" >nul
copy gui\build-resources\backend\coder-agent-server.exe "release\coder-agent-server-%VER%.win.exe"
rem server launcher (no version in name): background start, idempotent, supports "stop"
call :write_server_bat > "release\coder-agent-server.bat"
rem plain-name launcher so customers can just double-click "coder-agent"
call :write_client_bat > "release\coder-agent.bat"
rem systemd unit for the Linux server machine (GUI on Windows + server on Linux)
copy /y coder-agent-server.service "release\coder-agent-server.service" >nul
rem usage guide for the end user
copy /y guide_release.txt "release\guide.txt" >nul

echo ==^> done, artifacts in release\
dir release
exit /b 0

:write_server_bat
echo @echo off
echo rem Coder Agent server launcher (Windows, background).
echo rem Usage:
echo rem   coder-agent-server.bat [start] [port] [token]   start in background (default)
echo rem   coder-agent-server.bat stop                     stop the running server
echo rem then in the GUI: Settings ^> Connection ^> mode "remote", host, port, token.
echo setlocal
echo cd /d "%%~dp0"
echo set BIN=coder-agent-server-%VER%.win.exe
echo set PIDFILE=coder-agent-server.pid
echo if "%%1"=="" goto start
echo if "%%1"=="stop" goto stop
echo if "%%1"=="start" goto start
echo usage: coder-agent-server.bat [start [port] [token] ^| stop]
echo exit /b 1
echo :stop
echo if exist "%%PIDFILE%%" (
echo   for /f "usebackq delims=" %%p in ("%%PIDFILE%%") do set PID=%%p
echo   tasklist /FI "PID eq %%PID%%" 2^>nul ^| findstr /I "%%BIN%%" ^>nul
echo   if not errorlevel 1 (
echo     taskkill /F /PID %%PID%% ^>nul
echo     del "%%PIDFILE%%"
echo     echo coder-agent-server stopped
echo     exit /b 0
echo   )
echo )
echo del "%%PIDFILE%%" 2^>nul
echo coder-agent-server not running
echo exit /b 0
echo :start
echo if exist "%%PIDFILE%%" (
echo   for /f "usebackq delims=" %%p in ("%%PIDFILE%%") do set PID=%%p
echo   tasklist /FI "PID eq %%PID%%" 2^>nul ^| findstr /I "%%BIN%%" ^>nul
echo   if not errorlevel 1 (
echo     echo coder-agent-server already running (pid %%PID%%); one server per machine, use "stop" first 1^>^&2
echo     exit /b 1
echo   )
echo )
echo set PORT=%%2
echo if "%%PORT%%"=="" set PORT=8931
echo rem port already held (e.g. pidfile was lost): refuse to start a second server
echo powershell -NoProfile -Command "if (-not (Test-NetConnection -ComputerName 127.0.0.1 -Port %%PORT%% -InformationLevel Quiet)) { exit 0 }; exit 1" ^>nul
echo if not errorlevel 1 (
echo   echo port %%PORT%% is already in use - another server (or program) is holding it. 1^>^&2
echo   echo run "coder-agent-server.bat stop" first, or start on another port: coder-agent-server.bat start %%PORT%%1 1^>^&2
echo   exit /b 1
echo )
echo set TOKEN=%%3
echo if "%%TOKEN%%"=="" if exist "%%~dp0coder-agent-server.token" (
echo   set /p TOKEN=^<"%%~dp0coder-agent-server.token"
echo )
echo if "%%TOKEN%%"=="" (
echo   for /f %%t in ('powershell -NoProfile -Command "('{0:x16}' -f (Get-Random))"') do set TOKEN=%%t
echo   echo %%TOKEN%%^>"%%~dp0coder-agent-server.token"
echo   echo generated a new token (saved to %%~dp0coder-agent-server.token)
echo )
echo set ARGS=--host 0.0.0.0 --port %%PORT%% --token %%TOKEN%%
echo for /f "tokens=2 delims=:" %%p in ('wmic process call create "%%~dp0%%BIN%% %%ARGS%%" ^| findstr "ProcessId "') do (
echo   echo %%p^>%%PIDFILE%%
echo   echo coder-agent-server started (pid %%p)
echo )
exit /b 0

:write_client_bat
echo @echo off
echo start "" "%%~dp0coder-agent-%VER%-win\coder-agent.exe"
exit /b 0
