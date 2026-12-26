import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { METRICS, HEALTH_CONNECT_METRICS, METRIC_MAP } from './metrics.mjs';
import { HealthDatabase, addDays, getPeriodBounds, toLocalDayKey } from './db.mjs';
import { collectAdbDeviceTelemetry } from './device-telemetry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const ECHARTS_PATH = path.join(__dirname, 'node_modules', 'echarts', 'dist', 'echarts.min.js');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png'
};

export function getLanAddresses(port) {
  const ifaces = os.networkInterfaces();
  const urls = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const addr of list) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;
      urls.push({
        iface: name,
        ip: addr.address,
        url: `http://${addr.address}:${port}`
      });
    }
  }
  // Prefer typical private LAN subnets (192.168.*, 10.*, 172.16-31.*)
  urls.sort((a, b) => {
    const score = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
    return score(a.ip) - score(b.ip);
  });
  return urls;
}

export function createHealthServer({
  port = Number(process.env.PORT || 8765),
  host = process.env.HOST || '0.0.0.0',
  dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'tlbx-health.db'),
  autoSyncDays = 30,
  enableAdbTelemetry = process.env.DISABLE_ADB_TELEMETRY !== '1'
} = {}) {
  const db = new HealthDatabase(dbPath);
  const uiClients = new Set();

  let deviceSocket = null;
  let deviceInfo = null;
  let isStopping = false;
  const pendingQueries = new Map();
  let telemetryDevices = {};

  try {
    const saved = db.getMeta('telemetry_devices');
    if (saved) telemetryDevices = JSON.parse(saved);
  } catch {
    telemetryDevices = {};
  }

  function recordDeviceTelemetry(snapshot) {
    if (!snapshot || !snapshot.id) return;
    telemetryDevices[snapshot.id] = snapshot;
    db.setMeta('telemetry_devices', telemetryDevices);

    const lvl = snapshot.battery?.levelPct;
    if (typeof lvl === 'number' && Number.isFinite(lvl)) {
      const metricId = snapshot.isWatch ? 'watch_battery' : 'phone_battery';
      const nowMs = snapshot.updatedAtMs || Date.now();
      // Bucket to 5-minute UID so repeated clicks don't spam duplicate rows
      const bucket = Math.floor(nowMs / 300_000);
      db.upsertRecords(metricId, [{
        uid: `${snapshot.id}#${bucket}`,
        startMs: nowMs,
        endMs: nowMs,
        value: lvl,
        unit: '%',
        source: snapshot.name || snapshot.id,
        extra: {
          temperatureC: snapshot.battery.temperatureC,
          voltageMv: snapshot.battery.voltageMv,
          healthLabel: snapshot.battery.healthLabel,
          charging: snapshot.battery.charging,
          cycleCount: snapshot.battery.cycleCount ?? null
        }
      }]);
    }
  }

  async function pollAdbTelemetry() {
    if (!enableAdbTelemetry || isStopping) return [];
    const list = await collectAdbDeviceTelemetry();
    for (const dev of list) {
      recordDeviceTelemetry(dev);
    }
    if (list.length > 0 && !isStopping) {
      broadcastStatus();
      broadcastUi({ type: 'data_updated', metrics: ['watch_battery', 'phone_battery'] });
    }
    return list;
  }

  let syncState = {
    active: false,
    phase: 'idle',
    currentMetric: null,
    completedSteps: 0,
    totalSteps: 0,
    recordsFetched: 0,
    lastSyncAtMs: null,
    lastError: null
  };

  let syncQueuePromise = Promise.resolve();
  let lastAutoSyncAtMs = 0;

  function broadcastUi(event) {
    const payload = JSON.stringify(event);
    for (const ws of uiClients) {
      if (ws.readyState === 1) {
        ws.send(payload);
      }
    }
  }

  function getStatusPayload() {
    return {
      connected: Boolean(deviceSocket && deviceSocket.readyState === 1),
      device: deviceInfo,
      telemetryDevices: Object.values(telemetryDevices),
      sync: syncState,
      stats: db.getStats(),
      lanUrls: getLanAddresses(actualPort),
      port: actualPort
    };
  }

  function broadcastStatus() {
    if (isStopping) return;
    broadcastUi({ type: 'status', data: getStatusPayload() });
  }

  function sendDeviceQuery(payload, timeoutMs = 45_000) {
    return new Promise((resolve, reject) => {
      if (!deviceSocket || deviceSocket.readyState !== 1) {
        reject(new Error('tlbx Health Connector ist nicht verbunden.'));
        return;
      }
      const id = payload.id || crypto.randomUUID();
      const timer = setTimeout(() => {
        pendingQueries.delete(id);
        reject(new Error(`Timeout bei Abfrage (${payload.metric || payload.type})`));
      }, timeoutMs);

      pendingQueries.set(id, { resolve, reject, timer });
      deviceSocket.send(JSON.stringify({ ...payload, id }));
    });
  }

  function rejectAllPending(reason) {
    for (const [id, entry] of pendingQueries.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pendingQueries.delete(id);
    }
  }

  function getGrantedMetrics() {
    if (!deviceInfo || !Array.isArray(deviceInfo.grantedPermissions)) {
      return HEALTH_CONNECT_METRICS.map((m) => m.id);
    }
    const granted = new Set(deviceInfo.grantedPermissions);
    return HEALTH_CONNECT_METRICS.filter((m) => granted.has(m.permission)).map((m) => m.id);
  }

  function enqueueSync(taskFn) {
    const run = syncQueuePromise.then(taskFn, taskFn);
    syncQueuePromise = run.catch(() => {});
    return run;
  }

  async function syncMetricsRange(metricIds, startDayKey, endDayKey, { forceRefresh = false, label = 'Sync' } = {}) {
    return enqueueSync(async () => {
      if (!deviceSocket || deviceSocket.readyState !== 1) {
        return { synced: false, reason: 'offline', recordsFetched: 0 };
      }

      const grantedSet = new Set(getGrantedMetrics());
      const targets = metricIds.filter((id) => METRIC_MAP.has(id) && (grantedSet.size === 0 || grantedSet.has(id)));

      const plan = [];
      for (const metric of targets) {
        const chunks = db.getMissingChunks(metric, startDayKey, endDayKey, {
          forceRefresh,
          maxChunkDays: metric === 'heart_rate' ? 7 : 30
        });
        for (const chunk of chunks) {
          plan.push({ metric, chunk });
        }
      }

      if (plan.length === 0) {
        syncState = {
          ...syncState,
          active: false,
          phase: 'cached',
          currentMetric: null,
          completedSteps: 0,
          totalSteps: 0,
          lastSyncAtMs: Date.now(),
          lastError: null
        };
        broadcastStatus();
        return { synced: true, fromCache: true, recordsFetched: 0 };
      }

      syncState = {
        active: true,
        phase: label,
        currentMetric: plan[0].metric,
        completedSteps: 0,
        totalSteps: plan.length,
        recordsFetched: 0,
        lastSyncAtMs: syncState.lastSyncAtMs,
        lastError: null
      };
      broadcastStatus();

      let totalWritten = 0;

      try {
        for (const step of plan) {
          if (!deviceSocket || deviceSocket.readyState !== 1) {
            throw new Error('Verbindung zum Smartphone wurde unterbrochen.');
          }

          syncState.currentMetric = step.metric;
          broadcastStatus();

          let pageToken = null;
          let pageGuard = 0;
          const countsByDay = new Map();

          do {
            const res = await sendDeviceQuery({
              type: 'query',
              metric: step.metric,
              startTime: step.chunk.startIso,
              endTime: step.chunk.endIso,
              pageToken,
              pageSize: 2000
            });

            if (res.error) {
              // Permission or unsupported metric on device: log and move on instead of aborting everything
              syncState.lastError = `${step.metric}: ${res.error}`;
              break;
            }

            const records = Array.isArray(res.records) ? res.records : [];
            if (records.length > 0) {
              const written = db.upsertRecords(step.metric, records);
              totalWritten += written;
              syncState.recordsFetched = totalWritten;

              for (const r of records) {
                const ms = typeof r.startMs === 'number'
                  ? (step.metric === 'sleep' ? (r.endMs ?? r.startMs) : r.startMs)
                  : Date.parse(step.metric === 'sleep' ? (r.endTime || r.startTime) : r.startTime);
                if (Number.isFinite(ms)) {
                  const dk = toLocalDayKey(ms);
                  countsByDay.set(dk, (countsByDay.get(dk) || 0) + 1);
                }
              }
            }

            pageToken = res.nextPageToken || null;
            pageGuard += 1;
          } while (pageToken && pageGuard < 50);

          if (!syncState.lastError || !syncState.lastError.startsWith(`${step.metric}:`)) {
            db.markSyncedDays(step.metric, step.chunk.days, countsByDay);
          }

          syncState.completedSteps += 1;
          broadcastStatus();
        }

        syncState = {
          ...syncState,
          active: false,
          phase: 'done',
          currentMetric: null,
          lastSyncAtMs: Date.now()
        };
        broadcastStatus();
        broadcastUi({ type: 'data_updated', metrics: targets });
        return { synced: true, fromCache: false, recordsFetched: totalWritten };
      } catch (err) {
        syncState = {
          ...syncState,
          active: false,
          phase: 'error',
          currentMetric: null,
          lastError: err.message
        };
        broadcastStatus();
        return { synced: false, error: err.message, recordsFetched: totalWritten };
      }
    });
  }

  function sendJson(res, statusCode, data) {
    const body = JSON.stringify(data);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(body);
  }

  function readJsonBody(req) {
    return new Promise((resolve) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 1_000_000) req.destroy();
      });
      req.on('end', () => {
        if (!raw) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch {
          resolve({});
        }
      });
      req.on('error', () => resolve({}));
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      if (pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, app: 'tlbx Health Dashboard' });
      }

      if (pathname === '/api/status') {
        return sendJson(res, 200, getStatusPayload());
      }

      if (pathname === '/api/metrics') {
        return sendJson(res, 200, { metrics: METRICS });
      }

      if (pathname === '/api/overview') {
        const days = Number(url.searchParams.get('days') || 14);
        return sendJson(res, 200, db.getOverview(days));
      }

      if (pathname === '/api/series') {
        const metric = url.searchParams.get('metric') || 'heart_rate';
        const granularity = url.searchParams.get('granularity') || 'day';
        const date = url.searchParams.get('date') || '';
        const ensure = url.searchParams.get('ensure') === '1';
        const force = url.searchParams.get('force') === '1';

        if (!METRIC_MAP.has(metric)) {
          return sendJson(res, 404, { error: `Unbekannte Metrik: ${metric}` });
        }

        const bounds = getPeriodBounds(granularity, date);
        let syncResult = null;
        const meta = METRIC_MAP.get(metric);
        if ((ensure || force) && meta.permission && deviceSocket && deviceSocket.readyState === 1) {
          syncResult = await syncMetricsRange([metric], bounds.startDayKey, bounds.endDayKey, {
            forceRefresh: force,
            label: `${meta.label} (${bounds.key})`
          });
        }

        const detail = db.getDetailSeries(metric, bounds.granularity, bounds.key);
        return sendJson(res, 200, { ...detail, syncResult });
      }

      if (pathname === '/api/sync' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const days = Math.max(1, Math.min(400, Number(body.days || 30)));
        const force = Boolean(body.force);
        const todayKey = toLocalDayKey(Date.now());
        const startDayKey = body.startDayKey || addDays(todayKey, -(days - 1));
        const endDayKey = body.endDayKey || todayKey;
        const metrics = Array.isArray(body.metrics) && body.metrics.length
          ? body.metrics
          : getGrantedMetrics();

        // Trigger async sync so UI responds immediately and streams progress over WebSocket
        syncMetricsRange(metrics, startDayKey, endDayKey, {
          forceRefresh: force,
          label: days > 60 ? `Verlauf (${days} Tage)` : `Sync (${days} Tage)`
        });

        return sendJson(res, 202, { started: true, metrics, startDayKey, endDayKey });
      }

      if (pathname === '/api/telemetry/refresh' && req.method === 'POST') {
        const list = await pollAdbTelemetry();
        return sendJson(res, 200, { devices: Object.values(telemetryDevices), polledAdb: list.length });
      }

      if (pathname === '/api/device/check-permissions' && req.method === 'POST') {
        if (!deviceSocket || deviceSocket.readyState !== 1) {
          return sendJson(res, 503, { error: 'Kein tlbx Health Connector verbunden.' });
        }
        const reply = await sendDeviceQuery({ type: 'check_permissions' }, 15_000);
        deviceInfo = {
          ...(deviceInfo || {}),
          healthConnectStatus: reply.healthConnectStatus,
          grantedPermissions: reply.grantedPermissions || [],
          missingPermissions: reply.missingPermissions || []
        };
        broadcastStatus();
        return sendJson(res, 200, reply);
      }

      // Vendor ECharts bundle (100% local / offline)
      if (pathname === '/vendor/echarts.min.js') {
        if (!fs.existsSync(ECHARTS_PATH)) {
          res.writeHead(404);
          return res.end('echarts.min.js missing - run npm install in server/');
        }
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=86400'
        });
        return fs.createReadStream(ECHARTS_PATH).pipe(res);
      }

      // Static frontend files
      const safeRel = pathname === '/' ? '/index.html' : pathname;
      const fullPath = path.normalize(path.join(PUBLIC_DIR, safeRel));
      if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      return fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  });

  const wssDevice = new WebSocketServer({ noServer: true });
  const wssUi = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (url.pathname === '/ws/device') {
      wssDevice.handleUpgrade(request, socket, head, (ws) => {
        wssDevice.emit('connection', ws, request);
      });
    } else if (url.pathname === '/ws/ui') {
      wssUi.handleUpgrade(request, socket, head, (ws) => {
        wssUi.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  wssUi.on('connection', (ws) => {
    uiClients.add(ws);
    ws.send(JSON.stringify({ type: 'status', data: getStatusPayload() }));
    ws.on('close', () => uiClients.delete(ws));
    ws.on('error', () => uiClients.delete(ws));
  });

  wssDevice.on('connection', (ws) => {
    // Replace stale device connection if phone reconnected cleanly
    if (deviceSocket && deviceSocket !== ws) {
      try {
        deviceSocket.close(4000, 'Replaced by newer connection');
      } catch {
        // ignore
      }
      rejectAllPending('Gerät hat neu verbunden.');
    }

    deviceSocket = ws;
    ws.isAlive = true;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      ws.isAlive = true;
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'hello') {
        deviceInfo = {
          appName: msg.appName || 'tlbx Health Connector',
          appVersion: msg.appVersion || '1.0.0',
          deviceName: msg.deviceName || 'Android',
          androidSdk: msg.androidSdk || null,
          healthConnectStatus: msg.healthConnectStatus || 'UNKNOWN',
          grantedPermissions: msg.grantedPermissions || [],
          missingPermissions: msg.missingPermissions || [],
          hasHistoryPermission: Boolean(msg.hasHistoryPermission),
          hasBackgroundPermission: Boolean(msg.hasBackgroundPermission),
          connectedAtMs: Date.now()
        };
        db.setMeta('last_device', deviceInfo);
        if (msg.telemetry && typeof msg.telemetry === 'object') {
          recordDeviceTelemetry({
            id: 'phone',
            isWatch: false,
            source: 'connector',
            name: deviceInfo.deviceName,
            osVersion: msg.telemetry.osVersion || null,
            androidSdk: deviceInfo.androidSdk,
            buildId: msg.telemetry.buildId || null,
            securityPatch: msg.telemetry.securityPatch || null,
            battery: msg.telemetry.battery || {},
            updatedAtMs: Date.now()
          });
        }
        ws.send(JSON.stringify({
          type: 'welcome',
          serverName: 'tlbx Health Dashboard',
          serverTime: new Date().toISOString()
        }));
        broadcastStatus();

        // Automatically sync uncached days of the recent window on connect (debounced to avoid reconnect loops)
        const nowMs = Date.now();
        if (autoSyncDays > 0 && deviceInfo.grantedPermissions.length > 0 && !syncState.active && (nowMs - lastAutoSyncAtMs) > 120_000) {
          lastAutoSyncAtMs = nowMs;
          const todayKey = toLocalDayKey(nowMs);
          const startDayKey = addDays(todayKey, -(autoSyncDays - 1));
          syncMetricsRange(getGrantedMetrics(), startDayKey, todayKey, {
            forceRefresh: false,
            label: `Auto-Sync (${autoSyncDays} Tage)`
          });
        }
        return;
      }

      if (msg.type === 'permissions_status' && !msg.id) {
        deviceInfo = {
          ...(deviceInfo || {}),
          healthConnectStatus: msg.healthConnectStatus,
          grantedPermissions: msg.grantedPermissions || [],
          missingPermissions: msg.missingPermissions || [],
          hasHistoryPermission: Boolean(msg.hasHistoryPermission),
          hasBackgroundPermission: Boolean(msg.hasBackgroundPermission)
        };
        broadcastStatus();
        return;
      }

      if (msg.id && pendingQueries.has(msg.id)) {
        const entry = pendingQueries.get(msg.id);
        clearTimeout(entry.timer);
        pendingQueries.delete(msg.id);
        entry.resolve(msg);
      }
    });

    ws.on('close', () => {
      if (deviceSocket === ws) {
        deviceSocket = null;
        rejectAllPending('tlbx Health Connector getrennt.');
        broadcastStatus();
      }
    });

    ws.on('error', () => {
      if (deviceSocket === ws) {
        deviceSocket = null;
        rejectAllPending('Verbindungsfehler zum tlbx Health Connector.');
        broadcastStatus();
      }
    });
  });

  // Keepalive ping to detect dropped mobile sockets quickly
  const heartbeat = setInterval(() => {
    if (deviceSocket && deviceSocket.readyState === 1) {
      if (deviceSocket.isAlive === false) {
        deviceSocket.terminate();
        return;
      }
      deviceSocket.isAlive = false;
      deviceSocket.ping();
    }
  }, 15_000);

  const telemetryTimer = enableAdbTelemetry
    ? setInterval(() => {
        pollAdbTelemetry().catch(() => {});
      }, 5 * 60 * 1000)
    : null;

  let actualPort = port;

  return {
    server,
    db,
    start() {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          const addr = server.address();
          actualPort = typeof addr === 'object' && addr ? addr.port : port;
          if (enableAdbTelemetry) {
            pollAdbTelemetry().catch(() => {});
          }
          resolve({ port: actualPort, host, lanUrls: getLanAddresses(actualPort) });
        });
      });
    },
    stop() {
      isStopping = true;
      clearInterval(heartbeat);
      if (telemetryTimer) clearInterval(telemetryTimer);
      rejectAllPending('Server wird beendet.');
      if (deviceSocket) {
        try { deviceSocket.terminate(); } catch {}
        deviceSocket = null;
      }
      for (const ws of uiClients) {
        try { ws.terminate(); } catch {}
      }
      uiClients.clear();
      return new Promise((resolve) => {
        wssDevice.close();
        wssUi.close();
        server.close(() => {
          db.close();
          resolve();
        });
      });
    }
  };
}

// Run directly if invoked via `node server.mjs`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const instance = createHealthServer();
  instance.start().then(({ port, lanUrls }) => {
    console.log(`\n  tlbx Health Dashboard läuft!`);
    console.log(`  PC Browser : http://localhost:${port}`);
    if (lanUrls.length > 0) {
      for (const entry of lanUrls) {
        console.log(`  Handy URL  : ${entry.url}  (${entry.iface})`);
      }
    }
    console.log(`  SQLite DB  : ${instance.db.dbPath}\n`);
  });

  const shutdown = () => {
    instance.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
