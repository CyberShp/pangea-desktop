@echo off
setlocal
set "TRIAL=%~dp0..\TeamDesktop"
set "CLIENT=%LOCALAPPDATA%\PANGEA-Team\connection.json"
set "NODE=%TRIAL%\resources\app\node_modules\node\bin\node.exe"
if not exist "%NODE%" (
  echo Missing TeamDesktop development trial beside this folder.
  pause
  exit /b 1
)
if not exist "%CLIENT%" (
  echo Missing personal connection.json in the PANGEA-Team folder under LocalAppData.
  pause
  exit /b 1
)
"%NODE%" "%~dp0station.mjs" open "%TRIAL%" "%CLIENT%"
if errorlevel 1 (
  echo Team connection or launch failed. No local fallback has been opened.
  pause
  exit /b 1
)
exit /b 0
