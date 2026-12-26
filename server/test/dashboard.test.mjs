import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createHealthServer } from '../server.mjs';
import { addDays, parseLocalDayStart, toLocalDayKey } from '../db.mjs';

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test('tlbx Health Dashboard end-to-end: device query execution, SQLite caching, overview & Tag/Monat/Jahr drilldown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlbx-health-test-'));
  const dbPath = path.join(tmpDir, 'test.db');

  const srv = createHealthServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    autoSyncDays: 5
  });

  const { port } = await srv.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws/device`;

  const today = toLocalDayKey(Date.now());
  const fourDaysAgo = addDays(today, -4);
  const queryLog = [];

  // Simulated Android tlbx Health Connector
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8'));
    if (msg.type === 'query') {
      queryLog.push({ metric: msg.metric, startTime: msg.startTime, endTime: msg.endTime });
      const records = [];
      const dayStart = parseLocalDayStart(fourDaysAgo).getTime();

      if (msg.metric === 'heart_rate') {
        records.push(
          { uid: 'hr-1', startMs: dayStart + 8 * 3600_000, endMs: dayStart + 8 * 3600_000, value: 64, unit: 'bpm', source: 'com.fitbit.FitbitMobile' },
          { uid: 'hr-2', startMs: dayStart + 12 * 3600_000, endMs: dayStart + 12 * 3600_000, value: 92, unit: 'bpm', source: 'com.fitbit.FitbitMobile' },
          { uid: 'hr-3', startMs: dayStart + 18 * 3600_000, endMs: dayStart + 18 * 3600_000, value: 78, unit: 'bpm', source: 'com.fitbit.FitbitMobile' }
        );
      } else if (msg.metric === 'sleep') {
        const sleepStart = dayStart - 1 * 3600_000;
        const sleepEnd = dayStart + 6 * 3600_000;
        records.push({
          uid: 'sleep-1',
          startMs: sleepStart,
          endMs: sleepEnd,
          value: 420,
          unit: 'min',
          source: 'com.fitbit.FitbitMobile',
          extra: {
            stages: [
              { startMs: sleepStart, endMs: sleepStart + 120 * 60_000, stage: 4, stageLabel: 'Leichtschlaf' },
              { startMs: sleepStart + 120 * 60_000, endMs: sleepStart + 210 * 60_000, stage: 5, stageLabel: 'Tiefschlaf' },
              { startMs: sleepStart + 210 * 60_000, endMs: sleepStart + 330 * 60_000, stage: 6, stageLabel: 'REM' },
              { startMs: sleepStart + 330 * 60_000, endMs: sleepEnd, stage: 4, stageLabel: 'Leichtschlaf' }
            ]
          }
        });
      } else if (msg.metric === 'steps') {
        records.push(
          { uid: 'st-1', startMs: dayStart + 9 * 3600_000, endMs: dayStart + 10 * 3600_000, value: 3200, unit: 'Schritte', source: 'com.fitbit.FitbitMobile' },
          { uid: 'st-2', startMs: dayStart + 17 * 3600_000, endMs: dayStart + 18 * 3600_000, value: 5400, unit: 'Schritte', source: 'com.fitbit.FitbitMobile' }
        );
      }

      ws.send(JSON.stringify({
        type: 'query_result',
        id: msg.id,
        metric: msg.metric,
        records,
        nextPageToken: null,
        error: null
      }));
    }
  });

  // Send hello from simulated phone
  ws.send(JSON.stringify({
    type: 'hello',
    appName: 'tlbx Health Connector',
    deviceName: 'Pixel Test',
    healthConnectStatus: 'AVAILABLE',
    grantedPermissions: [
      'android.permission.health.READ_HEART_RATE',
      'android.permission.health.READ_SLEEP',
      'android.permission.health.READ_STEPS'
    ]
  }));

  // Wait for auto-sync to complete
  for (let i = 0; i < 40; i += 1) {
    const st = await fetch(`${baseUrl}/api/status`).then((r) => r.json());
    if (st.connected && !st.sync.active && st.stats.totalRecords >= 6) break;
    await wait(50);
  }

  const initialQueryCount = queryLog.length;
  assert.ok(initialQueryCount >= 3, `Expected initial device queries, got ${initialQueryCount}`);

  // 1) Overview returns all metrics with populated primary cards
  const overview = await fetch(`${baseUrl}/api/overview?days=14`).then((r) => r.json());
  const hrCard = overview.cards.find((c) => c.id === 'heart_rate');
  const sleepCard = overview.cards.find((c) => c.id === 'sleep');
  const stepsCard = overview.cards.find((c) => c.id === 'steps');
  assert.equal(hrCard.hasData, true);
  assert.equal(sleepCard.hasData, true);
  assert.equal(stepsCard.hasData, true);

  // 2) Day drilldown on already-finalized day MUST hit SQLite cache and NOT query the phone again!
  const beforeCachedQuery = queryLog.length;
  const hrDay = await fetch(`${baseUrl}/api/series?metric=heart_rate&granularity=day&date=${fourDaysAgo}&ensure=1`).then((r) => r.json());
  assert.equal(hrDay.points.length, 3);
  assert.equal(hrDay.syncResult.fromCache, true);
  assert.equal(queryLog.length, beforeCachedQuery, 'Finalized historical day must NOT trigger another device query');

  // 3) Sleep day detail includes stage breakdown
  const sleepDay = await fetch(`${baseUrl}/api/series?metric=sleep&granularity=day&date=${fourDaysAgo}&ensure=1`).then((r) => r.json());
  assert.equal(sleepDay.mode, 'sleep_day');
  assert.equal(sleepDay.sessions.length, 1);
  assert.equal(sleepDay.sessions[0].stageSummary.deep, 90);
  assert.equal(sleepDay.sessions[0].stageSummary.rem, 120);

  // 4) Month & Year drilldowns work cleanly
  const monthKey = fourDaysAgo.slice(0, 7);
  const stepsMonth = await fetch(`${baseUrl}/api/series?metric=steps&granularity=month&date=${monthKey}&ensure=0`).then((r) => r.json());
  const dayEntry = stepsMonth.points.find((p) => p.day === fourDaysAgo);
  assert.equal(dayEntry.value, 8600);

  const yearKey = fourDaysAgo.slice(0, 4);
  const stepsYear = await fetch(`${baseUrl}/api/series?metric=steps&granularity=year&date=${yearKey}&ensure=0`).then((r) => r.json());
  const monthEntry = stepsYear.points.find((p) => p.month === monthKey);
  assert.equal(monthEntry.value, 8600);

  ws.close();
  await srv.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
