@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "NODE_OPTIONS="
set "NODE_PATH="
set "PATH=%~dp0Tools;%PATH%"
cd /d "%~dp0Kit" || exit /b 1
echo B01 - Admin console. Run the commands from the offline wizard here.
echo No service has been started.
"%SystemRoot%\System32\cmd.exe" /d /k
exit /b %errorlevel%
