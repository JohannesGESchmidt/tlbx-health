# tlbx Health Connector (`android/`)

Minimale Kotlin-Android-App zum Sideloaden (kein Google Play Store nötig). Sie läuft on-demand, hält eine selbstheilende WebSocket-Verbindung zum **tlbx Health Dashboard Server** und führt dessen Health-Connect-Abfragen aus.

## Funktionen
- **URL-Speicher:** Eingetragene Dashboard-URL (z. B. `http://192.168.1.50:8765` oder `192.168.1.50:8765`) wird in `SharedPreferences` persistiert und beim App-Start automatisch genutzt.
- **Auto-Reconnect:** Versucht alle 2,5 s automatisch neu zu verbinden, wenn der Dashboard-Server erst nach der App gestartet oder neu gestartet wird (inkl. 10s-WebSocket-Ping).
- **Check-Button:** Prüft live:
  - Health-Connect-Verfügbarkeit
  - Android-17-LAN-Zugriff (`android.permission.ACCESS_LOCAL_NETWORK`)
  - `READ_HEALTH_DATA_HISTORY` (> 30 Tage Verlauf) und optional `READ_HEALTH_DATA_IN_BACKGROUND`
  - alle 23 unterstützten Health-Connect-`READ_*`-Berechtigungen
- **Query-Protokoll:** Zeigt live die vom PC-Dashboard ausgeführten Queries inkl. Anzahl gelieferter Datensätze.

## Bauen & Installieren

Aus dem Repository-Root:
```powershell
.\build-android.ps1
.\build-android.ps1 -Install
```

## Hinweis zu Android 17 (API 37)
Ab Android 17 blockiert das System lokale LAN-Verbindungen (`192.168.x.x`), solange eine App `android.permission.ACCESS_LOCAL_NETWORK` nicht besitzt. Die App deklariert diese Berechtigung und prüft/fordert sie direkt über den **Check**- / **Fehlende freischalten**-Workflow an.

## Berechtigungen per ADB vergeben (optional, für schnelle Einrichtung)
```powershell
adb shell pm grant ai.tlbx.health android.permission.ACCESS_LOCAL_NETWORK
adb shell pm grant ai.tlbx.health android.permission.READ_HEALTH_DATA_HISTORY
# Analog für alle android.permission.health.READ_* Berechtigungen aus AndroidManifest.xml
```
