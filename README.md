# tlbx Health Dashboard & tlbx Health Connector

Lokales Desktop-Dashboard mit Windows-System-Tray-Server und minimaler Kotlin-Android-App, um Google-Watch-/Fitbit-Daten aus **Android Health Connect** groß, detailliert und komplett ohne Cloud-Drittanbieter am PC anzuschauen.

## Komponenten

| Ordner | Komponente | Aufgabe |
|---|---|---|
| `tray/` | **tlbx Health Dashboard Tray** (.NET 10 WinForms) | Installierbarer Windows-System-Tray-Launcher: startet & überwacht den lokalen Server, zeigt die **App-URL** für das Smartphone direkt im Tray-Menü (Klick = Kopieren), öffnet das Dashboard per Klick/Doppelklick im Browser, optionaler Windows-Autostart. |
| `server/` | **tlbx Health Dashboard Server** (Node.js + `node:sqlite` + ECharts) | Lokaler Webserver, SQLite-Cache, WebSocket-Query-Controller für das Smartphone sowie optionaler lokaler ADB-Telemetrie-Collector für Pixel Watch & Smartphone. |
| `android/` | **tlbx Health Connector** (Kotlin, Health Connect SDK 1.1.0) | Minimale On-Demand-App (Sideload, kein Play Store nötig): merkt sich die Dashboard-URL, prüft per **Check**-Button alle Berechtigungen (inkl. Android 17 `ACCESS_LOCAL_NETWORK`), reconnected automatisch und führt die Queries des Dashboard-Servers aus. |

## Unterstützte Metriken (25 Verläufe)

### Health Connect (23 Metriken)
- **Kernverläufe:** Herzschlag (Intraday + Min/Ø/Max), Schlaf & Schlafphasen (Tief, REM, Leicht, Wach), Schritte
- **Vitaldaten:** Ruhepuls, HRV (RMSSD), Blutsauerstoff (SpO2), Hauttemperatur-Abweichung (`SkinTemperature`), Atemfrequenz, Körpertemperatur, VO2 Max, Blutdruck, Blutzucker
- **Aktivität:** Aktive Kalorien, Gesamtkalorien, Distanz, Höhenmeter, Geschwindigkeit, Etagen, Trainings / Workouts
- **Körper & Ernährung:** Gewicht, Körperfett, Ernährung (kcal/Makros), Wasserzufuhr

### Geräte- & Watch-Telemetrie (2 Verläufe + Live-Statuskarten)
- **Pixel Watch** (über lokalen USB-/WLAN-ADB, wenn verbunden): Modell, Wear-OS-/Android-Version, Build-ID, Sicherheitspatch, Akku-Stand (%), Akku-Gesundheit, **Ladezyklen**, Akku-Temperatur (°C), Spannung (mV) + **Watch Akku-Verlauf** (`watch_battery`)
- **Smartphone** (direkt über WebSocket-Handshake der App, plus optional ADB): Modell, Android-Version, Build-ID, Sicherheitspatch, Akku-Stand (%), Akku-Gesundheit, Temperatur (°C), Spannung (mV) + **Smartphone Akku-Verlauf** (`phone_battery`)

## Installation (Windows System Tray)

Voraussetzungen auf dem PC: **Node.js 24+** (wegen built-in `node:sqlite`) und **.NET 10 SDK** (zum Bauen des Tray-Launchers).

```powershell
# Installiert nach %LOCALAPPDATA%\tlbx-health, erstellt Startmenü-Eintrag + Autostart und startet im System Tray:
.\install.ps1

# Optional ohne Windows-Autostart:
.\install.ps1 -NoAutostart

# Deinstallieren (optional SQLite-Daten behalten):
.\uninstall.ps1 -KeepData
```

Im System Tray (tlbx-Icon neben der Uhr):
- **Linksklick oder Rechtsklick:** zeigt Verbindungsstatus, die genaue **App-URL** (Klick kopiert sie in die Zwischenablage) und **Dashboard im Browser öffnen**.
- **Doppelklick:** öffnet `http://localhost:8765` direkt im Browser.

Alternativ für reinen On-Demand-Start ohne Installation:
```powershell
.\start-dashboard.ps1
```

## Android-App bauen & ausrollen (`tlbx Health Connector`)

Voraussetzungen: **Android SDK** (`ANDROID_HOME` oder Standardpfad `%LOCALAPPDATA%\Android\Sdk`) und **JDK 17+**.

```powershell
# APK bauen:
.\build-android.ps1

# APK bauen und direkt per USB/ADB auf dem verbundenen Smartphone installieren:
.\build-android.ps1 -Install
```

Die fertige APK liegt unter `android\app\build\outputs\apk\debug\app-debug.apk`.

### Einrichtung auf dem Smartphone
1. In der **Fitbit / Google Health App** die Synchronisation mit **Health Connect** aktivieren.
2. **tlbx Health Connector** starten.
3. Auf **Check** tippen → zeigt für alle 23 Health-Connect-Metriken, Verlaufsdaten (> 30 Tage) und Android-17-LAN-Zugriff (`ACCESS_LOCAL_NETWORK`) sofort `✓` / `✗` an. Mit **Fehlende freischalten** alle fehlenden Rechte gewähren.
4. Die im Windows System Tray angezeigte **App-URL** (z. B. `http://192.168.1.50:8765`) eingeben und auf **Verbinden** tippen. Die URL wird gespeichert; die App reconnected bei Server-Neustarts automatisch.

## Datenschutz & Git-Sicherheit
- Alle Gesundheitsdaten bleiben ausschließlich in deiner lokalen SQLite-Datenbank (`server/data/tlbx-health.db` bzw. `%LOCALAPPDATA%\tlbx-health\server\data\tlbx-health.db`).
- `.gitignore` schließt sämtliche `*.db`, `*.sqlite*`, `server/data/`, `exports/` und `*.apk` strikt aus, sodass persönliche Daten niemals im Repository landen.

Weitere Details in den Unter-READMEs:
- `server/README.md` — HTTP-API, WebSocket-Query-Protokoll & SQLite-Caching
- `android/README.md` — Berechtigungen, Android-17-Besonderheiten & Sideloading
- `tray/README.md` — Windows-System-Tray-App & Autostart
