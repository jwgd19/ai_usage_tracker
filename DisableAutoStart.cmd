@echo off
setlocal
cd /d "%~dp0"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "if (Get-ScheduledTask -TaskName 'AIUsageTrackerBridge' -ErrorAction SilentlyContinue) {" ^
  "  Stop-ScheduledTask -TaskName 'AIUsageTrackerBridge' -ErrorAction SilentlyContinue;" ^
  "  Unregister-ScheduledTask -TaskName 'AIUsageTrackerBridge' -Confirm:$false;" ^
  "  Write-Output '[AutoStart] Removed AIUsageTrackerBridge scheduled task.';" ^
  "} else {" ^
  "  Write-Output '[AutoStart] AIUsageTrackerBridge task was not registered.';" ^
  "}"

if exist "%~dp0bridge.pid" (
  set /p BRIDGE_PID=<"%~dp0bridge.pid"
  taskkill /PID %BRIDGE_PID% /F >nul 2>&1
  del /q "%~dp0bridge.pid" >nul 2>&1
)

echo.
pause
endlocal
