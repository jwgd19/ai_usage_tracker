@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [Error] Node.js 24+ not found in PATH.
  pause
  exit /b 1
)

for /f "usebackq delims=" %%N in (`where node`) do (
  set "NODE_EXE=%%N"
  goto :found_node
)
:found_node

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$taskName = 'AIUsageTrackerBridge';" ^
  "$workDir = '%~dp0'.TrimEnd('\');" ^
  "$nodeExe = '%NODE_EXE%';" ^
  "$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless \"' + $nodeExe + '\" src\cli.mjs bridge') -WorkingDirectory $workDir;" ^
  "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME;" ^
  "$trigger.Delay = 'PT25S';" ^
  "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1);" ^
  "Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null;" ^
  "Start-ScheduledTask -TaskName $taskName;"

if errorlevel 1 (
  echo [Error] Failed to register auto-start task.
  pause
  exit /b 1
)

timeout /t 2 /nobreak >nul
echo [AutoStart] Enabled silent user-level auto-start (AIUsageTrackerBridge, 25s logon delay, battery-friendly).
node "%~dp0src\cli.mjs" status
echo.
pause
endlocal
