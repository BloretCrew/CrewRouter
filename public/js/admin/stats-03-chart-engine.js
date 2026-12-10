// public/js/admin/stats-03-chart-engine.js — extracted statistics methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _chartColorWithAlpha(color, alpha) {
      if (typeof color !== 'string') return color;
      const value = color.trim();
      const hex = value.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
      if (hex) {
        const full = hex[1].length <= 4 ? hex[1].replace(/./g, char => char + char) : hex[1];
        const [r, g, b] = [0, 2, 4].map(index => parseInt(full.slice(index, index + 2), 16));
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
      const rgb = value.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
      return rgb ? `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})` : value;
    },

    _chartAlphaOf(color) {
      if (typeof color !== 'string') return null;
      const value = color.trim();
      const hex = value.match(/^#[0-9a-f]{6}([0-9a-f]{2})$/i);
      if (hex) return Math.round(parseInt(hex[1], 16) / 2.55) / 100;
      const rgba = value.match(/^rgba?\(.*[,/]\s*([\d.]+)(%?)\s*\)$/i);
      if (!rgba) return null;
      return rgba[2] ? parseFloat(rgba[1]) / 100 : parseFloat(rgba[1]);
    },

    _glassChartDataset(ds, chartType, style) {
      const type = ds.type || chartType;
      const stroke = this._resolveChartColor(ds.borderColor, style, true);
      const fill = this._resolveChartColor(ds.backgroundColor, style, true);
      const out = { $crColors: { borderColor: ds.borderColor, backgroundColor: ds.backgroundColor, fill: ds.fill } };
      if (type === 'line') {
        const color = typeof stroke === 'string' ? stroke : (typeof fill === 'string' ? fill : '#8e8e93');
        Object.assign(out, {
          borderColor: color, borderWidth: 2,
          pointRadius: 0, pointHitRadius: 12, pointHoverRadius: 5, pointHoverBorderWidth: 2,
          pointBackgroundColor: color, pointBorderColor: color, pointHoverBackgroundColor: color,
          pointHoverBorderColor: style.getPropertyValue('--lg-surface').trim() || '#fff'
        });
        if (ds.fill && ds.stack) {
          out.fill = 'stack';
          out.backgroundColor = this._chartColorWithAlpha(color, 0.78);
        } else if (ds.fill) {
          const top = this._chartColorWithAlpha(color, 0.26);
          const bottom = this._chartColorWithAlpha(color, 0);
          out.backgroundColor = ({ chart }) => {
            const area = chart?.chartArea;
            if (!area) return top;
            const gradient = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
            gradient.addColorStop(0, top);
            gradient.addColorStop(1, bottom);
            return gradient;
          };
        } else {
          out.backgroundColor = color;
        }
      } else if (type === 'bar') {
        const base = stroke ?? fill;
        const alpha = this._chartAlphaOf(Array.isArray(ds.backgroundColor) ? ds.backgroundColor[0] : ds.backgroundColor) ?? 0.85;
        const tint = color => this._chartColorWithAlpha(color, alpha);
        Object.assign(out, {
          backgroundColor: Array.isArray(base) ? base.map(tint) : tint(base),
          hoverBackgroundColor: base, borderColor: base,
          borderWidth: 0, borderRadius: 6, borderSkipped: 'start', maxBarThickness: 28
        });
      } else if (type === 'doughnut' || type === 'pie') {
        Object.assign(out, { backgroundColor: fill, borderWidth: 0, spacing: 2, borderRadius: 4, hoverOffset: 6 });
      } else {
        if (stroke != null) out.borderColor = stroke;
        if (fill != null) out.backgroundColor = fill;
      }
      return out;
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
      Object.keys(scales).forEach(id => {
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
      Object.values(Chart.instances || {}).forEach(chart => {
        const scope = chart.canvas?.closest?.('.lg-page');
        if (!scope) return;
        const style = getComputedStyle(scope);
        chart.data.datasets.forEach(ds => {
          if (ds.$crColors) Object.assign(ds, this._glassChartDataset({ ...ds, ...ds.$crColors }, chart.config.type, style));
        });
        chart.update('none');
      });
    },

    _upsertChart(storeKey, canvasEl, type, data, options) {
      if (!canvasEl || typeof Chart === 'undefined') return null;
      // canvas 不认识 var(--x)：按图表所在页面解析颜色；Liquid Glass 页再套玻璃图表外观
      const scope = canvasEl.closest?.('.page') || document.documentElement;
      const style = getComputedStyle(scope);
      const glass = !!scope.classList?.contains('lg-page');
      data = {
        ...data,
        datasets: (data.datasets || []).map(ds => ({ ...ds, ...(glass ? this._glassChartDataset(ds, type, style) : this._resolveChartDataset(ds, style)) }))
      };
      if (glass) {
        options = this._glassChartOptions(options, type, style);
        this._watchGlassChartTheme();
      }
      const existing = this[storeKey];
      if (existing) {
        try {
          existing.data.labels = data.labels || [];
          const nextDatasets = data.datasets || [];
          // 同步 dataset 数量与数据
          while (existing.data.datasets.length < nextDatasets.length) {
            existing.data.datasets.push({ data: [] });
          }
          if (existing.data.datasets.length > nextDatasets.length) {
            existing.data.datasets.length = nextDatasets.length;
          }
          nextDatasets.forEach((ds, i) => {
            const cur = existing.data.datasets[i];
            cur.data = Array.isArray(ds.data) ? ds.data : [];
            Object.keys(ds).forEach(key => { cur[key] = ds[key]; });
          });
          // 默认从旧值过渡到新值（非从 0 入场）
          existing.update('none');
          return existing;
        } catch (e) {
          console.warn(t('[Chart] update 失败，回退重建:'), e);
          existing.destroy();
          this[storeKey] = null;
        }
      }
      this[storeKey] = new Chart(canvasEl, { type, data, options });
      return this[storeKey];
    },

    renderCharts() {
      if (!this.stats || !this.stats.daily || this.stats.daily.length === 0) return;
      if (typeof Chart === 'undefined') return;

      const usage = [...this.stats.daily].reverse();
      const labels = usage.map(u => CRTime.formatDate(u.date));
      const requests = usage.map(u => parseInt(u.requests || 0, 10));
      const tokens = usage.map(u => parseInt(u.tokens || 0, 10));
      const costs = usage.map(u => parseFloat(u.cost || 0));
      const avgTokens = usage.map(u => {
        const req = parseInt(u.requests || 0, 10);
        const tok = parseInt(u.tokens || 0, 10);
        return req > 0 ? Math.round(tok / req) : 0;
      });
      const anomalyPoints = usage.map(u => u.suspected_compaction_boundary ? 6 : 0);

      const style = getComputedStyle(document.documentElement);
      const textSecondary = style.getPropertyValue('--muted-foreground').trim() || readCssVar('--text-muted-soft', '#94a3b8');
      const borderSubtle = style.getPropertyValue('--border').trim() || 'rgba(148,163,184,0.1)';

      const commonOptions = () => ({
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: { mode: 'index', intersect: false }
        },
        scales: {
          x: { ticks: { color: textSecondary, font: { size: 10 }, maxTicksLimit: 15 }, grid: { display: false } },
          y: { ticks: { color: textSecondary, font: { size: 10 } }, grid: { color: borderSubtle } }
        },
        interaction: { mode: 'nearest', axis: 'x', intersect: false }
      });

      this._upsertChart('_dailyChart', document.getElementById('dailyRequestsChart'), 'line', {
        labels,
        datasets: [{
          label: t('请求数'),
          data: requests,
          borderColor: 'var(--info)',
          backgroundColor: 'rgba(59,130,246,0.15)',
          fill: true,
          tension: 0.4,
          pointRadius: anomalyPoints,
          pointHoverRadius: 6,
          pointBackgroundColor: usage.map(u => u.suspected_compaction_boundary ? 'var(--danger)' : 'var(--info)'),
          pointBorderColor: usage.map(u => u.suspected_compaction_boundary ? 'var(--danger)' : 'var(--info)')
        }]
      }, commonOptions());

      this._upsertChart('_dailyTokensChart', document.getElementById('dailyTokensChart'), 'line', {
        labels,
        datasets: [{
          label: 'Token',
          data: tokens,
          borderColor: 'var(--purple)',
          backgroundColor: 'rgba(139,92,246,0.15)',
          fill: true,
          tension: 0.4,
          pointRadius: 3,
          pointHoverRadius: 6
        }]
      }, commonOptions());

      this._upsertChart('_dailyCostChart', document.getElementById('dailyCostChart'), 'line', {
        labels,
        datasets: [{
          label: t('积分'),
          data: costs,
          borderColor: 'var(--success)',
          backgroundColor: 'rgba(16,185,129,0.15)',
          fill: true,
          tension: 0.4,
          pointRadius: 3,
          pointHoverRadius: 6
        }]
      }, commonOptions());

      this._upsertChart('_dailyAvgChart', document.getElementById('dailyAvgTokensChart'), 'line', {
        labels,
        datasets: [{
          label: t('平均Token/请求'),
          data: avgTokens,
          borderColor: 'var(--warning)',
          backgroundColor: 'rgba(245,158,11,0.15)',
          fill: true,
          tension: 0.4,
          pointRadius: 3,
          pointHoverRadius: 6
        }]
      }, commonOptions());
    },

    renderDailyBarCharts() {
      if (!this.stats || !this.stats.daily || this.stats.daily.length === 0) return;
      if (typeof Chart === 'undefined') return;

      const usage = [...this.stats.daily].reverse();
      const labels = usage.map(u => CRTime.formatDate(u.date));
      const requests = usage.map(u => parseInt(u.requests || 0, 10));
      const costs = usage.map(u => parseFloat(u.cost || 0));
      const anomalyPoints = usage.map(u => u.suspected_compaction_boundary ? 6 : 0);

      const style = getComputedStyle(document.documentElement);
      const textSecondary = style.getPropertyValue('--muted-foreground').trim() || readCssVar('--text-muted-soft', '#94a3b8');
      const borderSubtle = style.getPropertyValue('--border').trim() || 'rgba(148,163,184,0.1)';

      const barOptions = () => ({
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: textSecondary, font: { size: 10 }, maxTicksLimit: 15 }, grid: { display: false } },
          y: { ticks: { color: textSecondary, font: { size: 10 } }, grid: { color: borderSubtle } }
        }
      });

      this._upsertChart('_barReqChart', document.getElementById('dailyBarRequestsChart'), 'bar', {
        labels,
        datasets: [{
          label: t('请求数'),
          data: requests,
          backgroundColor: 'rgba(59,130,246,0.7)',
          borderColor: 'var(--info)',
          borderWidth: 1,
          borderRadius: 4
        }]
      }, barOptions());

      this._upsertChart('_barCostChart', document.getElementById('dailyBarCostChart'), 'bar', {
        labels,
        datasets: [{
          label: t('积分'),
          data: costs,
          backgroundColor: 'rgba(16,185,129,0.7)',
          borderColor: 'var(--success)',
          borderWidth: 1,
          borderRadius: 4
        }]
      }, barOptions());
    },

    renderModelCharts() {
      if (!this.stats || !this.stats.byModel || this.stats.byModel.length === 0) return;
      if (typeof Chart === 'undefined') return;

      const style = getComputedStyle(document.documentElement);
      const textSecondary = style.getPropertyValue('--muted-foreground').trim() || readCssVar('--text-muted-soft', '#94a3b8');

      const topModels = this.stats.byModel.slice(0, 8);
      const modelLabels = topModels.map(m => {
        return m.model_name || t('(已删除)');
      });
      const modelRequests = topModels.map(m => parseInt(m.requests || 0, 10));
      const modelTokens = topModels.map(m => parseInt(m.tokens || 0, 10));
      const modelCosts = topModels.map(m => parseFloat(m.cost || 0));
      const modelAvgTokens = topModels.map(m => {
        const req = parseInt(m.requests || 0, 10);
        const tok = parseInt(m.tokens || 0, 10);
        return req > 0 ? Math.round(tok / req) : 0;
      });

      const colors = [readCssVar('--status-info', '#2563eb'), readCssVar('--chart-2', '#a855f7'), readCssVar('--status-success', '#16a34a'), readCssVar('--status-warn', '#d97706'), readCssVar('--status-danger', '#dc2626'), readCssVar('--cyan', '#06b6d4'), readCssVar('--pink', '#ec4899'), readCssVar('--chart-8', '#14b8a6')];

      const doughnutOptions = () => ({
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'right', labels: { color: textSecondary, font: { size: 11 }, padding: 10, usePointStyle: true } }
        },
        cutout: '50%'
      });

      const barOptions = () => ({
        responsive: true,
        maintainAspectRatio: false,
        indexAxis: 'y',
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: textSecondary, font: { size: 10 } }, grid: { color: 'rgba(148,163,184,0.1)' } },
          y: { ticks: { color: textSecondary, font: { size: 10 } }, grid: { display: false } }
        }
      });

      this._upsertChart('_modelReqChart', document.getElementById('modelRequestsChart'), 'doughnut', {
        labels: modelLabels,
        datasets: [{ data: modelRequests, backgroundColor: colors, borderWidth: 0 }]
      }, doughnutOptions());

      this._upsertChart('_modelTokChart', document.getElementById('modelTokensChart'), 'doughnut', {
        labels: modelLabels,
        datasets: [{ data: modelTokens, backgroundColor: colors, borderWidth: 0 }]
      }, doughnutOptions());

      this._upsertChart('_modelCostChart', document.getElementById('modelCostChart'), 'doughnut', {
        labels: modelLabels,
        datasets: [{ data: modelCosts, backgroundColor: colors, borderWidth: 0 }]
      }, doughnutOptions());

      this._upsertChart('_modelAvgChart', document.getElementById('modelAvgTokensChart'), 'bar', {
        labels: modelLabels,
        datasets: [{
          data: modelAvgTokens,
          backgroundColor: colors,
          borderWidth: 0,
          borderRadius: 4
        }]
      }, barOptions());
    },

    renderProviderCharts() {
      if (!this.stats || !this.stats.byProvider || this.stats.byProvider.length === 0) return;
      if (typeof Chart === 'undefined') return;

      const style = getComputedStyle(document.documentElement);
      const textSecondary = style.getPropertyValue('--muted-foreground').trim() || readCssVar('--text-muted-soft', '#94a3b8');

      const providers = this.stats.byProvider.slice(0, 8);
      const providerLabels = providers.map(p => p.provider || t('未知'));
      const providerRequests = providers.map(p => parseInt(p.requests || 0, 10));
      const providerTokens = providers.map(p => parseInt(p.tokens || 0, 10));
      const providerCosts = providers.map(p => parseFloat(p.cost || 0));
      const providerAvgTokens = providers.map(p => {
        const req = parseInt(p.requests || 0, 10);
        const tok = parseInt(p.tokens || 0, 10);
        return req > 0 ? Math.round(tok / req) : 0;
      });

      const colors = [readCssVar('--status-info', '#2563eb'), readCssVar('--chart-2', '#a855f7'), readCssVar('--status-success', '#16a34a'), readCssVar('--status-warn', '#d97706'), readCssVar('--status-danger', '#dc2626'), readCssVar('--cyan', '#06b6d4'), readCssVar('--pink', '#ec4899'), readCssVar('--chart-8', '#14b8a6')];

      const doughnutOptions = () => ({
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'right', labels: { color: textSecondary, font: { size: 11 }, padding: 10, usePointStyle: true } }
        },
        cutout: '50%'
      });

      const barOptions = () => ({
        responsive: true,
        maintainAspectRatio: false,
        indexAxis: 'y',
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: textSecondary, font: { size: 10 } }, grid: { color: 'rgba(148,163,184,0.1)' } },
          y: { ticks: { color: textSecondary, font: { size: 10 } }, grid: { display: false } }
        }
      });

      this._upsertChart('_providerReqChart', document.getElementById('providerRequestsChart'), 'doughnut', {
        labels: providerLabels,
        datasets: [{ data: providerRequests, backgroundColor: colors, borderWidth: 0 }]
      }, doughnutOptions());

      this._upsertChart('_providerTokChart', document.getElementById('providerTokensChart'), 'doughnut', {
        labels: providerLabels,
        datasets: [{ data: providerTokens, backgroundColor: colors, borderWidth: 0 }]
      }, doughnutOptions());

      this._upsertChart('_providerCostChart', document.getElementById('providerCostChart'), 'doughnut', {
        labels: providerLabels,
        datasets: [{ data: providerCosts, backgroundColor: colors, borderWidth: 0 }]
      }, doughnutOptions());

      this._upsertChart('_providerAvgChart', document.getElementById('providerAvgTokensChart'), 'bar', {
        labels: providerLabels,
        datasets: [{
          data: providerAvgTokens,
          backgroundColor: colors,
          borderWidth: 0,
          borderRadius: 4
        }]
      }, barOptions());
    },

    filterModelStatsTable() {
      this._debounceSearch('_modelStatsFilterTimer', () => {
        this.modelStatsPage = 0;
        this.renderModelStatsTable();
      });
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
