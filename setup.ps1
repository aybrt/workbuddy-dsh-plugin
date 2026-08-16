#requires -Version 5.1
<#
 setup.ps1 - WorkBuddy(CodeBuddy Code) -> DeepSeek Harness plugin setup
 Steps:
   1. Stop any previous bridge process
   2. Generate model list + register provider "workbuddy" into DSH settings (install.mjs)
   3. Start bridge/server.js (OpenAI-compatible entry on 127.0.0.1:8096, reuses WorkBuddy login)
   4. Verify /health and /v1/models (must be > 0 models)
 Usage: powershell -ExecutionPolicy Bypass -File setup.ps1
#>
$ErrorActionPreference = 'Stop'
$PLUGIN_DIR = $PSScriptRoot
$BRIDGE = Join-Path $PLUGIN_DIR 'bridge\server.js'
$INSTALLER = Join-Path $PLUGIN_DIR 'install.mjs'
$LOG = Join-Path $PLUGIN_DIR 'bridge.log'
$PID_FILE = Join-Path $PLUGIN_DIR 'bridge.pid'

Write-Host '==== WorkBuddy -> DSH plugin setup ====' -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'node not found. Install Node.js >= 18 first.' }

Write-Host '[0/4] Stopping previous bridge (if any)...'
# 1) 按 PID 文件杀（本脚本启动的桥接）
if (Test-Path $PID_FILE) {
    $old = (Get-Content $PID_FILE -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
    if ($old -and (Get-Process -Id $old -ErrorAction SilentlyContinue)) {
        Stop-Process -Id $old -Force -ErrorAction SilentlyContinue
        Write-Host "  stopped old bridge PID $old" -ForegroundColor Yellow
    }
    Remove-Item $PID_FILE -Force -ErrorAction SilentlyContinue
}
# 2) 按命令行杀 node 桥接进程（最可靠）
$procs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue
foreach ($p in $procs) {
    if ($p.CommandLine -like '*workbuddy*server.js*') {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "  killed bridge node PID $($p.ProcessId)" -ForegroundColor Yellow
    }
}
# 3) 按端口杀（兜底）
$listeners = netstat -ano | Select-String 'LISTENING' | Select-String ':8096'
foreach ($line in $listeners) {
    $tokens = $line.Line -split '\s+' | Where-Object { $_ }
    $pid2 = $tokens[$tokens.Count - 1]
    if ($pid2 -match '^\d+$') {
        Stop-Process -Id $pid2 -Force -ErrorAction SilentlyContinue
        Write-Host "  killed PID $pid2 holding :8096" -ForegroundColor Yellow
    }
}
Start-Sleep -Milliseconds 800
# 4) 校验端口已释放；未释放则报出占用者
$still = netstat -ano | Select-String 'LISTENING' | Select-String ':8096'
if ($still) {
    Write-Host '  ERROR: :8096 仍被占用:' -ForegroundColor Red
    $still | ForEach-Object { Write-Host "    $($_.Line.Trim())" -ForegroundColor Red }
    throw 'Port 8096 still in use. Close the process holding it, then re-run.'
}

Write-Host '[1/4] Generating model list and registering provider "workbuddy"...'
Push-Location $PLUGIN_DIR
try { node $INSTALLER } finally { Pop-Location }

Write-Host '[2/4] Starting bridge service...'
$env:WORKBUDDY_PORT = '8096'
$proc = Start-Process node -ArgumentList $BRIDGE -WorkingDirectory $PLUGIN_DIR -WindowStyle Hidden -RedirectStandardOutput $LOG -RedirectStandardError "$LOG.err" -PassThru
Start-Sleep -Seconds 4
if ($proc.HasExited) {
    $err = if (Test-Path "$LOG.err") { Get-Content "$LOG.err" -Raw } else { '' }
    throw "Bridge process exited: $err"
}
$proc.Id | Out-File $PID_FILE -Encoding ascii
Write-Host "  Bridge PID: $($proc.Id) (log: $LOG)" -ForegroundColor Green

Write-Host '[3/4] Verifying...'
$ok = $false
try {
    $h = Invoke-RestMethod 'http://127.0.0.1:8096/health' -TimeoutSec 10
    Write-Host "  /health -> ok=$($h.ok), cli=$($h.cli)" -ForegroundColor Green
    $ok = $true
} catch { Write-Host "  /health failed: $_" -ForegroundColor Red }
$count = 0
try {
    $m = Invoke-RestMethod 'http://127.0.0.1:8096/v1/models' -TimeoutSec 10
    $count = @($m.data).Count
    Write-Host "  /v1/models -> $count models" -ForegroundColor Green
    if ($count -gt 0) { Write-Host "  sample: $((@($m.data) | Select-Object -First 5).id -join ', ') ..." -ForegroundColor Green }
} catch { Write-Host "  /v1/models failed: $_" -ForegroundColor Red }
if ($count -eq 0) { Write-Host '  WARNING: bridge loaded 0 models - run install again and restart bridge.' -ForegroundColor Red }

Write-Host ''
Write-Host '==== Done! In DeepSeek Harness ====' -ForegroundColor Cyan
Write-Host '  Provider route : workbuddy (separate group, NOT mixed with deepseek-official)'
Write-Host '  baseURL        : http://127.0.0.1:8096/v1'
Write-Host '  apiKey         : none needed (bridge reuses WorkBuddy login)'
Write-Host '  Models         : auto / glm-5.2 / kimi-k3-1 / deepseek-v4-flash / minimax-m3 /'
Write-Host '                   custom-local:* etc. (see /v1/models)'
Write-Host '  Next: open the model selector in DSH (settings were updated live; refresh the page'
Write-Host '  if the new WorkBuddy group does not show immediately).'
