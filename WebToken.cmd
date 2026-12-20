@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [Error] Node.js 24+ not found in PATH.
  pause
  exit /b 1
)

for /f "usebackq delims=" %%T in (`node "%~dp0src\cli.mjs" token`) do (
  echo|set /p="%%T"|clip
)

echo [WebToken] Bridge Bearer token copied to clipboard!
echo Paste it into the AI Usage Tracker Sync Chrome extension popup.
echo (Token is stored locally in bridge.token and ignored by Git.)
echo.
pause
endlocal
