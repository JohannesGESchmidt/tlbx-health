# tlbx Health Dashboard Server (`server/`)

Lokaler Node.js-Server (Node 24+, built-in `node:sqlite`), der das PC-Web-Dashboard ausliefert, den lokalen SQLite-Cache verwaltet und verbundene Smartphones per WebSocket als Query-Ausführer steuert.

## Starten & Testen

```powershell
npm install
npm test
npm start
```

Standard-Port ist `8765` (konfigurierbar über `PORT` und `DB_PATH`).

## SQLite-Caching
- Alle Messwerte werden dedupliziert in `records(metric, uid, start_ms, end_ms, value, unit, source, extra_json)` gespeichert.
- `synced_windows(metric, day_key, synced_at_ms, is_final, record_count)` merkt sich, welche Kalendertage bereits vollständig vom Smartphone synchronisiert wurden.
- Vergangene Tage älter als `gestern` werden als `is_final = 1` markiert und nicht erneut vom Handy abgefragt (außer über den Button **Neu abrufen**).
- Beim Wechsel auf **Monat** oder **Jahr** fragt der Server nur fehlende Zeitfenster vom verbundenen Smartphone ab.

## WebSocket-Protokoll (`/ws/device`)
1. **Smartphone → Server:** `hello` mit Gerätedaten, Health-Connect-Status, Liste freigegebener Berechtigungen und Smartphone-Akku-/OS-Telemetrie.
2. **Server → Smartphone:** `query` (`{ id, metric, startTime, endTime, pageToken, pageSize }`) für fehlende Zeitfenster.
3. **Smartphone → Server:** `query_result` (`{ id, metric, records, nextPageToken, error }`).
4. **Live-UI (`/ws/ui`):** Push-Benachrichtigungen für Verbindungsstatus, Sync-Fortschritt und neue Daten.

## Optionale ADB-Telemetrie (`device-telemetry.mjs`)
Wenn `adb` lokal vorhanden ist und eine Wear-OS-Watch oder ein Smartphone per USB/WLAN-ADB erreichbar ist, liest der Server beim Start und alle 5 Minuten leichtgewichtig OS-Version, Build, Sicherheitspatch, Akku-Stand, Akku-Gesundheit, Ladezyklen, Temperatur und Spannung aus und speichert den Akku-Verlauf lokal in SQLite (`watch_battery`, `phone_battery`). Über `DISABLE_ADB_TELEMETRY=1` lässt sich das abschalten.
