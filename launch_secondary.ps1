# Start the local helper server if needed, then open its page in the default browser.
# The HUD is driven by the server's headless Edge worker; the opened page is passive ( ?passive=1 ).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$page = 'http://127.0.0.1:8765/'
$status = 'http://127.0.0.1:8765/api/status'

function Test-Server {
    try { return (Invoke-WebRequest -Uri $status -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200 }
    catch { return $false }
}

if (-not (Test-Server)) {
    $python = Join-Path $root '.venv\Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $python)) { Write-Host '缺少 .venv，请先运行 启动.bat 安装环境'; exit 2 }
    Start-Process -FilePath $python -ArgumentList @('server.py', '--no-browser') -WorkingDirectory $root -WindowStyle Minimized
    $ok = $false
    for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Server) { $ok = $true; break }
    }
    if (-not $ok) { Write-Host '本地服务没有启动成功，请查看任务栏里最小化的服务窗口（python / server.py）'; exit 1 }
}

Write-Host "金铲铲记阵容本地服务已就绪：$page"
Start-Process ($page + "?passive=1")   # 自动在默认浏览器打开页面（只读展示；HUD 仍由服务端工作页驱动）
Write-Host "网页已在默认浏览器打开（只读展示，可配置常用阵容）；HUD 由服务端工作页自动驱动"
