@echo off
setlocal enabledelayedexpansion
title Pi Agent WebUI
rem A second agent (INSTANCE=N, started by the instance switcher) gets its own
rem pi home and port. The bridge route passes the PI_* paths explicitly and
rem seeds shared config; these defaults cover manual launches too.
if defined INSTANCE (
  if not defined PI_CODING_AGENT_DIR set "PI_CODING_AGENT_DIR=!USERPROFILE!\.pi\webui-instances\!INSTANCE!\.pi\agent"
  if not defined PI_AGENT_DIR set "PI_AGENT_DIR=!PI_CODING_AGENT_DIR!"
  if not defined PI_CODING_AGENT_SESSION_DIR set "PI_CODING_AGENT_SESSION_DIR=!PI_CODING_AGENT_DIR!\sessions"
  if not defined PI_SESSION_DIR set "PI_SESSION_DIR=!PI_CODING_AGENT_SESSION_DIR!"
  if not defined PORT set "PORT=!PI_WEBUI_PORT!"
)
rem Pi Agent WebUI launcher.
rem
rem On first run the WebUI asks once where the pi agent lives (this machine or
rem a Docker container) and saves the choice to bridge\agent-source.txt. Later
rem launches reuse it; change it in Settings -> Pi.

cd /d "%~dp0bridge"
rem The agent's working directory is the repo root (not bridge\), since that is
rem the project the WebUI is meant to work on. %%~fI drops the trailing slash.
for %%I in ("%~dp0.") do set "ROOT=%%~fI"
node -e "const fs=require('fs'),path=require('path');const p=JSON.parse(fs.readFileSync('package.json','utf8'));const deps=Object.assign({},p.dependencies,p.devDependencies);for(const n of Object.keys(deps)){if(!fs.existsSync(path.join('node_modules',...n.split('/'),'package.json')))process.exit(1)}" >nul 2>nul
if errorlevel 1 (
  echo Installing bridge dependencies...
  call npm install --no-fund --no-audit
)
pushd "%~dp0"
node -e "const fs=require('fs'),path=require('path');const p=JSON.parse(fs.readFileSync('package.json','utf8'));const deps=Object.assign({},p.dependencies,p.devDependencies);for(const n of Object.keys(deps)){if(!fs.existsSync(path.join('node_modules',...n.split('/'),'package.json')))process.exit(1)}" >nul 2>nul
if errorlevel 1 (
  echo Installing build dependencies...
  call npm install --no-fund --no-audit
)
echo Building the WebUI...
call npm run build:web
if errorlevel 1 (
  echo The web build failed.
  popd
  pause
  exit /b 1
)
call npm run build:bridge
if errorlevel 1 (
  echo The bridge build failed.
  popd
  pause
  exit /b 1
)
popd

set "SOURCE_FILE=%~dp0bridge\agent-source.txt"
set "SOURCE="
set "CONTAINER="

rem -- an explicit argument wins, exactly as in start-webui.sh (the instance
rem    route passes "native" so a second bridge never stops at this prompt) --
if /i "%~1"=="native" (
  set "SOURCE=native"
  goto :native
)
if /i "%~1"=="docker" (
  set "SOURCE=docker"
  set "CONTAINER=%~2"
  goto :docker
)

rem -- reuse a saved choice if one exists; a fresh install is not prompted here --
if exist "%SOURCE_FILE%" (
  for /f "usebackq tokens=1,* delims==" %%A in ("%SOURCE_FILE%") do (
    if /i "%%A"=="source" set "SOURCE=%%B"
    if /i "%%A"=="container" set "CONTAINER=%%B"
  )
)
if /i "!SOURCE!"=="native" goto :native
if /i "!SOURCE!"=="docker" if not "!CONTAINER!"=="" goto :docker

rem -- no saved choice yet: the bridge starts on the native default and the
rem    first-run WebUI setup asks once and saves bridge\agent-source.txt --
set "SOURCE="
set "CONTAINER="
goto :launch

