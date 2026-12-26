param(
    [switch]$Install
)

$ErrorActionPreference = 'Stop'
$androidDir = Join-Path $PSScriptRoot 'android'

if (-not $env:ANDROID_HOME) {
    $candidates = @(
        "$env:LOCALAPPDATA\Android\Sdk",
        'C:\Program Files (x86)\Android\android-sdk'
    )
    foreach ($c in $candidates) {
        if (Test-Path (Join-Path $c 'platforms\android-37.0')) {
            $env:ANDROID_HOME = $c
            break
        }
    }
}

if (-not $env:ANDROID_HOME) {
    throw 'Kein Android SDK gefunden. Bitte ANDROID_HOME setzen.'
}

Write-Host "ANDROID_HOME = $env:ANDROID_HOME" -ForegroundColor Cyan

Push-Location $androidDir
try {
    & .\gradlew.bat assembleDebug --console=plain
    if ($LASTEXITCODE -ne 0) {
        throw "Gradle Build fehlgeschlagen (Exit $LASTEXITCODE)"
    }
} finally {
    Pop-Location
}

$apk = Join-Path $androidDir 'app\build\outputs\apk\debug\app-debug.apk'
if (-not (Test-Path $apk)) {
    throw "APK nicht gefunden: $apk"
}

Write-Host "`nAPK erfolgreich gebaut: $apk" -ForegroundColor Green

if ($Install) {
    $adb = Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'
    if (-not (Test-Path $adb)) {
        $adb = 'adb'
    }
    Write-Host 'Installiere APK per adb...' -ForegroundColor Cyan
    & $adb install -r $apk
}
