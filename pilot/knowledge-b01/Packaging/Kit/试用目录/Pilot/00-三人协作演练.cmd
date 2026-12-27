@echo off
setlocal
chcp 65001 >nul
set "NODE=%~dp0..\TeamDesktop\resources\app\node_modules\node\bin\node.exe"
if not exist "%NODE%" set "NODE=node.exe"
set "NODE_OPTIONS="
"%NODE%" "%~dp0workbench.mjs" --demo
if errorlevel 1 (
  echo 请核对 Node 环境和组件包。演练无需个人证书。
  pause
  exit /b 1
)
exit /b 0
