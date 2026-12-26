param(
    [int]$Port = 8765,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$serverDir = Join-Path $PSScriptRoot 'server'

if (-not (Test-Path (Join-Path $serverDir 'node_modules'))) {
    Write-Host 'Installiere npm-Abhängigkeiten für tlbx Health Dashboard...' -ForegroundColor Cyan
    Push-Location $serverDir
    try {
        npm.cmd install --no-audit --no-fund
    } finally {
        Pop-Location
    }
}

$env:PORT = "$Port"
if (-not $NoBrowser) {
    Start-Job -ScriptBlock {
        param($p)
        Start-Sleep -Milliseconds 900
        Start-Process "http://localhost:$p"
    } -ArgumentList $Port | Out-Null
}

Push-Location $serverDir
try {
    node server.mjs
} finally {
    Pop-Location
}
