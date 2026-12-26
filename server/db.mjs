import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { METRICS, METRIC_MAP, SLEEP_STAGE_LABELS } from './metrics.mjs';

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function toLocalDayKey(dateOrMs) {
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function parseLocalDayStart(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

export function addDays(dayKey, delta) {
  const d = parseLocalDayStart(dayKey);
  d.setDate(d.getDate() + delta);
  return toLocalDayKey(d);
}

export function enumerateDays(startDayKey, endDayKey) {
  const days = [];
  let cur = startDayKey;
  let guard = 0;
  while (cur <= endDayKey && guard < 2000) {
    days.push(cur);
    cur = addDays(cur, 1);
    guard += 1;
  }
  return days;
}

export function getPeriodBounds(granularity, dateStr) {
  const now = new Date();
  if (granularity === 'day') {
    const key = /^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') ? dateStr : toLocalDayKey(now);
    const start = parseLocalDayStart(key);
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1, 0, 0, 0, 0);
    return {
      granularity: 'day',
      key,
      startMs: start.getTime(),
      endMs: end.getTime(),
      startDayKey: key,
      endDayKey: key
    };
  }

  if (granularity === 'month') {
    const fallback = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`;
    const key = /^\d{4}-\d{2}$/.test(dateStr || '') ? dateStr : fallback;
    const [y, m] = key.split('-').map(Number);
    const start = new Date(y, m - 1, 1, 0, 0, 0, 0);
    const end = new Date(y, m, 1, 0, 0, 0, 0);
    const lastDay = new Date(y, m, 0);
    return {
      granularity: 'month',
      key,
      startMs: start.getTime(),
      endMs: end.getTime(),
      startDayKey: `${y}-${pad2(m)}-01`,
      endDayKey: toLocalDayKey(lastDay),
      daysInMonth: lastDay.getDate()
    };
  }

  const fallbackYear = String(now.getFullYear());
  const key = /^\d{4}$/.test(dateStr || '') ? dateStr : fallbackYear;
  const y = Number(key);
  const start = new Date(y, 0, 1, 0, 0, 0, 0);
  const end = new Date(y + 1, 0, 1, 0, 0, 0, 0);
  return {
    granularity: 'year',
    key,
    startMs: start.getTime(),
    endMs: end.getTime(),
    startDayKey: `${y}-01-01`,
    endDayKey: `${y}-12-31`
  };
}

function summarizeSleepStages(extraJson) {
  const summary = { deep: 0, rem: 0, light: 0, awake: 0, other: 0 };
  if (!extraJson) return summary;
  try {
    const extra = JSON.parse(extraJson);
    const stages = Array.isArray(extra.stages) ? extra.stages : [];
    for (const s of stages) {
      const start = Number(s.startMs ?? Date.parse(s.startTime));
      const end = Number(s.endMs ?? Date.parse(s.endTime));
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      const mins = (end - start) / 60000;
      const code = Number(s.stage);
      if (code === 5) summary.deep += mins;
      else if (code === 6) summary.rem += mins;
      else if (code === 4 || code === 2) summary.light += mins;
      else if (code === 1 || code === 3 || code === 7) summary.awake += mins;
      else summary.other += mins;
    }
  } catch {
    // ignore malformed json
  }
  return summary;
}

export class HealthDatabase {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS records (
        metric TEXT NOT NULL,
        uid TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        value REAL NOT NULL,
        unit TEXT NOT NULL,
        source TEXT,
        extra_json TEXT,
        PRIMARY KEY (metric, uid)
      );

      CREATE INDEX IF NOT EXISTS idx_records_metric_start
        ON records (metric, start_ms);

      CREATE INDEX IF NOT EXISTS idx_records_metric_end
        ON records (metric, end_ms);

      CREATE TABLE IF NOT EXISTS synced_windows (
        metric TEXT NOT NULL,
        day_key TEXT NOT NULL,
        synced_at_ms INTEGER NOT NULL,
        is_final INTEGER NOT NULL DEFAULT 0,
        record_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (metric, day_key)
      );

      CREATE TABLE IF NOT EXISTS device_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    this.stmtUpsertRecord = this.db.prepare(`
      INSERT INTO records (metric, uid, start_ms, end_ms, value, unit, source, extra_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(metric, uid) DO UPDATE SET
        start_ms = excluded.start_ms,
        end_ms = excluded.end_ms,
        value = excluded.value,
        unit = excluded.unit,
        source = excluded.source,
        extra_json = excluded.extra_json
    `);

    this.stmtUpsertWindow = this.db.prepare(`
      INSERT INTO synced_windows (metric, day_key, synced_at_ms, is_final, record_count)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(metric, day_key) DO UPDATE SET
        synced_at_ms = excluded.synced_at_ms,
        is_final = excluded.is_final,
        record_count = excluded.record_count
    `);
  }

  close() {
    this.db.close();
  }

  setMeta(key, value) {
    this.db
      .prepare('INSERT INTO device_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, typeof value === 'string' ? value : JSON.stringify(value));
  }

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM device_meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  upsertRecords(metric, records) {
    if (!records || records.length === 0) return 0;
    let written = 0;
    this.db.exec('BEGIN');
    try {
      for (const r of records) {
        const startMs = typeof r.startMs === 'number' ? r.startMs : Date.parse(r.startTime);
        const endMs = typeof r.endMs === 'number' ? r.endMs : Date.parse(r.endTime || r.startTime);
        const value = Number(r.value);
        if (!r.uid || !Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(value)) {
          continue;
        }
        const extraJson = r.extra == null ? null : (typeof r.extra === 'string' ? r.extra : JSON.stringify(r.extra));
        this.stmtUpsertRecord.run(
          metric,
          String(r.uid),
          Math.trunc(startMs),
          Math.trunc(endMs),
          value,
          String(r.unit || METRIC_MAP.get(metric)?.unit || ''),
          r.source ? String(r.source) : null,
          extraJson
        );
        written += 1;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return written;
  }

  markSyncedDays(metric, dayKeys, recordCountsByDay = new Map()) {
    if (!dayKeys || dayKeys.length === 0) return;
    const nowMs = Date.now();
    const yesterdayKey = addDays(toLocalDayKey(nowMs), -1);
    this.db.exec('BEGIN');
    try {
      for (const dayKey of dayKeys) {
        const isFinal = dayKey < yesterdayKey ? 1 : 0;
        const count = recordCountsByDay.get(dayKey) || 0;
        this.stmtUpsertWindow.run(metric, dayKey, nowMs, isFinal, count);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Computes only the uncached (or mutable recent) day chunks for a metric so SQLite avoids redundant phone queries.
   */
  getMissingChunks(metric, startDayKey, endDayKey, { forceRefresh = false, maxChunkDays = 14 } = {}) {
    const todayKey = toLocalDayKey(Date.now());
    const clampedEnd = endDayKey > todayKey ? todayKey : endDayKey;
    if (startDayKey > clampedEnd) return [];

    const yesterdayKey = addDays(todayKey, -1);
    const cachedRows = this.db
      .prepare('SELECT day_key, is_final FROM synced_windows WHERE metric = ? AND day_key >= ? AND day_key <= ?')
      .all(metric, startDayKey, clampedEnd);

    const finalDays = new Set();
    for (const row of cachedRows) {
      if (row.is_final === 1 && row.day_key < yesterdayKey) {
        finalDays.add(row.day_key);
      }
    }

    const allDays = enumerateDays(startDayKey, clampedEnd);
    const missingDays = forceRefresh ? allDays : allDays.filter((d) => !finalDays.has(d));
    if (missingDays.length === 0) return [];

    const chunks = [];
    let chunkStart = missingDays[0];
    let prev = missingDays[0];
    let chunkDays = [missingDays[0]];

    for (let i = 1; i < missingDays.length; i += 1) {
      const cur = missingDays[i];
      const expectedNext = addDays(prev, 1);
      if (cur === expectedNext && chunkDays.length < maxChunkDays) {
        chunkDays.push(cur);
        prev = cur;
      } else {
        chunks.push(this.buildChunk(chunkStart, prev, chunkDays));
        chunkStart = cur;
        prev = cur;
        chunkDays = [cur];
      }
    }
    chunks.push(this.buildChunk(chunkStart, prev, chunkDays));

    // For recent mutable chunks (not forceRefresh), use an incremental watermark so high-frequency
    // series like heart_rate don't re-download 50,000+ already-cached samples on every sync.
    if (!forceRefresh) {
      for (const ch of chunks) {
        if (ch.startDayKey >= yesterdayKey) {
          const latestRow = this.db
            .prepare('SELECT MAX(end_ms) AS max_ms FROM records WHERE metric = ? AND start_ms >= ? AND start_ms <= ?')
            .get(metric, ch.startMs, ch.endMs);
          if (latestRow && latestRow.max_ms != null) {
            const overlapStart = Math.max(ch.startMs, latestRow.max_ms - 15 * 60 * 1000);
            if (overlapStart > ch.startMs && overlapStart < ch.endMs) {
              ch.startMs = overlapStart;
              ch.startIso = new Date(overlapStart).toISOString();
            }
          }
        }
      }
    }

    return chunks;
  }

  buildChunk(startDayKey, endDayKey, days) {
    const startMs = parseLocalDayStart(startDayKey).getTime();
    const endDate = parseLocalDayStart(endDayKey);
    endDate.setDate(endDate.getDate() + 1);
    const endMs = Math.min(endDate.getTime(), Date.now() + 60_000);
    return {
      startDayKey,
      endDayKey,
      days,
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      startMs,
      endMs
    };
  }

  getStats() {
    const totalRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM records').get();
    const cachedRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM synced_windows WHERE is_final = 1').get();
    const perMetric = this.db
      .prepare('SELECT metric, COUNT(*) AS cnt, MIN(start_ms) AS min_ms, MAX(end_ms) AS max_ms FROM records GROUP BY metric')
      .all();

    const byMetric = {};
    for (const row of perMetric) {
      byMetric[row.metric] = {
        count: row.cnt,
        earliestMs: row.min_ms,
        latestMs: row.max_ms
      };
    }

    return {
      totalRecords: totalRow.cnt,
      finalizedCachedDays: cachedRow.cnt,
      byMetric
    };
  }

  queryMetricRecords(metric, startMs, endMs) {
    if (metric === 'sleep') {
      // Attribute sleep sessions by end_ms (wake-up day), while including sessions overlapping the range
      return this.db
        .prepare('SELECT uid, start_ms, end_ms, value, unit, source, extra_json FROM records WHERE metric = ? AND end_ms >= ? AND end_ms < ? ORDER BY start_ms ASC')
        .all(metric, startMs, endMs);
    }
    return this.db
      .prepare('SELECT uid, start_ms, end_ms, value, unit, source, extra_json FROM records WHERE metric = ? AND start_ms >= ? AND start_ms < ? ORDER BY start_ms ASC')
      .all(metric, startMs, endMs);
  }

  getOverview(days = 14) {
    const safeDays = Math.max(1, Math.min(365, Number(days) || 14));
    const todayKey = toLocalDayKey(Date.now());
    const startDayKey = addDays(todayKey, -(safeDays - 1));
    const startMs = parseLocalDayStart(startDayKey).getTime();
    const endDate = parseLocalDayStart(todayKey);
    endDate.setDate(endDate.getDate() + 1);
    const endMs = endDate.getTime();
    const dayKeys = enumerateDays(startDayKey, todayKey);
    const stats = this.getStats();

    const cards = METRICS.map((meta) => {
      const rows = this.queryMetricRecords(meta.id, startMs, endMs);
      const daily = this.aggregateByDay(meta, rows, dayKeys);
      const nonNull = daily.filter((p) => p.value != null);
      const latest = nonNull.length > 0 ? nonNull[nonNull.length - 1] : null;
      const metricStat = stats.byMetric[meta.id] || { count: 0, earliestMs: null, latestMs: null };

      let summaryValue = null;
      let summarySub = '';
      if (nonNull.length > 0) {
        if (meta.aggregation === 'sum') {
          const avgDaily = nonNull.reduce((a, b) => a + b.value, 0) / nonNull.length;
          summaryValue = latest ? latest.value : avgDaily;
          summarySub = `Ø ${formatCompact(avgDaily, meta.unit)}/Tag (${safeDays}T)`;
        } else if (meta.aggregation === 'sleep') {
          const avgMin = nonNull.reduce((a, b) => a + b.value, 0) / nonNull.length;
          summaryValue = latest ? latest.value : avgMin;
          summarySub = `Ø ${formatDuration(avgMin)}/Nacht`;
        } else if (meta.aggregation === 'avg_range') {
          const avgAll = nonNull.reduce((a, b) => a + b.value, 0) / nonNull.length;
          const minAll = Math.min(...nonNull.map((p) => p.min ?? p.value));
          const maxAll = Math.max(...nonNull.map((p) => p.max ?? p.value));
          summaryValue = latest ? latest.value : avgAll;
          summarySub = `Min ${Math.round(minAll)} · Max ${Math.round(maxAll)} ${meta.unit}`;
        } else if (meta.aggregation === 'blood_pressure') {
          summaryValue = latest ? latest.value : null;
          summarySub = latest && latest.diastolic != null
            ? `${Math.round(latest.value)}/${Math.round(latest.diastolic)} mmHg`
            : '';
        } else {
          const avgAll = nonNull.reduce((a, b) => a + b.value, 0) / nonNull.length;
          summaryValue = latest ? latest.value : avgAll;
          summarySub = `Ø ${formatCompact(avgAll, meta.unit)}`;
        }
      }

      return {
        ...meta,
        hasData: metricStat.count > 0,
        hasRangeData: rows.length > 0,
        totalRecordsInDb: metricStat.count,
        latestDay: latest ? latest.day : null,
        summaryValue,
        summarySub,
        series: daily
      };
    });

    return {
      days: safeDays,
      startDayKey,
      endDayKey: todayKey,
      dayKeys,
      stats,
      cards
    };
  }

  getDetailSeries(metricId, granularity, dateStr) {
    const meta = METRIC_MAP.get(metricId);
    if (!meta) return null;
    const bounds = getPeriodBounds(granularity, dateStr);
    const rows = this.queryMetricRecords(metricId, bounds.startMs, bounds.endMs);

    if (bounds.granularity === 'day') {
      return this.buildDayDetail(meta, bounds, rows);
    }
    if (bounds.granularity === 'month') {
      const dayKeys = enumerateDays(bounds.startDayKey, bounds.endDayKey);
      const daily = this.aggregateByDay(meta, rows, dayKeys);
      const nonNull = daily.filter((p) => p.value != null);
      return {
        metric: meta,
        bounds,
        points: daily,
        kpis: this.buildPeriodKpis(meta, nonNull, rows),
        sessions: this.extractSessionList(meta, rows)
      };
    }

    // Year view: 12 monthly buckets
    const monthly = this.aggregateByMonth(meta, rows, Number(bounds.key));
    const nonNull = monthly.filter((p) => p.value != null);
    return {
      metric: meta,
      bounds,
      points: monthly,
      kpis: this.buildYearKpis(meta, nonNull, rows),
      sessions: []
    };
  }

  buildDayDetail(meta, bounds, rows) {
    if (meta.id === 'sleep') {
      const sessions = rows.map((r) => {
        let extra = {};
        try {
          extra = r.extra_json ? JSON.parse(r.extra_json) : {};
        } catch {
          extra = {};
        }
        const stages = Array.isArray(extra.stages)
          ? extra.stages.map((s) => {
              const startMs = Number(s.startMs ?? Date.parse(s.startTime));
              const endMs = Number(s.endMs ?? Date.parse(s.endTime));
              const stage = Number(s.stage);
              return {
                startMs,
                endMs,
                stage,
                stageLabel: s.stageLabel || SLEEP_STAGE_LABELS[stage] || 'Unbekannt'
              };
            })
          : [];
        const stageSummary = summarizeSleepStages(r.extra_json);
        return {
          uid: r.uid,
          startMs: r.start_ms,
          endMs: r.end_ms,
          durationMin: r.value,
          title: extra.title || null,
          notes: extra.notes || null,
          source: r.source,
          stages,
          stageSummary
        };
      });

      const totalMin = sessions.reduce((a, s) => a + s.durationMin, 0);
      const deepMin = sessions.reduce((a, s) => a + s.stageSummary.deep, 0);
      const remMin = sessions.reduce((a, s) => a + s.stageSummary.rem, 0);
      const lightMin = sessions.reduce((a, s) => a + s.stageSummary.light, 0);
      const awakeMin = sessions.reduce((a, s) => a + s.stageSummary.awake, 0);

      return {
        metric: meta,
        bounds,
        mode: 'sleep_day',
        sessions,
        points: [],
        kpis: {
          primaryLabel: 'Schlafdauer',
          primaryValue: sessions.length ? formatDuration(totalMin) : '—',
          items: [
            { label: 'Tiefschlaf', value: deepMin > 0 ? formatDuration(deepMin) : '—' },
            { label: 'REM', value: remMin > 0 ? formatDuration(remMin) : '—' },
            { label: 'Leichtschlaf', value: lightMin > 0 ? formatDuration(lightMin) : '—' },
            { label: 'Wachphasen', value: awakeMin > 0 ? formatDuration(awakeMin) : '—' }
          ]
        }
      };
    }

    if (meta.aggregation === 'sum') {
      const hourly = Array.from({ length: 24 }, (_, h) => ({
        hour: h,
        label: `${pad2(h)}:00`,
        value: 0,
        count: 0
      }));
      for (const r of rows) {
        const h = new Date(r.start_ms).getHours();
        hourly[h].value += r.value;
        hourly[h].count += 1;
      }
      const total = rows.reduce((a, r) => a + r.value, 0);
      const activeHours = hourly.filter((h) => h.value > 0);
      const peakHour = activeHours.length
        ? activeHours.reduce((best, cur) => (cur.value > best.value ? cur : best), activeHours[0])
        : null;

      return {
        metric: meta,
        bounds,
        mode: 'hourly_bar',
        points: hourly.map((h) => ({
          label: h.label,
          hour: h.hour,
          value: roundVal(h.value, meta.unit),
          count: h.count
        })),
        kpis: {
          primaryLabel: 'Tagessumme',
          primaryValue: rows.length ? formatWithUnit(total, meta.unit) : '—',
          items: [
            { label: 'Spitzenstunde', value: peakHour ? `${peakHour.label} (${formatWithUnit(peakHour.value, meta.unit)})` : '—' },
            { label: 'Aktive Stunden', value: `${activeHours.length} / 24` },
            { label: 'Messpunkte', value: String(rows.length) }
          ]
        },
        sessions: this.extractSessionList(meta, rows)
      };
    }

    if (meta.aggregation === 'blood_pressure') {
      const points = rows.map((r) => {
        let extra = {};
        try {
          extra = r.extra_json ? JSON.parse(r.extra_json) : {};
        } catch {
          extra = {};
        }
        return {
          ts: r.start_ms,
          label: formatTime(r.start_ms),
          value: r.value,
          diastolic: extra.diastolic != null ? Number(extra.diastolic) : null,
          source: r.source
        };
      });
      const avgSys = points.length ? points.reduce((a, p) => a + p.value, 0) / points.length : null;
      const dias = points.filter((p) => p.diastolic != null);
      const avgDia = dias.length ? dias.reduce((a, p) => a + p.diastolic, 0) / dias.length : null;
      return {
        metric: meta,
        bounds,
        mode: 'intraday_bp',
        points,
        kpis: {
          primaryLabel: 'Durchschnitt',
          primaryValue: avgSys != null && avgDia != null ? `${Math.round(avgSys)}/${Math.round(avgDia)} mmHg` : '—',
          items: [
            { label: 'Messungen', value: String(points.length) }
          ]
        },
        sessions: []
      };
    }

    // Intraday series (heart_rate, hrv, spo2, weight, resting_hr, etc.)
    const points = rows.map((r) => ({
      ts: r.start_ms,
      label: formatTime(r.start_ms),
      value: roundVal(r.value, meta.unit),
      source: r.source
    }));

    const vals = points.map((p) => p.value);
    const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    const min = vals.length ? Math.min(...vals) : null;
    const max = vals.length ? Math.max(...vals) : null;

    return {
      metric: meta,
      bounds,
      mode: 'intraday_line',
      points,
      kpis: {
        primaryLabel: 'Tagesdurchschnitt',
        primaryValue: avg != null ? formatWithUnit(avg, meta.unit) : '—',
        items: [
          { label: 'Minimum', value: min != null ? formatWithUnit(min, meta.unit) : '—' },
          { label: 'Maximum', value: max != null ? formatWithUnit(max, meta.unit) : '—' },
          { label: 'Messpunkte', value: String(points.length) }
        ]
      },
      sessions: []
    };
  }

  aggregateByDay(meta, rows, dayKeys) {
    const map = new Map();
    for (const day of dayKeys) {
      map.set(day, []);
    }
    for (const r of rows) {
      const key = toLocalDayKey(meta.id === 'sleep' ? r.end_ms : r.start_ms);
      if (map.has(key)) {
        map.get(key).push(r);
      }
    }

    return dayKeys.map((day) => {
      const list = map.get(day);
      if (!list || list.length === 0) {
        return { day, label: day.slice(5), value: null, count: 0 };
      }

      if (meta.aggregation === 'sleep') {
        const totalMin = list.reduce((a, r) => a + r.value, 0);
        let deep = 0, rem = 0, light = 0, awake = 0;
        for (const r of list) {
          const st = summarizeSleepStages(r.extra_json);
          deep += st.deep;
          rem += st.rem;
          light += st.light;
          awake += st.awake;
        }
        return {
          day,
          label: day.slice(5),
          value: Math.round(totalMin),
          deepMin: Math.round(deep),
          remMin: Math.round(rem),
          lightMin: Math.round(light),
          awakeMin: Math.round(awake),
          count: list.length
        };
      }

      if (meta.aggregation === 'sum') {
        const total = list.reduce((a, r) => a + r.value, 0);
        return {
          day,
          label: day.slice(5),
          value: roundVal(total, meta.unit),
          count: list.length
        };
      }

      if (meta.aggregation === 'blood_pressure') {
        const sys = list.reduce((a, r) => a + r.value, 0) / list.length;
        const dias = list
          .map((r) => {
            try {
              const e = r.extra_json ? JSON.parse(r.extra_json) : {};
              return e.diastolic != null ? Number(e.diastolic) : null;
            } catch {
              return null;
            }
          })
          .filter((v) => v != null);
        const dia = dias.length ? dias.reduce((a, b) => a + b, 0) / dias.length : null;
        return {
          day,
          label: day.slice(5),
          value: Math.round(sys),
          diastolic: dia != null ? Math.round(dia) : null,
          count: list.length
        };
      }

      const vals = list.map((r) => r.value);
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      return {
        day,
        label: day.slice(5),
        value: roundVal(avg, meta.unit),
        min: roundVal(Math.min(...vals), meta.unit),
        max: roundVal(Math.max(...vals), meta.unit),
        count: list.length
      };
    });
  }

  aggregateByMonth(meta, rows, year) {
    const monthNames = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
    const byMonth = Array.from({ length: 12 }, (_, idx) => ({
      month: `${year}-${pad2(idx + 1)}`,
      label: monthNames[idx],
      rows: []
    }));

    for (const r of rows) {
      const d = new Date(meta.id === 'sleep' ? r.end_ms : r.start_ms);
      if (d.getFullYear() === year) {
        byMonth[d.getMonth()].rows.push(r);
      }
    }

    return byMonth.map((m) => {
      if (m.rows.length === 0) {
        return { month: m.month, label: m.label, value: null, count: 0 };
      }

      // First group by day inside the month so daily sums/sleep are averaged properly across days
      const daySet = new Set(m.rows.map((r) => toLocalDayKey(meta.id === 'sleep' ? r.end_ms : r.start_ms)));
      const daily = this.aggregateByDay(meta, m.rows, [...daySet].sort());
      const active = daily.filter((d) => d.value != null);

      if (meta.aggregation === 'sleep') {
        const avgMin = active.reduce((a, d) => a + d.value, 0) / active.length;
        const avgDeep = active.reduce((a, d) => a + (d.deepMin || 0), 0) / active.length;
        const avgRem = active.reduce((a, d) => a + (d.remMin || 0), 0) / active.length;
        const avgLight = active.reduce((a, d) => a + (d.lightMin || 0), 0) / active.length;
        const avgAwake = active.reduce((a, d) => a + (d.awakeMin || 0), 0) / active.length;
        return {
          month: m.month,
          label: m.label,
          value: Math.round(avgMin),
          deepMin: Math.round(avgDeep),
          remMin: Math.round(avgRem),
          lightMin: Math.round(avgLight),
          awakeMin: Math.round(avgAwake),
          activeDays: active.length,
          count: m.rows.length
        };
      }

      if (meta.aggregation === 'sum') {
        const total = active.reduce((a, d) => a + d.value, 0);
        const dailyAvg = total / active.length;
        return {
          month: m.month,
          label: m.label,
          value: roundVal(total, meta.unit),
          dailyAvg: roundVal(dailyAvg, meta.unit),
          activeDays: active.length,
          count: m.rows.length
        };
      }

      if (meta.aggregation === 'blood_pressure') {
        const sys = active.reduce((a, d) => a + d.value, 0) / active.length;
        const dias = active.filter((d) => d.diastolic != null);
        const dia = dias.length ? dias.reduce((a, d) => a + d.diastolic, 0) / dias.length : null;
        return {
          month: m.month,
          label: m.label,
          value: Math.round(sys),
          diastolic: dia != null ? Math.round(dia) : null,
          activeDays: active.length,
          count: m.rows.length
        };
      }

      const avg = active.reduce((a, d) => a + d.value, 0) / active.length;
      const min = Math.min(...active.map((d) => d.min ?? d.value));
      const max = Math.max(...active.map((d) => d.max ?? d.value));
      return {
        month: m.month,
        label: m.label,
        value: roundVal(avg, meta.unit),
        min: roundVal(min, meta.unit),
        max: roundVal(max, meta.unit),
        activeDays: active.length,
        count: m.rows.length
      };
    });
  }

  buildPeriodKpis(meta, nonNull, rows) {
    if (nonNull.length === 0) {
      return { primaryLabel: 'Keine Daten', primaryValue: '—', items: [] };
    }
    if (meta.aggregation === 'sleep') {
      const avg = nonNull.reduce((a, d) => a + d.value, 0) / nonNull.length;
      const avgDeep = nonNull.reduce((a, d) => a + (d.deepMin || 0), 0) / nonNull.length;
      const avgRem = nonNull.reduce((a, d) => a + (d.remMin || 0), 0) / nonNull.length;
      return {
        primaryLabel: 'Ø Schlaf / Nacht',
        primaryValue: formatDuration(avg),
        items: [
          { label: 'Ø Tiefschlaf', value: avgDeep > 0 ? formatDuration(avgDeep) : '—' },
          { label: 'Ø REM', value: avgRem > 0 ? formatDuration(avgRem) : '—' },
          { label: 'Erfasste Nächte', value: String(nonNull.length) }
        ]
      };
    }
    if (meta.aggregation === 'sum') {
      const total = nonNull.reduce((a, d) => a + d.value, 0);
      const avg = total / nonNull.length;
      const best = nonNull.reduce((b, c) => (c.value > b.value ? c : b), nonNull[0]);
      return {
        primaryLabel: 'Monatssumme',
        primaryValue: formatWithUnit(total, meta.unit),
        items: [
          { label: 'Ø pro Tag', value: formatWithUnit(avg, meta.unit) },
          { label: 'Bester Tag', value: `${best.day} (${formatWithUnit(best.value, meta.unit)})` },
          { label: 'Aktive Tage', value: String(nonNull.length) }
        ]
      };
    }
    if (meta.aggregation === 'blood_pressure') {
      const sys = nonNull.reduce((a, d) => a + d.value, 0) / nonNull.length;
      const dias = nonNull.filter((d) => d.diastolic != null);
      const dia = dias.length ? dias.reduce((a, d) => a + d.diastolic, 0) / dias.length : null;
      return {
        primaryLabel: 'Ø Blutdruck',
        primaryValue: dia != null ? `${Math.round(sys)}/${Math.round(dia)} mmHg` : `${Math.round(sys)} mmHg`,
        items: [{ label: 'Tage mit Messung', value: String(nonNull.length) }]
      };
    }
    const avg = nonNull.reduce((a, d) => a + d.value, 0) / nonNull.length;
    const min = Math.min(...nonNull.map((d) => d.min ?? d.value));
    const max = Math.max(...nonNull.map((d) => d.max ?? d.value));
    return {
      primaryLabel: 'Monatsdurchschnitt',
      primaryValue: formatWithUnit(avg, meta.unit),
      items: [
        { label: 'Minimum', value: formatWithUnit(min, meta.unit) },
        { label: 'Maximum', value: formatWithUnit(max, meta.unit) },
        { label: 'Messpunkte', value: String(rows.length) }
      ]
    };
  }

  buildYearKpis(meta, nonNull, rows) {
    if (nonNull.length === 0) {
      return { primaryLabel: 'Keine Daten', primaryValue: '—', items: [] };
    }
    if (meta.aggregation === 'sleep') {
      const avg = nonNull.reduce((a, m) => a + m.value, 0) / nonNull.length;
      const nights = nonNull.reduce((a, m) => a + (m.activeDays || 0), 0);
      return {
        primaryLabel: 'Ø Schlaf / Nacht (Jahr)',
        primaryValue: formatDuration(avg),
        items: [
          { label: 'Erfasste Nächte', value: String(nights) },
          { label: 'Monate mit Daten', value: `${nonNull.length} / 12` }
        ]
      };
    }
    if (meta.aggregation === 'sum') {
      const total = nonNull.reduce((a, m) => a + m.value, 0);
      const totalDays = nonNull.reduce((a, m) => a + (m.activeDays || 0), 0);
      return {
        primaryLabel: 'Jahressumme',
        primaryValue: formatWithUnit(total, meta.unit),
        items: [
          { label: 'Ø pro aktivem Tag', value: totalDays ? formatWithUnit(total / totalDays, meta.unit) : '—' },
          { label: 'Aktive Tage', value: String(totalDays) },
          { label: 'Monate mit Daten', value: `${nonNull.length} / 12` }
        ]
      };
    }
    const avg = nonNull.reduce((a, m) => a + m.value, 0) / nonNull.length;
    const min = Math.min(...nonNull.map((m) => m.min ?? m.value));
    const max = Math.max(...nonNull.map((m) => m.max ?? m.value));
    return {
      primaryLabel: 'Jahresdurchschnitt',
      primaryValue: formatWithUnit(avg, meta.unit),
      items: [
        { label: 'Minimum', value: formatWithUnit(min, meta.unit) },
        { label: 'Maximum', value: formatWithUnit(max, meta.unit) },
        { label: 'Messpunkte', value: String(rows.length) }
      ]
    };
  }

  extractSessionList(meta, rows) {
    if (meta.id !== 'exercise' && meta.id !== 'sleep') return [];
    return rows.slice(-60).reverse().map((r) => {
      let extra = {};
      try {
        extra = r.extra_json ? JSON.parse(r.extra_json) : {};
      } catch {
        extra = {};
      }
      return {
        uid: r.uid,
        startMs: r.start_ms,
        endMs: r.end_ms,
        value: roundVal(r.value, meta.unit),
        unit: meta.unit,
        title: extra.title || extra.exerciseLabel || (meta.id === 'sleep' ? 'Schlaf' : 'Training'),
        exerciseLabel: extra.exerciseLabel || null,
        notes: extra.notes || null,
        source: r.source,
        stageSummary: meta.id === 'sleep' ? summarizeSleepStages(r.extra_json) : null
      };
    });
  }
}

function roundVal(v, unit) {
  if (unit === 'Schritte' || unit === 'bpm' || unit === 'kcal' || unit === 'ml' || unit === 'mmHg' || unit === 'min') {
    return Math.round(v);
  }
  return Math.round(v * 100) / 100;
}

function formatTime(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatDuration(totalMin) {
  const m = Math.round(totalMin);
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return `${h}h ${pad2(rem)}m`;
}

function formatCompact(v, unit) {
  if (unit === 'min') return formatDuration(v);
  if (unit === 'Schritte' || unit === 'kcal' || unit === 'bpm' || unit === 'ml') {
    return `${Math.round(v).toLocaleString('de-DE')} ${unit}`;
  }
  return `${(Math.round(v * 10) / 10).toLocaleString('de-DE')} ${unit}`;
}

function formatWithUnit(v, unit) {
  return formatCompact(v, unit);
}
