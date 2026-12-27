@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "NODE_OPTIONS="
set "NODE_PATH="
set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0" || exit /b 1
"%~dp0Tools\node.exe" "%~dp0Tools\start.mjs" seat
if errorlevel 1 (
  echo PANGEA B01 - check failed. See 00-*.html and verify the original ZIP.
  pause
  exit /b 1
)
pause
exit /b 0
