$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$desktop = [Environment]::GetFolderPath('Desktop')
$link = Join-Path $desktop '金铲铲记阵容（副屏）.lnk'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut($link)
$s.TargetPath = Join-Path $root '启动-副屏.bat'
$s.WorkingDirectory = $root
$s.WindowStyle = 7
$s.Description = '金铲铲记阵容：启动本地服务（游戏内 HUD 自动显示）'
$s.IconLocation = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe,0'
$s.Save()
$t = $ws.CreateShortcut($link)
Write-Host "shortcut: $link"
Write-Host "target: $($t.TargetPath)"
Write-Host "exists: $(Test-Path -LiteralPath $link)"
