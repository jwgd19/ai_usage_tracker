@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [Error] Node.js 24+ not found in PATH.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'conhost.exe' -ArgumentList '--headless','node','src\cli.mjs','bridge' -WorkingDirectory '%~dp0.' -WindowStyle Hidden"
timeout /t 1 /nobreak >nul
node "%~dp0src\cli.mjs" status
pause
endlocal
