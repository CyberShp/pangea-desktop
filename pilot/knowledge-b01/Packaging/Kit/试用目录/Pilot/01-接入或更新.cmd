@echo off
setlocal
chcp 65001 >nul
set "NODE=%~dp0..\TeamDesktop\resources\app\node_modules\node\bin\node.exe"
if not exist "%NODE%" set "NODE=node.exe"
set "NODE_OPTIONS="
"%NODE%" "%~dp0enroll.mjs" --guided
if errorlevel 1 (
  echo 请核对 Node 环境、成员配置和服务连接。首次使用请先接入。
  pause
  exit /b 1
)
pause
exit /b 0
