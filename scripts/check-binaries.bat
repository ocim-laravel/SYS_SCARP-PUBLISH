@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0check-binaries.ps1" %*
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%
