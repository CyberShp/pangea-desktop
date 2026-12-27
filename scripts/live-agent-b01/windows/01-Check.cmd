@echo off
setlocal EnableExtensions DisableDelayedExpansion
title PANGEA B01 isolated QA
set "NODE_OPTIONS="
set "NODE_PATH="
set "NODE_COMPILE_CACHE="
set "NODE_V8_COVERAGE="
set "NODE_EXTRA_CA_CERTS="
set "ELECTRON_RUN_AS_NODE="
set "ELECTRON_NO_ASAR="
set "B01ROOT=%~dp0"
cd /d "%B01ROOT%" || goto :fail
if not exist "%B01ROOT%win-unpacked\resources\app\node_modules\node\bin\node.exe" goto :fail
"%B01ROOT%win-unpacked\resources\app\node_modules\node\bin\node.exe" "%B01ROOT%qa\launch.mjs" check
if errorlevel 1 goto :fail
pause
exit /b 0
:fail
echo [STOP] B01 could not start. Check the error above and the extraction path.
pause
exit /b 1
