@echo off
setlocal
title CI Autopilot — Standalone Agent
echo ======================================================
echo CI Autopilot Standalone Agent
echo ======================================================
where node >nul 2>nul || (echo ERROR: Install Node.js 20+ first. & pause & exit /b 1)
where gh >nul 2>nul && gh auth status >nul 2>nul || (
  echo GitHub CLI not logged in. Starting private-repo login...
  gh auth login
)
echo Starting CI Autopilot 24/7 monitor...
node ci-autopilot-agent.mjs --daemon
pause