:docker
:native
if /i "!SOURCE!"=="native" (
  if not defined PI_COMMAND (
    where pi >nul 2>nul
    if errorlevel 1 (
      echo ERROR: "pi" was not found on PATH.
      echo        Install it with: npm install -g @earendil-works/pi-coding-agent
      pause
      exit /b 1
    )
    set "PI_COMMAND=pi --mode rpc"
  )
  if not defined PI_SESSION_DIR set "PI_SESSION_DIR=!USERPROFILE!\.pi\agent\sessions"
) else if /i "!SOURCE!"=="docker" (
  if not defined CONTAINER (
    echo ERROR: a Docker container name is required.
    pause
    exit /b 1
  )
  docker start "!CONTAINER!" >nul 2>nul
  set "PI_COMMAND=docker exec -i !CONTAINER! pi --mode rpc"
  set "PI_SESSION_DIR=docker:!CONTAINER!:/root/.pi/agent/sessions"
)

:launch
rem The instance route passes PI_WEBUI_PORT for the second agent; this used to
rem stay hardcoded at 3080, so it found the first WebUI, asked to stop it, and
rem never started the instance (issue #119).
if defined PI_WEBUI_PORT set "PORT=%PI_WEBUI_PORT%"
if not defined PORT set "PORT=3080"
rem LAN access is configured in bridge\lan.json ("lan": true) - the bridge
rem reads it on start and prints the LAN address when it is enabled.

rem -- if an older bridge is still holding the port, offer to stop it --
set "OLD_PID="
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /r /c:"LISTENING" ^| findstr /r /c:":!PORT! "') do set "OLD_PID=%%P"
if defined OLD_PID (
  echo.
  echo  A previous Pi Agent WebUI is still listening on port !PORT! ^(PID !OLD_PID!^).
  rem When the bridge starts this for another instance it hands us a closed
  rem stdin, so "choice" can only ever answer 255 and "pause" can only ever
  rem hang or return at once: the window closed and no instance came up, with
  rem nothing in the log saying why. Nobody is there to answer, so say so and
  rem stop instead of pretending to have asked.
  if "!PI_WEBUI_NONINTERACTIVE!"=="1" (
    echo  Started by another instance: not asking, and not stopping it.
    echo  Free port !PORT! or pick a different instance, then start again.
    exit /b 1
  )
  choice /c yn /n /m "Stop it and start a fresh one? [y/n]: "
  rem Only an explicit "y" stops it: choice returns 255 when there is no input
  rem (a script launching this with a redirected stdin, say), which must not be
  rem read as permission to kill a bridge that may be in the middle of a turn.
  if not "!errorlevel!"=="1" (
    echo  Leaving the running WebUI alone.
    pause
    exit /b 0
  )
  taskkill /PID !OLD_PID! /T /F >nul 2>nul
  echo  Stopped PID !OLD_PID!.
  timeout /t 1 >nul
)

echo.
echo Pi Agent WebUI starting on http://localhost:3080
endlocal & (
  set "PI_COMMAND=%PI_COMMAND%"
  set "PI_SESSION_DIR=%PI_SESSION_DIR%"
  set "PI_CODING_AGENT_DIR=%PI_CODING_AGENT_DIR%"
  set "PI_AGENT_DIR=%PI_AGENT_DIR%"
  set "PI_CODING_AGENT_SESSION_DIR=%PI_CODING_AGENT_SESSION_DIR%"
  set "PI_WEBUI_SETTINGS=%PI_WEBUI_SETTINGS%"
  set "PI_WEBUI_LAST_SESSION=%PI_WEBUI_LAST_SESSION%"
  set "PORT=%PORT%"
  set "WORKSPACE_DIR=%ROOT%"
)
echo.
echo  Pi Agent WebUI is running at  http://localhost:%PORT%
echo  agent workspace : %WORKSPACE_DIR%
echo.
echo  To STOP it: press Ctrl+C in this window, or close this window.
echo  (stopping also kills the pi agent + whisper server - nothing is left running)
echo.
node "%~dp0bridge\server.js"
echo.
echo  Pi Agent WebUI stopped.
timeout /t 2 >nul
pause
