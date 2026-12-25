// public/js/app/stats-04-charts-tables.js — extracted console statistics methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _statsTabRenderers: {
      daily: ['_renderDailyCharts', '_renderDailyTable'],
      hourly: ['_renderHourlyChart'],
      model: ['_renderModelCharts', '_renderModelTable'],
      apikey: ['_renderApiKeyChart', '_renderApiKeyTable'],
      source: ['_renderSourceCharts', '_renderSourceTable', '_renderSourceModelTable']
    },

    _visibleStatsTab() {
      const ids = ['statsTabOverview', 'statsTabDaily', 'statsTabHourly', 'statsTabModel', 'statsTabApikey', 'statsTabSource', 'statsTabMulti', 'statsTabLatency', 'statsTabMessages', 'statsTabLogs'];
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el && el.style.display !== 'none') return id.slice(8).charAt(0).toLowerCase() + id.slice(9);
      }
      return 'overview';
    },

    _renderStatsTabGroup(tab) {
      if (!this._statsData) return false;
      if (tab === 'overview') {
        this._renderStatsOverview();
        this._renderOverviewInsights();
        return true;
      }
      const fns = this._statsTabRenderers?.[tab];
      if (!fns) return false;
      this._statsTabDirty?.delete(tab);
      for (const fn of fns) this[fn]?.();
      return true;
    },

    _ensureStatsTabRendered(tab) {
      if (!this._statsData || !this._statsTabRenderers?.[tab]) return false;
      if (this._statsTabDirty && !this._statsTabDirty.has(tab)) return false;
      return this._renderStatsTabGroup(tab);
    },

    _runWhenStatsChartReady(fn) {
      if (typeof Chart !== 'undefined') { fn(); return; }
      let pending = this._statsChartPromise;
      if (!pending) {
        pending = window.CrewRouterConsoleBoot?.loadChart?.() || null;
        this._statsChartPromise = pending;
      }
      if (pending && typeof pending.then === 'function') pending.then(fn, fn);
      else fn();
    },

    _glassChartOptions(options, type, style) {
      const token = (name, fallback) => () => style.getPropertyValue(name).trim() || fallback;
      const family = style.getPropertyValue('--lg-font').trim() || undefined;
      const font = (base, size, weight) => ({ ...(base || {}), family, size: base?.size ?? size, ...(weight ? { weight } : {}) });
      const text = token('--lg-fg-secondary', '#8e8e93');
      const opts = { ...(options || {}) };
      const plugins = { ...(opts.plugins || {}) };
      const labels = plugins.legend?.labels || {};
      plugins.legend = {
        ...(plugins.legend || {}),
        labels: { ...labels, color: text, usePointStyle: true, pointStyle: 'circle', boxWidth: 8, boxHeight: 8, padding: labels.padding ?? 14, font: font(labels.font, 11) }
      };
      plugins.tooltip = {
        backgroundColor: token('--lg-tooltip-bg', 'rgba(29, 29, 31, 0.9)'),
        titleColor: token('--lg-tooltip-fg', '#fff'),
        bodyColor: token('--lg-tooltip-fg', '#fff'),
        footerColor: token('--lg-tooltip-fg', '#fff'),
        borderWidth: 0, cornerRadius: 12, padding: 10, boxPadding: 4, caretSize: 0, caretPadding: 10, usePointStyle: true,
        titleFont: { family, size: 12, weight: '600' }, bodyFont: { family, size: 12 }, footerFont: { family, size: 11 },
        ...(plugins.tooltip || {})
      };
      opts.plugins = plugins;
      if (type === 'doughnut' || type === 'pie') {
        if (type === 'doughnut') opts.cutout = '64%';
        return opts;
      }
      const scales = { ...(opts.scales || {}) };
      if (type === 'line' || type === 'bar') {
        scales.x = scales.x || {};
        scales.y = scales.y || {};
      }
      Object.keys(scales).forEach((id) => {
        const scale = { ...scales[id] };
        scale.ticks = { ...(scale.ticks || {}), color: text, padding: 6, font: font(scale.ticks?.font, 11) };
        if (scale.grid?.display !== false) scale.grid = { ...(scale.grid || {}), color: token('--lg-divider', 'rgba(0, 0, 0, 0.08)'), drawTicks: false };
        scale.border = { ...(scale.border || {}), display: false };
        if (scale.title) scale.title = { ...scale.title, color: text, font: font(scale.title.font, 11, '600') };
        scales[id] = scale;
      });
      opts.scales = scales;
      return opts;
    },

    _watchGlassChartTheme() {
      if (this._glassChartThemeObserver || typeof MutationObserver === 'undefined') return;
      let frame = 0;
      this._glassChartThemeObserver = new MutationObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => this._restyleGlassCharts());
      });
      this._glassChartThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-blora-color-scheme', 'data-palette', 'data-skin'] });
    },

    _restyleGlassCharts() {
      if (typeof Chart === 'undefined') return;
      this._chartColorsCache = null;
      this._statsStyleCache = typeof WeakMap === 'function' ? new WeakMap() : null;
      Object.values(Chart.instances || {}).forEach((chart) => {
        const scope = chart.canvas?.closest?.('.lg-page');
        if (!scope) return;
        const style = getComputedStyle(scope);
        chart.data.datasets.forEach((ds) => {
          if (ds.$crColors) Object.assign(ds, this._glassChartDataset({ ...ds, ...ds.$crColors }, chart.config.type, style));
        });
        chart.update('none');
      });
    },

    _chartPalette() {
      return ['var(--status-info, #2563eb)', 'var(--chart-2, #a855f7)', 'var(--status-success, #16a34a)', 'var(--status-warn, #d97706)', 'var(--status-danger, #dc2626)', 'var(--cyan, #06b6d4)', 'var(--pink, #ec4899)', 'var(--chart-8, #14b8a6)'];
    },

    _lineChartOpts(yLabel) {
      const c = this._getChartColors();
      return {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { mode: 'index', intersect: false } },
        scales: {
          x: { ticks: { color: c.text, font: { size: 10 }, maxTicksLimit: 15 }, grid: { display: false } },
          y: { ticks: { color: c.text, font: { size: 10 } }, grid: { color: c.border }, title: { display: !!yLabel, text: yLabel || '', color: c.text } }
        },
        interaction: { mode: 'nearest', axis: 'x', intersect: false }
      };
    },

    _renderDailyCharts() {
      const d = this._statsData;
      if (!d || !d.daily || d.daily.length === 0 || typeof Chart === 'undefined') return;
      const rows = d.daily;
      const labels = rows.map(r => CRTime.formatDate(r.date));
      const requests = rows.map(r => parseInt(r.requests || 0));
      const tokens = rows.map(r => parseInt(r.tokens || 0));
      const costs = rows.map(r => parseFloat(r.cost || 0));
      const latencies = rows.map(r => Math.round(parseFloat(r.avg_latency || 0)));

      this._upsertChart('_uDailyReqChart', document.getElementById('userDailyRequestsChart'), 'line', {
        labels, datasets: [{ label: t('请求数'), data: requests, borderColor: 'var(--info)', backgroundColor: 'rgba(59,130,246,0.15)', fill: true, tension: 0.4, pointRadius: 3, pointHoverRadius: 6 }]
      }, this._lineChartOpts());

      this._upsertChart('_uDailyTokChart', document.getElementById('userDailyTokensChart'), 'line', {
        labels, datasets: [{ label: 'Token', data: tokens, borderColor: 'var(--purple)', backgroundColor: 'rgba(139,92,246,0.15)', fill: true, tension: 0.4, pointRadius: 3, pointHoverRadius: 6 }]
      }, this._lineChartOpts());

      this._upsertChart('_uDailyCostChart', document.getElementById('userDailyCostChart'), 'line', {
        labels, datasets: [{ label: t('积分'), data: costs, borderColor: 'var(--success)', backgroundColor: 'rgba(16,185,129,0.15)', fill: true, tension: 0.4, pointRadius: 3, pointHoverRadius: 6 }]
      }, this._lineChartOpts());

      this._upsertChart('_uDailyLatChart', document.getElementById('userDailyLatencyChart'), 'line', {
        labels, datasets: [{ label: t('延迟(ms)'), data: latencies, borderColor: 'var(--warning)', backgroundColor: 'rgba(245,158,11,0.15)', fill: true, tension: 0.4, pointRadius: 3, pointHoverRadius: 6 }]
      }, this._lineChartOpts('ms'));
    },

    _renderHourlyChart() {
      const d = this._statsData;
      if (!d || !d.hourly || typeof Chart === 'undefined') return;
      const hours = Array.from({ length: 24 }, (_, i) => i);
      const map = {};
      d.hourly.forEach(r => { map[r.hour] = r; });
      const labels = hours.map(h => `${h}:00`);
      const requests = hours.map(h => parseInt((map[h] || {}).requests || 0));
      const tokens = hours.map(h => parseInt((map[h] || {}).tokens || 0));
      const c = this._getChartColors();
      this._upsertChart('_uHourlyChart', document.getElementById('userHourlyChart'), 'bar', {
        labels,
        datasets: [
          { label: t('请求数'), data: requests, backgroundColor: 'rgba(59,130,246,0.7)', borderColor: 'var(--info)', borderWidth: 1, borderRadius: 4, yAxisID: 'y' },
          { label: 'Token', data: tokens, backgroundColor: 'rgba(139,92,246,0.5)', borderColor: 'var(--purple)', borderWidth: 1, borderRadius: 4, yAxisID: 'y1' }
        ]
      }, {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { labels: { color: c.text, font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: c.text, font: { size: 10 } }, grid: { display: false } },
          y: { type: 'linear', position: 'left', ticks: { color: c.text, font: { size: 10 } }, grid: { color: c.border }, title: { display: true, text: t('请求数'), color: c.text } },
          y1: { type: 'linear', position: 'right', ticks: { color: c.text, font: { size: 10 } }, grid: { drawOnChartArea: false }, title: { display: true, text: 'Token', color: c.text } }
        }
      });
    },

    _renderModelCharts() {
      const d = this._statsData;
      if (!d || !d.byModel || d.byModel.length === 0 || typeof Chart === 'undefined') return;
      const top = d.byModel.slice(0, 8);
      const labels = top.map(m => {
        return m.model_name || t('(已删除)');
      });
      const requests = top.map(m => parseInt(m.requests || 0));
      const costs = top.map(m => parseFloat(m.cost || 0));
      const colors = this._chartPalette();
      const c = this._getChartColors();
      const doughnutOpts = {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { position: 'right', labels: { color: c.text, font: { size: 11 }, padding: 10, usePointStyle: true } } },
        cutout: '50%'
      };

      this._upsertChart('_uModelReqChart', document.getElementById('userModelRequestsChart'), 'doughnut', {
        labels, datasets: [{ data: requests, backgroundColor: colors, borderWidth: 0 }]
      }, doughnutOpts);

      this._upsertChart('_uModelCostChart', document.getElementById('userModelCostChart'), 'doughnut', {
        labels, datasets: [{ data: costs, backgroundColor: colors, borderWidth: 0 }]
      }, doughnutOpts);
    },

    _renderApiKeyChart() {
      const d = this._statsData;
      if (!d || !d.byApiKey || d.byApiKey.length === 0 || typeof Chart === 'undefined') return;
      const labels = d.byApiKey.map(k => k.key_name || k.key_prefix || 'Key');
      const requests = d.byApiKey.map(k => parseInt(k.requests || 0));
      const colors = this._chartPalette();
      const c = this._getChartColors();

      this._upsertChart('_uApiKeyChart', document.getElementById('userApiKeyChart'), 'bar', {
        labels,
        datasets: [{ label: t('请求数'), data: requests, backgroundColor: colors, borderColor: colors, borderWidth: 1, borderRadius: 4 }]
      }, {
        responsive: true, maintainAspectRatio: false, indexAxis: 'y',
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: c.text, font: { size: 10 } }, grid: { color: c.border } },
          y: { ticks: { color: c.text, font: { size: 11 } }, grid: { display: false } }
        }
      });
    },

    _renderDailyTable() {
      const d = this._statsData;
      const tbody = document.getElementById('statsDailyTableBody');
      if (!d || !d.daily || !tbody) return;
      setHTML(tbody, d.daily.map(r => {
        const promptTokens = parseInt(r.prompt_tokens || 0);
        const cachedTokens = parseInt(r.cached_tokens || 0);
        const cacheRate = promptTokens > 0 ? (cachedTokens / promptTokens * 100).toFixed(1) : '0.0';
        const cacheColor = cachedTokens > 0 ? 'var(--success)' : 'var(--muted-foreground)';
        return `<tr>
          <td style="padding:8px;border-bottom:1px solid var(--border);">${CRTime.formatDate(r.date)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${parseInt(r.requests).toLocaleString()}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);" title="${promptTokens.toLocaleString()}">${this._formatBigNumber(promptTokens)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);" title="${parseInt(r.completion_tokens || 0).toLocaleString()}">${this._formatBigNumber(parseInt(r.completion_tokens || 0))}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);"><span style="color:${cacheColor};" title="${cachedTokens.toLocaleString()}">${this._formatBigNumber(cachedTokens)}</span> <span style="font-size:11px;color:var(--muted-foreground);">(${cacheRate}%)</span></td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${parseFloat(r.cost).toFixed(4)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${Math.round(parseFloat(r.avg_latency || 0))}ms</td>
        </tr>`;
      }).join(''));
      this._initTableSort();
    },

    _renderModelTable() {
      const d = this._statsData;
      const tbody = document.getElementById('statsModelTableBody');
      if (!d || !d.byModel || !tbody) return;
      setHTML(tbody, d.byModel.map(m => {
        const promptTokens = parseInt(m.prompt_tokens || 0);
        const cachedTokens = parseInt(m.cached_tokens || 0);
        const cacheRate = promptTokens > 0 ? (cachedTokens / promptTokens * 100).toFixed(1) : '0.0';
        const cacheColor = cachedTokens > 0 ? 'var(--success)' : 'var(--muted-foreground)';
        return `<tr>
          <td style="padding:8px;border-bottom:1px solid var(--border);font-size:12px;">${window.ModelIcon?.modelDisplayHtml?.(m, m.model_name || t('(已删除)'), { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(m.model_name || t('(已删除)'))}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${parseInt(m.requests).toLocaleString()}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);" title="${promptTokens.toLocaleString()}">${this._formatBigNumber(promptTokens)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);" title="${parseInt(m.completion_tokens || 0).toLocaleString()}">${this._formatBigNumber(parseInt(m.completion_tokens || 0))}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);"><span style="color:${cacheColor};" title="${cachedTokens.toLocaleString()}">${this._formatBigNumber(cachedTokens)}</span> <span style="font-size:11px;color:var(--muted-foreground);">(${cacheRate}%)</span></td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">¥${parseFloat(m.cost).toFixed(4)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${Math.round(parseFloat(m.avg_latency || 0))}ms</td>
        </tr>`;
      }).join(''));
      this._initTableSort();
    },

    _renderApiKeyTable() {
      const d = this._statsData;
      const tbody = document.getElementById('statsApiKeyTableBody');
      if (!d || !d.byApiKey || !tbody) return;
      setHTML(tbody, d.byApiKey.map(k => {
        const cachedTokens = parseInt(k.cached_tokens || 0);
        const kTokens = parseInt(k.tokens || 0);
        return `<tr>
        <td style="padding:8px;border-bottom:1px solid var(--border);">${k.key_name || 'API Key'}</td>
        <td style="padding:8px;border-bottom:1px solid var(--border);font-family:monospace;">${k.key_prefix || ''}****</td>
        <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${parseInt(k.requests).toLocaleString()}</td>
        <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);" title="${kTokens.toLocaleString()}">${this._formatBigNumber(kTokens)}</td>
        <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${cachedTokens > 0 ? '<span style="color:var(--success);" title="' + cachedTokens.toLocaleString() + '">' + this._formatBigNumber(cachedTokens) + '</span>' : '-'}</td>
        <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">¥${parseFloat(k.cost).toFixed(4)}</td>
      </tr>`;
      }).join(''));

      // 初始化表格排序
      this._initTableSort();
    },

    _renderSourceCharts() {
      const d = this._statsData;
      if (!d || typeof Chart === 'undefined') return;
      const rows = (d.bySource || []).filter((s) => parseInt(s.requests || 0, 10) > 0);
      const labels = rows.map((s) => this._usageRequestSourceMeta(s.request_source).label);
      const colors = rows.map((s) => this._usageRequestSourceMeta(s.request_source).color);
      const reqs = rows.map((s) => parseInt(s.requests || 0, 10));
      const costs = rows.map((s) => parseFloat(s.cost || 0));

      const pieOpts = {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'right', labels: { boxWidth: 12, font: { size: 11 } } },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const v = ctx.parsed || 0;
                const total = ctx.dataset.data.reduce((a, b) => a + b, 0) || 1;
                return `${ctx.label}: ${typeof v === 'number' && ctx.dataset.label === t('积分') ? v.toFixed(4) : v.toLocaleString()} (${((v / total) * 100).toFixed(1)}%)`;
              }
            }
          }
        }
      };

      const reqCanvas = document.getElementById('userSourceRequestsChart');
      if (reqCanvas) {
        if (rows.length === 0) {
          this._destroyChart('_userSourceReqChart');
        } else {
          this._upsertChart('_userSourceReqChart', reqCanvas, 'doughnut', {
            labels,
            datasets: [{ data: reqs, backgroundColor: colors, borderWidth: 0 }]
          }, pieOpts);
        }
      }
      const costCanvas = document.getElementById('userSourceCostChart');
      if (costCanvas) {
        if (rows.length === 0) {
          this._destroyChart('_userSourceCostChart');
        } else {
          this._upsertChart('_userSourceCostChart', costCanvas, 'doughnut', {
            labels,
            datasets: [{ label: t('积分'), data: costs, backgroundColor: colors, borderWidth: 0 }]
          }, pieOpts);
        }
      }

      // 每日按客户端堆叠
      const dailyCanvas = document.getElementById('userSourceDailyChart');
      if (dailyCanvas) {
        const series = d.dailyBySource || [];
        const dates = [...new Set(series.map((r) => r.date))].sort();
        const bySource = new Map();
        for (const r of series) {
          const sid = r.request_source || 'unknown';
          let byDate = bySource.get(sid);
          if (!byDate) { byDate = new Map(); bySource.set(sid, byDate); }
          byDate.set(r.date, parseInt(r.requests || 0, 10));
        }
        const sourceIds = [...bySource.keys()];
        if (dates.length === 0 || sourceIds.length === 0) {
          this._destroyChart('_userSourceDailyChart');
        } else {
          const datasets = sourceIds.map((sid) => {
            const meta = this._usageRequestSourceMeta(sid);
            const byDate = bySource.get(sid);
            return {
              label: meta.label,
              data: dates.map((dt) => byDate.get(dt) || 0),
              backgroundColor: meta.color,
              borderColor: meta.color,
              fill: true,
              tension: 0.25,
              pointRadius: 0,
              stack: 'src'
            };
          });
          const c = this._getChartColors();
          this._upsertChart('_userSourceDailyChart', dailyCanvas, 'line', {
            labels: dates,
            datasets
          }, {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } } },
            scales: {
              x: { stacked: true, ticks: { color: c.text, font: { size: 10 }, maxTicksLimit: 12 }, grid: { display: false } },
              y: { stacked: true, ticks: { color: c.text, font: { size: 10 } }, grid: { color: c.border } }
            }
          });
        }
      }
    },

    _renderSourceTable() {
      const d = this._statsData;
      const tbody = document.getElementById('statsSourceTableBody');
      if (!tbody) return;
      if (!d || !d.bySource || d.bySource.length === 0) {
        setHTML(tbody, '<tr><td colspan="10" style="text-align:center;padding:24px;color:var(--muted-foreground);">' + t('暂无客户端数据') + '</td></tr>');
        return;
      }
      setHTML(tbody, d.bySource.map((s) => {
        const reqs = parseInt(s.requests || 0, 10);
        const share = ((s.share_requests || 0) * 100).toFixed(1);
        const sid = String(s.request_source || 'unknown');
        const latency = s.avg_latency != null ? `${Math.round(parseFloat(s.avg_latency))}ms` : '-';
        return `<tr>
          <td style="padding:8px;border-bottom:1px solid var(--border);">${this._usageRequestSourceBadge(sid)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;">${reqs.toLocaleString()}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">
            <div style="display:inline-flex;align-items:center;gap:6px;justify-content:flex-end;">
              <span style="font-variant-numeric:tabular-nums;">${share}%</span>
              <span style="display:inline-block;width:48px;height:4px;background:var(--muted);border-radius:2px;overflow:hidden;vertical-align:middle;">
                <span style="display:block;height:100%;width:${Math.min(100, share)}%;background:${this._usageRequestSourceMeta(sid).color};"></span>
              </span>
            </div>
          </td>
          ${(() => { const t = parseInt(s.tokens || 0, 10), p = parseInt(s.prompt_tokens || 0, 10), c = parseInt(s.completion_tokens || 0, 10), cc = parseInt(s.cached_tokens || 0, 10); return `
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;" title="${t.toLocaleString()}">${this._formatBigNumber(t)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;" title="${p.toLocaleString()}">${this._formatBigNumber(p)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;" title="${c.toLocaleString()}">${this._formatBigNumber(c)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;" title="${cc.toLocaleString()}">${this._formatBigNumber(cc)}</td>`; })()}
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;">${parseFloat(s.cost || 0).toFixed(4)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${latency}</td>
          <td style="padding:8px;border-bottom:1px solid var(--border);white-space:nowrap;">
            <button type="button" class="blora-button" style="font-size:11px;padding:2px 8px;" onclick="app.filterStatsBySource('${escapeHtml(sid)}')" data-variant="secondary" data-size="sm">${t('筛选')}</button>
            <button type="button" class="blora-button" style="font-size:11px;padding:2px 8px;margin-left:4px;" onclick="app.jumpToUsageLogsBySource('${escapeHtml(sid)}')" data-variant="secondary" data-size="sm">${t('记录')}</button>
          </td>
        </tr>`;
      }).join(''));
    },

    _renderSourceModelTable() {
      const d = this._statsData;
      const tbody = document.getElementById('statsSourceModelTableBody');
      if (!tbody) return;
      const rows = d?.bySourceModel || [];
      if (rows.length === 0) {
        setHTML(tbody, '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--muted-foreground);">' + t('暂无交叉数据') + '</td></tr>');
        return;
      }
      const badgeCache = new Map();
      setHTML(tbody, rows.map((r) => {
        const modelLabel = r.model_name || r.model_id || t('(未知)');
        const sourceKey = String(r.request_source || 'unknown');
        let badge = badgeCache.get(sourceKey);
        if (badge === undefined) {
          badge = this._usageRequestSourceBadge(r.request_source);
          badgeCache.set(sourceKey, badge);
        }
        return `<tr>
          <td style="padding:8px;border-bottom:1px solid var(--border);">${badge}</td>
          <td style="padding:8px;border-bottom:1px solid var(--border);">${window.ModelIcon?.modelDisplayHtml?.(r, String(modelLabel), { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(String(modelLabel))}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;">${parseInt(r.requests || 0, 10).toLocaleString()}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;" title="${parseInt(r.tokens || 0, 10).toLocaleString()}">${this._formatBigNumber(parseInt(r.tokens || 0, 10))}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;">${parseFloat(r.cost || 0).toFixed(4)}</td>
        </tr>`;
      }).join(''));
    },

    _initTableSort() {
      document.querySelectorAll('.stats-table .sortable').forEach(th => {
        if (th.dataset.mlSortBound === '1') return;
        th.dataset.mlSortBound = '1';
        th.onclick = () => {
          const table = th.closest('table');
          const tbody = table.querySelector('tbody');
          const rows = Array.from(tbody.querySelectorAll('tr'));
          const sortKey = th.dataset.sort;
          const colIndex = Array.from(th.parentNode.children).indexOf(th);
          const isAsc = th.classList.contains('sort-asc');

          // 移除其他列的排序状态
          table.querySelectorAll('.sortable').forEach(h => {
            h.classList.remove('sort-asc', 'sort-desc');
          });

          // 设置新的排序状态
          th.classList.add(isAsc ? 'sort-desc' : 'sort-asc');

          // 排序行
          rows.sort((a, b) => {
            let aVal = a.children[colIndex]?.textContent?.trim() || '';
            let bVal = b.children[colIndex]?.textContent?.trim() || '';

            // 尝试解析为数字
            const aNum = parseFloat(aVal.replace(/[¥,]/g, ''));
            const bNum = parseFloat(bVal.replace(/[¥,]/g, ''));

            if (!isNaN(aNum) && !isNaN(bNum)) {
              return isAsc ? bNum - aNum : aNum - bNum;
            }

            // 字符串排序
            return isAsc ? bVal.localeCompare(aVal) : aVal.localeCompare(bVal);
          });

          // 重新插入排序后的行
          rows.forEach(row => tbody.appendChild(row));
        };
      });
    },

    switchStatsTab(tab) {
      document.querySelectorAll('.stats-tab-bar button, .stats-tab').forEach(btn => {
        btn.classList.remove('active');
      });
      document.querySelectorAll('.stats-tab-content').forEach(c => { c.style.display = 'none'; });

      const activeBtn = document.querySelector(`.stats-tab-bar button[onclick*="${tab}"], .stats-tab[onclick*="${tab}"]`);
      if (activeBtn) {
        activeBtn.classList.add('active');
      }
      const tabContent = document.getElementById('statsTab' + tab.charAt(0).toUpperCase() + tab.slice(1));
      if (tabContent) tabContent.style.display = 'block';

      // 数据 tab 懒渲染：首次切到该 tab 时再构建图表/表格（需要图表库时等其加载完成）。
      if (this._statsTabRenderers?.[tab] && this._statsData) {
        this._runWhenStatsChartReady(() => {
          if (this._visibleStatsTab?.() === tab || document.getElementById('statsTab' + tab.charAt(0).toUpperCase() + tab.slice(1))?.style.display === 'block') {
            this._ensureStatsTabRendered(tab);
          }
        });
      }

      if (tab === 'multi') {
        this._runWhenStatsChartReady(() => window.CrewRouterMultiDimension?.load('user'));
      }
      if (tab === 'messages') {
        this.loadMessageStats();
      }
      if (tab === 'latency') {
        this._runWhenStatsChartReady(() => {
          if (window.CrewFeatures) {
            CrewFeatures.mountForPage('statsTabLatency', 'app', 'statsTabLatency', { scope: 'personal', hostTag: 'app' });
          } else {
            this.loadLatencyStats();
          }
        });
      }
      if (tab === 'logs') {
        if (window.CrewFeatures) {
          CrewFeatures.mountForPage('statsTabLogs', 'app', 'statsTabLogs', { scope: 'personal', hostTag: 'app' });
        } else {
          this.loadUsageLogs(this.usageLogPage || 1);
        }
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
