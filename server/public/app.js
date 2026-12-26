(() => {
  const state = {
    view: 'overview', // 'overview' | 'detail'
    overviewDays: 14,
    status: null,
    overview: null,
    detail: {
      metric: 'heart_rate',
      granularity: 'day', // 'day' | 'month' | 'year'
      date: todayKey(),
      data: null
    }
  };

  const miniCharts = new Map();
  let detailChart = null;
  let uiSocket = null;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function formatDuration(mins) {
    if (mins == null || !Number.isFinite(mins)) return '—';
    const m = Math.round(mins);
    const h = Math.floor(m / 60);
    const r = m % 60;
    return `${h}h ${pad2(r)}m`;
  }

  function formatMetricValue(v, unit) {
    if (v == null || !Number.isFinite(v)) return '—';
    if (unit === 'min') return formatDuration(v);
    if (unit === 'Schritte' || unit === 'kcal' || unit === 'bpm' || unit === 'ml' || unit === 'mmHg') {
      return `${Math.round(v).toLocaleString('de-DE')} ${unit}`;
    }
    return `${(Math.round(v * 10) / 10).toLocaleString('de-DE')} ${unit}`;
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function formatPeriodLabel(gran, key) {
    if (gran === 'year') return key;
    if (gran === 'month') {
      const [y, m] = key.split('-').map(Number);
      const d = new Date(y, m - 1, 1);
      return d.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
    }
    const [y, m, d] = key.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  function shiftPeriod(gran, key, delta) {
    if (gran === 'year') {
      return String(Number(key) + delta);
    }
    if (gran === 'month') {
      const [y, m] = key.split('-').map(Number);
      const d = new Date(y, m - 1 + delta, 1);
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
    }
    const [y, m, day] = key.split('-').map(Number);
    const d = new Date(y, m - 1, day + delta);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function defaultDateForGranularity(gran, currentKey) {
    const t = todayKey();
    if (gran === 'day') {
      if (/^\d{4}-\d{2}-\d{2}$/.test(currentKey)) return currentKey;
      if (/^\d{4}-\d{2}$/.test(currentKey)) return `${currentKey}-01`;
      return t;
    }
    if (gran === 'month') {
      if (/^\d{4}-\d{2}/.test(currentKey)) return currentKey.slice(0, 7);
      return t.slice(0, 7);
    }
    if (/^\d{4}/.test(currentKey)) return currentKey.slice(0, 4);
    return t.slice(0, 4);
  }

  // WebSocket live status from dashboard server
  function connectUiSocket() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    uiSocket = new WebSocket(`${proto}//${location.host}/ws/ui`);
    uiSocket.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'status') {
          applyStatus(msg.data);
        } else if (msg.type === 'data_updated') {
          if (state.view === 'overview') {
            loadOverview();
          } else {
            loadDetail(false, false);
          }
        }
      } catch {
        // ignore
      }
    };
    uiSocket.onclose = () => {
      setTimeout(connectUiSocket, 2500);
    };
  }

  function applyStatus(status) {
    state.status = status;
    const badge = $('deviceBadge');
    const badgeText = $('deviceBadgeText');
    if (status.connected) {
      badge.classList.remove('offline');
      badge.classList.add('online');
      const name = status.device?.deviceName || 'Android';
      const perms = status.device?.grantedPermissions?.length ?? 0;
      badgeText.textContent = `Verbunden: ${name} (${perms} Rechte)`;
    } else {
      badge.classList.remove('online');
      badge.classList.add('offline');
      badgeText.textContent = 'Warte auf tlbx Health Connector…';
    }

    $('syncRecentBtn').disabled = !status.connected || status.sync?.active;
    $('syncYearBtn').disabled = !status.connected || status.sync?.active;
    $('forceRefreshPeriodBtn').disabled = !status.connected || status.sync?.active;

    const primaryUrl = status.lanUrls?.[0]?.url || location.origin;
    $('lanUrlText').textContent = primaryUrl;
    $('lanUrlBtn').dataset.url = primaryUrl;

    // Sync bar
    const bar = $('syncBar');
    if (status.sync?.active) {
      bar.classList.remove('hidden');
      const pct = status.sync.totalSteps > 0
        ? Math.round((status.sync.completedSteps / status.sync.totalSteps) * 100)
        : 0;
      $('syncBarLabel').textContent = `${status.sync.phase}: ${status.sync.currentMetric || '…'} (${status.sync.recordsFetched.toLocaleString('de-DE')} Datensätze)`;
      $('syncProgressFill').style.width = `${Math.max(4, pct)}%`;
      $('syncBarCount').textContent = `${status.sync.completedSteps} / ${status.sync.totalSteps}`;
    } else {
      bar.classList.add('hidden');
    }

    // Cache summary
    if (status.stats) {
      $('cacheSummary').textContent = `${status.stats.totalRecords.toLocaleString('de-DE')} Messwerte lokal in SQLite gespeichert · ${status.stats.finalizedCachedDays} abgeschlossene Tage gecacht`;
    }

    renderDevices(status.telemetryDevices || []);
  }

  function renderDevices(devices) {
    const section = $('devicesSection');
    const grid = $('devicesGrid');
    if (!section || !grid) return;
    if (!devices || devices.length === 0) {
      section.classList.add('hidden');
      grid.innerHTML = '';
      return;
    }
    section.classList.remove('hidden');
    grid.innerHTML = '';

    const sorted = devices.slice().sort((a, b) => (b.isWatch ? 1 : 0) - (a.isWatch ? 1 : 0));
    for (const dev of sorted) {
      const card = document.createElement('article');
      card.className = 'device-card';
      const metricId = dev.isWatch ? 'watch_battery' : 'phone_battery';
      card.onclick = () => openDetail(metricId, 'day', todayKey());

      const bat = dev.battery || {};
      const lvl = bat.levelPct != null ? `${bat.levelPct}%` : '—';
      const chargeIcon = bat.charging ? ' ⚡' : '';
      const temp = bat.temperatureC != null ? `${bat.temperatureC.toFixed(1)} °C` : '—';
      const volt = bat.voltageMv != null ? `${(bat.voltageMv / 1000).toFixed(2)} V` : '—';
      const health = bat.healthLabel || bat.sysHealth || '—';
      const cycles = bat.cycleCount != null ? `${bat.cycleCount} Zyklen` : 'k. A.';
      const updated = dev.updatedAtMs
        ? new Date(dev.updatedAtMs).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
        : '—';

      card.innerHTML = `
        <div class="device-card-head">
          <div>
            <div class="device-card-title">${dev.name || dev.id}</div>
            <div class="muted">${dev.osVersion || 'Android'} · Build ${dev.buildId || '—'}</div>
          </div>
          <div class="device-battery-badge">${lvl}${chargeIcon}</div>
        </div>
        <div class="device-meta-grid">
          <div>Akku-Gesundheit: <strong>${health}</strong></div>
          <div>Ladezyklen: <strong>${cycles}</strong></div>
          <div>Temperatur / Spannung: <strong>${temp} · ${volt}</strong></div>
          <div>Sicherheitspatch: <strong>${dev.securityPatch || '—'}</strong></div>
          <div>Status: <strong>${bat.statusLabel || '—'}</strong></div>
          <div>Stand: <strong>${updated}</strong> · Verlauf ↗</div>
        </div>
      `;
      grid.appendChild(card);
    }
  }

  // Overview
  async function loadOverview() {
    const res = await fetch(`/api/overview?days=${state.overviewDays}`);
    const data = await res.json();
    state.overview = data;
    renderOverview(data);
  }

  function disposeMiniCharts() {
    for (const ch of miniCharts.values()) {
      ch.dispose();
    }
    miniCharts.clear();
  }

  function renderOverview(data) {
    disposeMiniCharts();
    const primaryGrid = $('primaryGrid');
    const secondaryGrid = $('secondaryGrid');
    const emptyChips = $('emptyMetricsChips');
    primaryGrid.innerHTML = '';
    secondaryGrid.innerHTML = '';
    emptyChips.innerHTML = '';

    const hasAnyData = data.stats.totalRecords > 0;
    $('emptyHero').classList.toggle('hidden', hasAnyData);

    const primaryCards = data.cards.filter((c) => c.category === 'primary');
    const secondaryWithData = data.cards.filter((c) => c.category !== 'primary' && c.hasData);
    const emptyOthers = data.cards.filter((c) => c.category !== 'primary' && !c.hasData);

    for (const card of primaryCards) {
      primaryGrid.appendChild(createMetricCardEl(card));
    }

    $('secondarySection').classList.toggle('hidden', secondaryWithData.length === 0);
    for (const card of secondaryWithData) {
      secondaryGrid.appendChild(createMetricCardEl(card));
    }

    $('emptyMetricsSection').classList.toggle('hidden', emptyOthers.length === 0);
    for (const card of emptyOthers) {
      const chip = document.createElement('button');
      chip.className = 'metric-chip';
      chip.innerHTML = `<span class="metric-dot" style="background:${card.color}"></span><span>${card.label}</span>`;
      chip.onclick = () => openDetail(card.id, 'day', todayKey());
      emptyChips.appendChild(chip);
    }
  }

  function createMetricCardEl(card) {
    const el = document.createElement('article');
    el.className = 'metric-card';
    el.onclick = () => openDetail(card.id, 'day', card.latestDay || todayKey());

    const valStr = card.summaryValue != null
      ? formatMetricValue(card.summaryValue, card.unit)
      : '—';

    el.innerHTML = `
      <div class="metric-card-head">
        <div class="metric-title-row">
          <span class="metric-dot" style="background:${card.color}"></span>
          <span class="metric-title">${card.label}</span>
        </div>
        <span class="metric-open-hint">Details ↗</span>
      </div>
      <div class="metric-value-row">
        <div class="metric-value">${valStr}</div>
        <div class="metric-sub">${card.summarySub || 'Noch keine Werte'}</div>
      </div>
      <div class="mini-chart" id="mini-${card.id}"></div>
    `;

    requestAnimationFrame(() => {
      const dom = document.getElementById(`mini-${card.id}`);
      if (!dom) return;
      const chart = echarts.init(dom, null, { renderer: 'canvas' });
      miniCharts.set(card.id, chart);
      chart.setOption(buildMiniChartOption(card));
    });

    return el;
  }

  function buildMiniChartOption(card) {
    const labels = card.series.map((p) => p.label);
    const common = {
      animation: false,
      grid: { left: 36, right: 10, top: 12, bottom: 24 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: '#111827',
        borderColor: '#2c3b55',
        textStyle: { color: '#f7f8fb', fontSize: 12 }
      },
      xAxis: {
        type: 'category',
        data: labels,
        axisLine: { lineStyle: { color: '#1d2738' } },
        axisLabel: { color: '#6f7f99', fontSize: 10 }
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: '#151e2d' } },
        axisLabel: { color: '#6f7f99', fontSize: 10 }
      }
    };

    if (card.chartType === 'sleep') {
      const hasStages = card.series.some((p) => (p.deepMin || 0) + (p.remMin || 0) + (p.lightMin || 0) > 0);
      if (hasStages) {
        return {
          ...common,
          yAxis: {
            ...common.yAxis,
            axisLabel: { color: '#6f7f99', fontSize: 10, formatter: (v) => `${Math.round(v / 60)}h` }
          },
          series: [
            { name: 'Tief', type: 'bar', stack: 'sleep', data: card.series.map((p) => p.deepMin ?? null), itemStyle: { color: '#6366f1' } },
            { name: 'REM', type: 'bar', stack: 'sleep', data: card.series.map((p) => p.remMin ?? null), itemStyle: { color: '#a855f7' } },
            { name: 'Leicht', type: 'bar', stack: 'sleep', data: card.series.map((p) => p.lightMin ?? null), itemStyle: { color: '#69b7ff' } }
          ]
        };
      }
      return {
        ...common,
        yAxis: {
          ...common.yAxis,
          axisLabel: { color: '#6f7f99', fontSize: 10, formatter: (v) => `${Math.round(v / 60)}h` }
        },
        series: [{
          name: 'Schlaf',
          type: 'bar',
          data: card.series.map((p) => p.value),
          itemStyle: { color: card.color, borderRadius: [4, 4, 0, 0] }
        }]
      };
    }

    if (card.chartType === 'line_range') {
      return {
        ...common,
        series: [
          {
            name: 'Max',
            type: 'line',
            smooth: true,
            symbol: 'none',
            lineStyle: { width: 1, type: 'dashed', color: 'rgba(255,93,115,0.45)' },
            data: card.series.map((p) => p.max ?? null)
          },
          {
            name: 'Ø Puls',
            type: 'line',
            smooth: true,
            symbolSize: 5,
            lineStyle: { width: 2.5, color: card.color },
            itemStyle: { color: card.color },
            areaStyle: { color: 'rgba(255,93,115,0.12)' },
            data: card.series.map((p) => p.value)
          },
          {
            name: 'Min',
            type: 'line',
            smooth: true,
            symbol: 'none',
            lineStyle: { width: 1, type: 'dashed', color: 'rgba(105,183,255,0.5)' },
            data: card.series.map((p) => p.min ?? null)
          }
        ]
      };
    }

    if (card.chartType === 'blood_pressure') {
      return {
        ...common,
        series: [
          { name: 'Systolisch', type: 'line', smooth: true, itemStyle: { color: '#fb7185' }, data: card.series.map((p) => p.value) },
          { name: 'Diastolisch', type: 'line', smooth: true, itemStyle: { color: '#69b7ff' }, data: card.series.map((p) => p.diastolic ?? null) }
        ]
      };
    }

    if (card.chartType === 'bar') {
      return {
        ...common,
        series: [{
          name: card.label,
          type: 'bar',
          data: card.series.map((p) => p.value),
          itemStyle: { color: card.color, borderRadius: [4, 4, 0, 0] }
        }]
      };
    }

    return {
      ...common,
      series: [{
        name: card.label,
        type: 'line',
        smooth: true,
        symbolSize: 5,
        lineStyle: { width: 2.2, color: card.color },
        itemStyle: { color: card.color },
        areaStyle: { color: `${card.color}22` },
        data: card.series.map((p) => p.value)
      }]
    };
  }

  // Detail View
  function openDetail(metricId, gran = 'day', dateStr = todayKey()) {
    state.view = 'detail';
    state.detail.metric = metricId;
    state.detail.granularity = gran;
    state.detail.date = defaultDateForGranularity(gran, dateStr);

    $('overviewView').classList.add('hidden');
    $('detailView').classList.remove('hidden');

    syncGranularityButtons();
    loadDetail(true, false);
  }

  function backToOverview() {
    state.view = 'overview';
    $('detailView').classList.add('hidden');
    $('overviewView').classList.remove('hidden');
    if (detailChart) {
      detailChart.dispose();
      detailChart = null;
    }
    loadOverview();
  }

  function syncGranularityButtons() {
    document.querySelectorAll('#granularityGroup .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.gran === state.detail.granularity);
    });
  }

  async function loadDetail(ensureFromDevice = true, forceRefresh = false) {
    const { metric, granularity, date } = state.detail;
    $('periodLabel').textContent = formatPeriodLabel(granularity, date);
    $('detailSourceBadge').textContent = ensureFromDevice && state.status?.connected
      ? 'Prüfe SQLite-Cache & Smartphone…'
      : 'Aus lokalem SQLite-Cache';

    const params = new URLSearchParams({
      metric,
      granularity,
      date,
      ensure: ensureFromDevice ? '1' : '0',
      force: forceRefresh ? '1' : '0'
    });
    const res = await fetch(`/api/series?${params.toString()}`);
    const data = await res.json();
    state.detail.data = data;
    renderDetail(data);
  }

  function renderDetail(data) {
    const meta = data.metric;
    $('detailTitle').textContent = meta.label;
    $('detailSubtitle').textContent = meta.description;
    $('periodLabel').textContent = formatPeriodLabel(data.bounds.granularity, data.bounds.key);

    if (data.syncResult?.synced && !data.syncResult.fromCache && data.syncResult.recordsFetched > 0) {
      $('detailSourceBadge').textContent = `Neu geladen (+${data.syncResult.recordsFetched} Datensätze) & gecacht`;
    } else if (state.status?.connected) {
      $('detailSourceBadge').textContent = 'SQLite-Cache aktuell';
    } else {
      $('detailSourceBadge').textContent = 'Offline-Ansicht (SQLite-Cache)';
    }

    // KPIs
    const kpiWrap = $('detailKpiStrip');
    kpiWrap.innerHTML = '';
    if (data.kpis) {
      const main = document.createElement('div');
      main.className = 'kpi-card primary';
      main.innerHTML = `<div class="kpi-label">${data.kpis.primaryLabel}</div><div class="kpi-value">${data.kpis.primaryValue}</div>`;
      kpiWrap.appendChild(main);
      for (const item of data.kpis.items || []) {
        const card = document.createElement('div');
        card.className = 'kpi-card';
        card.innerHTML = `<div class="kpi-label">${item.label}</div><div class="kpi-value">${item.value}</div>`;
        kpiWrap.appendChild(card);
      }
    }

    // Main Detail Chart
    if (detailChart) {
      detailChart.dispose();
    }
    detailChart = echarts.init($('detailChart'), null, { renderer: 'canvas' });
    const option = buildDetailChartOption(data);
    detailChart.setOption(option);

    // Click to drill down: Year -> Month -> Day!
    detailChart.off('click');
    detailChart.on('click', (params) => {
      if (data.bounds.granularity === 'year') {
        const pt = data.points[params.dataIndex];
        if (pt?.month) {
          state.detail.granularity = 'month';
          state.detail.date = pt.month;
          syncGranularityButtons();
          loadDetail(true, false);
        }
      } else if (data.bounds.granularity === 'month') {
        const pt = data.points[params.dataIndex];
        if (pt?.day) {
          state.detail.granularity = 'day';
          state.detail.date = pt.day;
          syncGranularityButtons();
          loadDetail(true, false);
        }
      }
    });

    $('detailChartHint').textContent =
      data.bounds.granularity === 'year'
        ? 'Klicke auf einen Monat, um in die Monatsansicht zu zoomen'
        : data.bounds.granularity === 'month'
          ? 'Klicke auf einen Tag, um in den Tagesverlauf zu zoomen'
          : 'Mausrad / Slider zum Zoomen im Tagesverlauf';

    renderDetailTable(data);
  }

  function buildDetailChartOption(data) {
    const meta = data.metric;
    const gran = data.bounds.granularity;

    const baseTooltip = {
      trigger: 'axis',
      backgroundColor: '#111827',
      borderColor: '#2c3b55',
      textStyle: { color: '#f7f8fb' }
    };

    // DAY SLEEP HYPNOGRAM
    if (gran === 'day' && data.mode === 'sleep_day') {
      const segments = [];
      const stageRows = [
        { code: 5, label: 'Tiefschlaf', row: 0, color: '#6366f1' },
        { code: 4, label: 'Leichtschlaf', row: 1, color: '#69b7ff' },
        { code: 6, label: 'REM', row: 2, color: '#a855f7' },
        { code: 1, label: 'Wach', row: 3, color: '#fbbf24' }
      ];
      const mapStageRow = (code) => {
        if (code === 5) return stageRows[0];
        if (code === 4 || code === 2) return stageRows[1];
        if (code === 6) return stageRows[2];
        return stageRows[3];
      };

      for (const s of data.sessions || []) {
        if (s.stages && s.stages.length > 0) {
          for (const st of s.stages) {
            const info = mapStageRow(st.stage);
            segments.push({
              name: st.stageLabel || info.label,
              value: [info.row, st.startMs, st.endMs, Math.round((st.endMs - st.startMs) / 60000)],
              itemStyle: { color: info.color }
            });
          }
        } else {
          segments.push({
            name: 'Schlaf',
            value: [1, s.startMs, s.endMs, Math.round(s.durationMin)],
            itemStyle: { color: '#8b7dff' }
          });
        }
      }

      if (segments.length === 0) {
        return emptyChartOption('Keine Schlafdaten für diesen Tag im Cache');
      }

      const minTs = Math.min(...segments.map((s) => s.value[1]));
      const maxTs = Math.max(...segments.map((s) => s.value[2]));

      return {
        animation: true,
        tooltip: {
          backgroundColor: '#111827',
          borderColor: '#2c3b55',
          textStyle: { color: '#f7f8fb' },
          formatter: (p) => {
            const v = p.value;
            const t1 = new Date(v[1]).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
            const t2 = new Date(v[2]).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
            return `<strong>${p.name}</strong><br/>${t1} – ${t2} (${v[3]} Min)`;
          }
        },
        grid: { left: 95, right: 24, top: 24, bottom: 56 },
        dataZoom: [
          { type: 'inside', xAxisIndex: 0 },
          { type: 'slider', xAxisIndex: 0, height: 22, bottom: 8, borderColor: '#1d2738', fillerColor: 'rgba(105,183,255,0.18)' }
        ],
        xAxis: {
          type: 'time',
          min: minTs,
          max: maxTs,
          axisLine: { lineStyle: { color: '#1d2738' } },
          axisLabel: { color: '#a8b5c9' }
        },
        yAxis: {
          type: 'category',
          data: stageRows.map((r) => r.label),
          axisLine: { lineStyle: { color: '#1d2738' } },
          axisLabel: { color: '#f7f8fb', fontWeight: 600 },
          splitLine: { show: true, lineStyle: { color: '#151e2d' } }
        },
        series: [{
          type: 'custom',
          renderItem: (params, api) => {
            const row = api.value(0);
            const start = api.coord([api.value(1), row]);
            const end = api.coord([api.value(2), row]);
            const h = api.size([0, 1])[1] * 0.56;
            return {
              type: 'rect',
              shape: {
                x: start[0],
                y: start[1] - h / 2,
                width: Math.max(2, end[0] - start[0]),
                height: h,
                r: 4
              },
              style: api.style()
            };
          },
          encode: { x: [1, 2], y: 0 },
          data: segments
        }]
      };
    }

    // DAY INTRADAY LINE (Heart rate, HRV, SpO2, etc.)
    if (gran === 'day' && data.mode === 'intraday_line') {
      if (!data.points || data.points.length === 0) {
        return emptyChartOption(`Keine ${meta.label}-Daten für diesen Tag`);
      }
      return {
        animation: true,
        tooltip: {
          ...baseTooltip,
          formatter: (items) => {
            const p = items[0];
            const t = new Date(p.value[0]).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            return `${t}<br/><strong>${formatMetricValue(p.value[1], meta.unit)}</strong>`;
          }
        },
        grid: { left: 56, right: 24, top: 24, bottom: 60 },
        dataZoom: [
          { type: 'inside', xAxisIndex: 0 },
          { type: 'slider', xAxisIndex: 0, height: 22, bottom: 8, borderColor: '#1d2738', fillerColor: 'rgba(105,183,255,0.18)' }
        ],
        xAxis: {
          type: 'time',
          min: data.bounds.startMs,
          max: data.bounds.endMs,
          axisLine: { lineStyle: { color: '#1d2738' } },
          axisLabel: { color: '#a8b5c9' }
        },
        yAxis: {
          type: 'value',
          scale: true,
          splitLine: { lineStyle: { color: '#151e2d' } },
          axisLabel: { color: '#a8b5c9' }
        },
        series: [{
          name: meta.label,
          type: 'line',
          showSymbol: data.points.length < 80,
          symbolSize: 6,
          smooth: 0.15,
          lineStyle: { width: 2, color: meta.color },
          itemStyle: { color: meta.color },
          areaStyle: { color: `${meta.color}20` },
          data: data.points.map((p) => [p.ts, p.value])
        }]
      };
    }

    // DAY BLOOD PRESSURE
    if (gran === 'day' && data.mode === 'intraday_bp') {
      if (!data.points || data.points.length === 0) {
        return emptyChartOption('Keine Blutdruckmessungen für diesen Tag');
      }
      return {
        animation: true,
        tooltip: baseTooltip,
        legend: { top: 0, textStyle: { color: '#a8b5c9' } },
        grid: { left: 56, right: 24, top: 36, bottom: 44 },
        xAxis: { type: 'time', axisLine: { lineStyle: { color: '#1d2738' } }, axisLabel: { color: '#a8b5c9' } },
        yAxis: { type: 'value', scale: true, splitLine: { lineStyle: { color: '#151e2d' } }, axisLabel: { color: '#a8b5c9' } },
        series: [
          { name: 'Systolisch', type: 'line', symbolSize: 8, itemStyle: { color: '#fb7185' }, data: data.points.map((p) => [p.ts, p.value]) },
          { name: 'Diastolisch', type: 'line', symbolSize: 8, itemStyle: { color: '#69b7ff' }, data: data.points.map((p) => [p.ts, p.diastolic]) }
        ]
      };
    }

    // DAY HOURLY BAR (Steps, Calories, Distance, Floors, Exercise, Hydration)
    if (gran === 'day' && data.mode === 'hourly_bar') {
      return {
        animation: true,
        tooltip: baseTooltip,
        grid: { left: 56, right: 24, top: 24, bottom: 36 },
        xAxis: {
          type: 'category',
          data: data.points.map((p) => p.label),
          axisLine: { lineStyle: { color: '#1d2738' } },
          axisLabel: { color: '#a8b5c9' }
        },
        yAxis: {
          type: 'value',
          splitLine: { lineStyle: { color: '#151e2d' } },
          axisLabel: { color: '#a8b5c9' }
        },
        series: [{
          name: meta.label,
          type: 'bar',
          data: data.points.map((p) => p.value),
          itemStyle: { color: meta.color, borderRadius: [4, 4, 0, 0] }
        }]
      };
    }

    // MONTH or YEAR AGGREGATED VIEW
    const points = data.points || [];
    const labels = points.map((p) => (gran === 'month' ? p.day.slice(8) : p.label));
    const hasValues = points.some((p) => p.value != null);
    if (!hasValues) {
      return emptyChartOption(`Keine ${meta.label}-Daten in diesem Zeitraum`);
    }

    if (meta.chartType === 'sleep') {
      const hasStages = points.some((p) => (p.deepMin || 0) + (p.remMin || 0) + (p.lightMin || 0) > 0);
      return {
        animation: true,
        tooltip: {
          ...baseTooltip,
          formatter: (items) => {
            const idx = items[0].dataIndex;
            const pt = points[idx];
            const head = gran === 'month' ? pt.day : `${pt.label} (${pt.activeDays || 0} Nächte)`;
            let html = `<strong>${head}</strong><br/>Gesamt: ${formatDuration(pt.value)}`;
            if (hasStages) {
              html += `<br/>Tief: ${formatDuration(pt.deepMin || 0)} · REM: ${formatDuration(pt.remMin || 0)} · Leicht: ${formatDuration(pt.lightMin || 0)}`;
            }
            return html;
          }
        },
        legend: hasStages ? { top: 0, textStyle: { color: '#a8b5c9' } } : undefined,
        grid: { left: 56, right: 24, top: 36, bottom: 36 },
        xAxis: { type: 'category', data: labels, axisLine: { lineStyle: { color: '#1d2738' } }, axisLabel: { color: '#a8b5c9' } },
        yAxis: {
          type: 'value',
          splitLine: { lineStyle: { color: '#151e2d' } },
          axisLabel: { color: '#a8b5c9', formatter: (v) => `${(v / 60).toFixed(0)}h` }
        },
        series: hasStages
          ? [
              { name: 'Tiefschlaf', type: 'bar', stack: 'sleep', itemStyle: { color: '#6366f1' }, data: points.map((p) => p.deepMin ?? null) },
              { name: 'REM', type: 'bar', stack: 'sleep', itemStyle: { color: '#a855f7' }, data: points.map((p) => p.remMin ?? null) },
              { name: 'Leichtschlaf', type: 'bar', stack: 'sleep', itemStyle: { color: '#69b7ff' }, data: points.map((p) => p.lightMin ?? null) },
              { name: 'Wach', type: 'bar', stack: 'sleep', itemStyle: { color: '#fbbf24' }, data: points.map((p) => p.awakeMin ?? null) }
            ]
          : [{ name: 'Schlaf', type: 'bar', itemStyle: { color: meta.color, borderRadius: [5, 5, 0, 0] }, data: points.map((p) => p.value) }]
      };
    }

    if (meta.chartType === 'line_range') {
      return {
        animation: true,
        tooltip: baseTooltip,
        legend: { top: 0, textStyle: { color: '#a8b5c9' } },
        grid: { left: 56, right: 24, top: 36, bottom: 36 },
        xAxis: { type: 'category', data: labels, axisLine: { lineStyle: { color: '#1d2738' } }, axisLabel: { color: '#a8b5c9' } },
        yAxis: { type: 'value', scale: true, splitLine: { lineStyle: { color: '#151e2d' } }, axisLabel: { color: '#a8b5c9' } },
        series: [
          { name: 'Maximum', type: 'line', smooth: true, symbolSize: 5, lineStyle: { type: 'dashed', color: 'rgba(255,93,115,0.55)' }, itemStyle: { color: '#ff8da0' }, data: points.map((p) => p.max ?? null) },
          { name: 'Durchschnitt', type: 'line', smooth: true, symbolSize: 7, lineStyle: { width: 3, color: meta.color }, itemStyle: { color: meta.color }, areaStyle: { color: 'rgba(255,93,115,0.14)' }, data: points.map((p) => p.value) },
          { name: 'Minimum', type: 'line', smooth: true, symbolSize: 5, lineStyle: { type: 'dashed', color: 'rgba(105,183,255,0.6)' }, itemStyle: { color: '#69b7ff' }, data: points.map((p) => p.min ?? null) }
        ]
      };
    }

    if (meta.chartType === 'blood_pressure') {
      return {
        animation: true,
        tooltip: baseTooltip,
        legend: { top: 0, textStyle: { color: '#a8b5c9' } },
        grid: { left: 56, right: 24, top: 36, bottom: 36 },
        xAxis: { type: 'category', data: labels, axisLine: { lineStyle: { color: '#1d2738' } }, axisLabel: { color: '#a8b5c9' } },
        yAxis: { type: 'value', scale: true, splitLine: { lineStyle: { color: '#151e2d' } }, axisLabel: { color: '#a8b5c9' } },
        series: [
          { name: 'Systolisch', type: 'line', smooth: true, itemStyle: { color: '#fb7185' }, data: points.map((p) => p.value) },
          { name: 'Diastolisch', type: 'line', smooth: true, itemStyle: { color: '#69b7ff' }, data: points.map((p) => p.diastolic ?? null) }
        ]
      };
    }

    if (meta.chartType === 'bar') {
      return {
        animation: true,
        tooltip: baseTooltip,
        grid: { left: 56, right: 24, top: 24, bottom: 36 },
        xAxis: { type: 'category', data: labels, axisLine: { lineStyle: { color: '#1d2738' } }, axisLabel: { color: '#a8b5c9' } },
        yAxis: { type: 'value', splitLine: { lineStyle: { color: '#151e2d' } }, axisLabel: { color: '#a8b5c9' } },
        series: [{
          name: meta.label,
          type: 'bar',
          data: points.map((p) => p.value),
          itemStyle: { color: meta.color, borderRadius: [5, 5, 0, 0] }
        }]
      };
    }

    return {
      animation: true,
      tooltip: baseTooltip,
      grid: { left: 56, right: 24, top: 24, bottom: 36 },
      xAxis: { type: 'category', data: labels, axisLine: { lineStyle: { color: '#1d2738' } }, axisLabel: { color: '#a8b5c9' } },
      yAxis: { type: 'value', scale: true, splitLine: { lineStyle: { color: '#151e2d' } }, axisLabel: { color: '#a8b5c9' } },
      series: [{
        name: meta.label,
        type: 'line',
        smooth: true,
        symbolSize: 7,
        lineStyle: { width: 2.5, color: meta.color },
        itemStyle: { color: meta.color },
        areaStyle: { color: `${meta.color}22` },
        data: points.map((p) => p.value)
      }]
    };
  }

  function emptyChartOption(text) {
    return {
      title: {
        text,
        left: 'center',
        top: 'middle',
        textStyle: { color: '#6f7f99', fontSize: 15, fontWeight: 500 }
      }
    };
  }

  function renderDetailTable(data) {
    const card = $('detailTableCard');
    const wrap = $('detailTableWrap');
    const title = $('detailTableTitle');

    if (data.sessions && data.sessions.length > 0) {
      card.classList.remove('hidden');
      title.textContent = data.metric.id === 'sleep' ? 'Schlaf-Sessions' : 'Trainingseinheiten';
      const rowsHtml = data.sessions.map((s) => {
        const start = new Date(s.startMs).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
        const end = new Date(s.endMs).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
        const dur = formatDuration(s.durationMin ?? s.value);
        const extra = s.stageSummary
          ? `Tief ${formatDuration(s.stageSummary.deep)} · REM ${formatDuration(s.stageSummary.rem)} · Leicht ${formatDuration(s.stageSummary.light)}`
          : (s.notes || s.source || '—');
        return `<tr><td>${s.title || data.metric.label}</td><td>${start} – ${end}</td><td>${dur}</td><td>${extra}</td></tr>`;
      }).join('');
      wrap.innerHTML = `<table class="data-table"><thead><tr><th>Typ</th><th>Zeitraum</th><th>Dauer</th><th>Details</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
      return;
    }

    if (data.bounds.granularity === 'year' || data.bounds.granularity === 'month') {
      const nonNull = (data.points || []).filter((p) => p.value != null);
      if (nonNull.length > 0) {
        card.classList.remove('hidden');
        title.textContent = data.bounds.granularity === 'year' ? 'Monatswerte' : 'Tageswerte';
        const rowsHtml = nonNull.slice().reverse().map((p) => {
          const key = p.day || p.month;
          const val = formatMetricValue(p.value, data.metric.unit);
          const extra = p.min != null && p.max != null
            ? `Min ${formatMetricValue(p.min, data.metric.unit)} · Max ${formatMetricValue(p.max, data.metric.unit)}`
            : p.dailyAvg != null
              ? `Ø ${formatMetricValue(p.dailyAvg, data.metric.unit)}/Tag (${p.activeDays} Tage)`
              : `${p.count || 0} Einträge`;
          return `<tr><td>${key}</td><td><strong>${val}</strong></td><td>${extra}</td></tr>`;
        }).join('');
        wrap.innerHTML = `<table class="data-table"><thead><tr><th>Zeitraum</th><th>Wert</th><th>Details</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
        return;
      }
    }

    card.classList.add('hidden');
    wrap.innerHTML = '';
  }

  // Event bindings
  $('brandHomeBtn').onclick = () => {
    if (state.view !== 'overview') backToOverview();
  };
  $('backBtn').onclick = backToOverview;

  $('lanUrlBtn').onclick = async () => {
    const url = $('lanUrlBtn').dataset.url || location.origin;
    try {
      await navigator.clipboard.writeText(url);
      showToast(`URL kopiert: ${url}`);
    } catch {
      showToast(`Handy-URL: ${url}`);
    }
  };

  $('syncRecentBtn').onclick = async () => {
    await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ days: 30, force: false })
    });
    showToast('Synchronisiere fehlende Tage (30 Tage)…');
  };

  $('syncYearBtn').onclick = async () => {
    await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ days: 365, force: false })
    });
    showToast('Lade fehlende Verlaufsdaten (365 Tage)…');
  };

  document.querySelectorAll('#overviewRangeGroup .seg-btn').forEach((btn) => {
    btn.onclick = () => {
      state.overviewDays = Number(btn.dataset.days);
      document.querySelectorAll('#overviewRangeGroup .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      loadOverview();
    };
  });

  document.querySelectorAll('#granularityGroup .seg-btn').forEach((btn) => {
    btn.onclick = () => {
      const nextGran = btn.dataset.gran;
      state.detail.granularity = nextGran;
      state.detail.date = defaultDateForGranularity(nextGran, state.detail.date);
      syncGranularityButtons();
      loadDetail(true, false);
    };
  });

  $('prevPeriodBtn').onclick = () => {
    state.detail.date = shiftPeriod(state.detail.granularity, state.detail.date, -1);
    loadDetail(true, false);
  };

  $('nextPeriodBtn').onclick = () => {
    state.detail.date = shiftPeriod(state.detail.granularity, state.detail.date, 1);
    loadDetail(true, false);
  };

  $('todayPeriodBtn').onclick = () => {
    state.detail.date = defaultDateForGranularity(state.detail.granularity, todayKey());
    loadDetail(true, false);
  };

  $('forceRefreshPeriodBtn').onclick = () => {
    loadDetail(true, true);
  };

  $('refreshDevicesBtn').onclick = async () => {
    const res = await fetch('/api/telemetry/refresh', { method: 'POST' }).then((r) => r.json());
    renderDevices(res.devices || []);
    showToast(`Geräte-Telemetrie aktualisiert (${res.devices?.length || 0} Gerät(e))`);
  };

  window.addEventListener('resize', () => {
    for (const ch of miniCharts.values()) ch.resize();
    if (detailChart) detailChart.resize();
  });

  // Boot
  (async function init() {
    connectUiSocket();
    const st = await fetch('/api/status').then((r) => r.json());
    applyStatus(st);
    await loadOverview();
  })();
})();
