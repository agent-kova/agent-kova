@echo off
setlocal
cd /d "%~dp0"
set "ELECTRON_RUN_AS_NODE="
where node >nul 2>nul || (echo ERROR: Install Node.js 20+ first. & pause & exit /b 1)
if not exist "node_modules\electron\dist\electron.exe" (
  echo Installing Electron runtime...
  call npm install --no-audit --no-fund
  if not exist "node_modules\electron\dist\electron.exe" (
    node node_modules\electron\install.js
  )
)
start "" "node_modules\electron\dist\electron.exe" .
