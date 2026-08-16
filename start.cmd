@echo off
rem workbuddy-dsh-plugin launcher - starts the auto manager (hidden, self-healing)
cd /d "%~dp0"
where node >nul 2>nul || (echo [ERR] node not found - install Node.js 18+ first & pause & exit /b 1)
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath node -ArgumentList 'manager.mjs' -WorkingDirectory '%~dp0' -WindowStyle Hidden"
echo WorkBuddy bridge manager started (hidden, watchdog on).
echo Current port: see bridge\port.txt after a few seconds.
timeout /t 3 >nul
