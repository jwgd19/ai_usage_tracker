@echo off
setlocal
cd /d "%~dp0"

if not exist "%~dp0bridge.pid" (
  echo [Bridge] No bridge.pid found. Bridge may already be stopped.
  pause
  exit /b 0
)

set /p BRIDGE_PID=<"%~dp0bridge.pid"
taskkill /PID %BRIDGE_PID% /F >nul 2>&1
del /q "%~dp0bridge.pid" >nul 2>&1
echo [Bridge] Stopped bridge process (PID %BRIDGE_PID%).
pause
endlocal
