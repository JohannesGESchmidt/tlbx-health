param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'tlbx-health'),
    [int]$Port = 8765,
    [switch]$NoAutostart,
    [switch]$NoLaunch
)

$ErrorActionPreference = 'Stop'
$repoRoot = $PSScriptRoot
$trayProj = Join-Path $repoRoot 'tray\TlbxHealthTray.csproj'
$serverSrc = Join-Path $repoRoot 'server'

Write-Host '1/4 Baue tlbx Health Dashboard System-Tray App...' -ForegroundColor Cyan
$publishDir = Join-Path $repoRoot 'tray\bin\Release\net10.0-windows\publish'
dotnet publish $trayProj -c Release -o $publishDir -tl:off
if ($LASTEXITCODE -ne 0) {
    throw "dotnet publish fehlgeschlagen (Exit $LASTEXITCODE)"
}

Write-Host "2/4 Stoppe ggf. laufende Instanz und installiere nach $InstallDir ..." -ForegroundColor Cyan
Get-Process -Name 'TlbxHealthTray' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir 'server') | Out-Null

# Preserve existing SQLite database if reinstalling/upgrading
Copy-Item (Join-Path $publishDir '*') $InstallDir -Recurse -Force

# Copy server files without overwriting server/data/
$serverDest = Join-Path $InstallDir 'server'
foreach ($item in @('package.json', 'package-lock.json', 'server.mjs', 'db.mjs', 'metrics.mjs', 'device-telemetry.mjs', 'public')) {
    $srcPath = Join-Path $serverSrc $item
    if (Test-Path $srcPath) {
        Copy-Item $srcPath $serverDest -Recurse -Force
    }
}

# Migrate existing repo dev DB if install dir has none yet
$repoDb = Join-Path $serverSrc 'data\tlbx-health.db'
$instDataDir = Join-Path $serverDest 'data'
$instDb = Join-Path $instDataDir 'tlbx-health.db'
if ((Test-Path $repoDb) -and -not (Test-Path $instDb)) {
    New-Item -ItemType Directory -Force -Path $instDataDir | Out-Null
    Copy-Item (Join-Path $serverSrc 'data\tlbx-health.db*') $instDataDir -Force
    Write-Host 'Bestehende lokale SQLite-Datenbank übernommen.' -ForegroundColor DarkCyan
}

Write-Host '3/4 Installiere Node-Abhängigkeiten im Zielordner...' -ForegroundColor Cyan
Push-Location $serverDest
try {
    npm.cmd install --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) {
        throw 'npm install fehlgeschlagen'
    }
} finally {
    Pop-Location
}

Write-Host '4/4 Erstelle Startmenü-Verknüpfung & Autostart...' -ForegroundColor Cyan
$exePath = Join-Path $InstallDir 'TlbxHealthTray.exe'
$startMenuDir = Join-Path ([Environment]::GetFolderPath('Programs')) 'tlbx'
New-Item -ItemType Directory -Force -Path $startMenuDir | Out-Null
$shortcutPath = Join-Path $startMenuDir 'tlbx Health Dashboard.lnk'

$wsh = New-Object -ComObject WScript.Shell
$shortcut = $wsh.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $exePath
if ($Port -ne 8765) {
    $shortcut.Arguments = "--port $Port"
}
$shortcut.WorkingDirectory = $InstallDir
$shortcut.IconLocation = "$exePath,0"
$shortcut.Description = 'tlbx Health Dashboard (System Tray Server)'
$shortcut.Save()

if (-not $NoAutostart) {
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $runCmd = if ($Port -ne 8765) { "`"$exePath`" --port $Port" } else { "`"$exePath`"" }
    Set-ItemProperty -Path $runKey -Name 'TlbxHealthDashboard' -Value $runCmd
}

Write-Host "`ntlbx Health Dashboard wurde erfolgreich installiert:" -ForegroundColor Green
Write-Host "  Programm   : $exePath"
Write-Host "  Startmenü  : $shortcutPath"
Write-Host "  Autostart  : $(-not $NoAutostart)"

if (-not $NoLaunch) {
    Write-Host 'Starte System-Tray-App...' -ForegroundColor Cyan
    $launchArgs = if ($Port -ne 8765) { @('--port', "$Port") } else { @() }
    Start-Process -FilePath $exePath -ArgumentList $launchArgs -WorkingDirectory $InstallDir
}
