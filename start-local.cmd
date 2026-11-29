@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 22.16 or newer is required.
  pause
  exit /b 1
)
echo Open http://127.0.0.1:8793/ in a browser.
call npm start
pause
