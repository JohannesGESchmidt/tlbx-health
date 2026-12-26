param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'tlbx-health'),
    [switch]$KeepData
)

$ErrorActionPreference = 'Stop'

Write-Host 'Beende tlbx Health Dashboard...' -ForegroundColor Cyan
Get-Process -Name 'TlbxHealthTray' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

# Remove Autostart entry
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
Remove-ItemProperty -Path $runKey -Name 'TlbxHealthDashboard' -ErrorAction SilentlyContinue

# Remove Start Menu shortcut
$shortcutPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'tlbx\tlbx Health Dashboard.lnk'
Remove-Item $shortcutPath -Force -ErrorAction SilentlyContinue

if (Test-Path $InstallDir) {
    if ($KeepData) {
        Get-ChildItem $InstallDir -Exclude 'server' | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        Get-ChildItem (Join-Path $InstallDir 'server') -Exclude 'data' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "Deinstalliert. SQLite-Daten unter $InstallDir\server\data wurden behalten." -ForegroundColor Green
    } else {
        Remove-Item $InstallDir -Recurse -Force
        Write-Host "Vollständig entfernt: $InstallDir" -ForegroundColor Green
    }
} else {
    Write-Host 'Keine Installation gefunden.' -ForegroundColor Yellow
}
