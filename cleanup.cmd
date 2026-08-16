@echo off
rem workbuddy-dsh-plugin 一键清理：杀光所有残留的 manager/桥接 node 进程
echo [cleanup] Killing all workbuddy-plugin node processes...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*workbuddy-plugin*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host ('  killed PID ' + $_.ProcessId) }"
timeout /t 1 >nul
echo [cleanup] Done. Now double-click start.cmd ONCE.
pause
