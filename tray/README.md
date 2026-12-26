# tlbx Health Dashboard System Tray (`tray/`)

Leichtgewichtige Windows-System-Tray-App (.NET 10 WinForms), die den lokalen Node.js-Server im Hintergrund ohne Konsolenfenster startet und verwaltet.

## Funktionen
- Authentisches tlbx-Icon im Windows-Benachrichtigungsbereich (System Tray).
- **Links- oder Rechtsklick:** öffnet das Tray-Menü mit:
  - Live-Status (`Verbunden: <Gerät>` / `Warte auf Connector`) und Anzahl gecachter Messwerte
  - **App-URL** (`http://192.168.x.x:8765`) direkt sichtbar – ein Klick kopiert sie in die Zwischenablage
  - **Dashboard im Browser öffnen** (auch per Doppelklick auf das Tray-Icon)
  - **Mit Windows starten** (Autostart-Toggle)
  - **Server neu starten** & **Beenden** (beendet den lokalen Node-Server sauber mit)
- Single-Instance-Schutz: Ein erneuter Start öffnet direkt das Dashboard im Browser statt einer zweiten Instanz.

## Bauen & Installieren
Aus dem Repository-Root:
```powershell
.\install.ps1
```
Oder direkt bauen:
```powershell
dotnet build tray\TlbxHealthTray.csproj -c Release
```
