@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [Error] Node.js 24+ not found in PATH.
  pause
  exit /b 1
)

node "%~dp0src\cli.mjs" report
if errorlevel 1 (
  echo.
  echo [Error] Failed to generate report.
  pause
  exit /b 1
)
endlocal
