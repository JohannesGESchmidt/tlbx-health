import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function execFileAsync(cmd, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err) {
        resolve(null);
      } else {
        resolve(String(stdout || ''));
      }
    });
  });
}

export function findAdbPath() {
  const candidates = [];
  if (process.env.ANDROID_HOME) {
    candidates.push(path.join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe'));
    candidates.push(path.join(process.env.ANDROID_HOME, 'platform-tools', 'adb'));
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe'));
  }
  candidates.push('C:\\Program Files (x86)\\Android\\android-sdk\\platform-tools\\adb.exe');
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'adb';
}

const BATTERY_HEALTH_LABELS = {
  1: 'Unbekannt',
  2: 'Gut',
  3: 'Überhitzt',
  4: 'Defekt',
  5: 'Überspannung',
  6: 'Fehler',
  7: 'Kalt'
};

const BATTERY_STATUS_LABELS = {
  1: 'Unbekannt',
  2: 'Lädt',
  3: 'Entlädt',
  4: 'Lädt nicht',
  5: 'Voll'
};

function parseBatteryDump(text) {
  const getNum = (re) => {
    const m = text.match(re);
    return m ? Number(m[1]) : null;
  };
  const level = getNum(/^\s*level:\s*(\d+)/m);
  const scale = getNum(/^\s*scale:\s*(\d+)/m) || 100;
  const voltageMv = getNum(/^\s*voltage:\s*(\d+)/m);
  const tempTenths = getNum(/^\s*temperature:\s*(-?\d+)/m);
  const healthCode = getNum(/^\s*health:\s*(\d+)/m);
  const statusCode = getNum(/^\s*status:\s*(\d+)/m);
  const ac = /AC powered:\s*true/i.test(text);
  const usb = /USB powered:\s*true/i.test(text);
  const wireless = /Wireless powered:\s*true/i.test(text);
  const dock = /Dock powered:\s*true/i.test(text);
  const techMatch = text.match(/^\s*technology:\s*(.+)$/m);

  return {
    levelPct: level != null ? Math.round((level / scale) * 100) : null,
    voltageMv,
    temperatureC: tempTenths != null ? Math.round(tempTenths) / 10 : null,
    healthCode,
    healthLabel: BATTERY_HEALTH_LABELS[healthCode] || 'Unbekannt',
    statusCode,
    statusLabel: BATTERY_STATUS_LABELS[statusCode] || 'Unbekannt',
    charging: ac || usb || wireless || dock || statusCode === 2,
    technology: techMatch ? techMatch[1].trim() : null
  };
}

/**
 * Optional local ADB telemetry collector for connected Wear OS watches and Android phones.
 * Gracefully no-ops if ADB is not installed or no devices are attached.
 */
export async function collectAdbDeviceTelemetry() {
  const adb = findAdbPath();
  const listOut = await execFileAsync(adb, ['devices', '-l'], 4000);
  if (!listOut) return [];

  const serials = [];
  for (const line of listOut.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('List of devices')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && parts[1] === 'device') {
      serials.push(parts[0]);
    }
  }

  const results = [];
  for (const serial of serials) {
    const shellCmd = [
      'echo "MODEL=$(getprop ro.product.model)"',
      'echo "MANUF=$(getprop ro.product.manufacturer)"',
      'echo "RELEASE=$(getprop ro.build.version.release)"',
      'echo "SDK=$(getprop ro.build.version.sdk)"',
      'echo "BUILD=$(getprop ro.build.display.id)"',
      'echo "PATCH=$(getprop ro.build.version.security_patch)"',
      'echo "CHARS=$(getprop ro.build.characteristics)"',
      'echo "CYCLE=$(cat /sys/class/power_supply/battery/cycle_count 2>/dev/null)"',
      'echo "SYSHEALTH=$(cat /sys/class/power_supply/battery/health 2>/dev/null)"',
      'echo "---BATTERY---"',
      'dumpsys battery'
    ].join('; ');

    const out = await execFileAsync(adb, ['-s', serial, 'shell', shellCmd], 6000);
    if (!out) continue;

    const [headerPart, batteryPart = ''] = out.split('---BATTERY---');
    const props = {};
    for (const line of headerPart.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) {
        props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }

    const battery = parseBatteryDump(batteryPart);
    const model = props.MODEL || serial;
    const manufacturer = props.MANUF || '';
    const chars = (props.CHARS || '').toLowerCase();
    const isWatch = chars.includes('watch') || /watch/i.test(model);
    const cycleCount = /^\d+$/.test(props.CYCLE || '') ? Number(props.CYCLE) : null;

    results.push({
      id: isWatch ? 'watch' : 'phone',
      serial,
      isWatch,
      source: 'adb',
      name: manufacturer && !model.toLowerCase().startsWith(manufacturer.toLowerCase())
        ? `${manufacturer} ${model}`
        : model,
      osVersion: props.RELEASE ? (isWatch ? `Wear OS / Android ${props.RELEASE}` : `Android ${props.RELEASE}`) : null,
      androidSdk: props.SDK ? Number(props.SDK) : null,
      buildId: props.BUILD || null,
      securityPatch: props.PATCH || null,
      battery: {
        ...battery,
        cycleCount,
        sysHealth: props.SYSHEALTH || null
      },
      updatedAtMs: Date.now()
    });
  }

  return results;
}
