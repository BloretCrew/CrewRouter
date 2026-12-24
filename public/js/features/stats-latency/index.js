/* Feature: stats-latency — 延迟与吞吐分析（统计子页签 #statsTabLatency，双 scope 共用）
 *
 * 差异声明：
 * - personal 展示模型延迟表、限流状态表，支持统计页筛选条件（模型/日期/客户端等）；
 * - team 额外展示「供应商延迟与吞吐」表，时间范围跟随管理端 #adminStatsDays。
 */
(function (global) {
  'use strict';

  global.CrewFeatures.define('stats-latency', {
    manifest: {
      id: 'stats-latency',
      routes: ['statsTabLatency'],
      scopes: ['personal', 'team'],
      mountId: { personal: 'statsTabLatency', team: 'statsTabLatency' },
      bridge: ['loadLatencyStats', '_renderLatencyStats', '_latencyMs', '_latencyTps', '_latencyPercent', '_latencyRateLimitParts', '_formatRateLimitSummary']
    },

    create(ctx) {
      const { ui } = ctx;
      const esc = ui.esc;
      const t = ctx.t;

      const ids = ctx.isTeam ? {
        notice: 'adminLatencyNotice', cards: 'adminLatencySummaryCards',
        ttftCanvas: 'adminLatencyTtftChart', tpsCanvas: 'adminLatencyTpsChart',
        modelBody: 'adminLatencyModelTableBody', providerBody: 'adminLatencyProviderTableBody', rateBody: 'adminLatencyRateLimitTableBody'
      } : {
        notice: 'latencyStatsNotice', cards: 'latencySummaryCards',
        ttftCanvas: 'userLatencyTtftChart', tpsCanvas: 'userLatencyTpsChart',
        modelBody: 'latencyModelTableBody', providerBody: 'crLatencyProviderTableBody', rateBody: 'latencyRateLimitTableBody'
      };

      let seq = 0;
      let bound = false;
      let rootEl = null;
      const charts = {};
      let lastData = null;

      const $ = id => document.getElementById(id);
      const ms = v => (v == null || !Number.isFinite(Number(v)) ? '-' : `${Math.round(Number(v)).toLocaleString('zh-CN')}ms`);
      const tps = v => (v == null || !Number.isFinite(Number(v)) ? '-' : Number(v).toFixed(1));
      const pct = v => (v == null || !Number.isFinite(Number(v)) ? '-' : `${(Number(v) * 100).toFixed(1)}%`);

      function rateParts(rateLimit) {
        const entries = Object.entries(rateLimit?.headers || {});
        const read = (frags, excl = []) => entries.find(([key, val]) => {
          const k = key.toLowerCase();
          return frags.every(f => k.includes(f)) && !excl.some(f => k.includes(f)) && val != null;
        })?.[1] ?? null;
        const pair = (r, l) => (r == null && l == null ? '-' : `${r != null ? r : '-'} / ${l != null ? l : '-'}`);
        const reqReset = read(['requests', 'reset']);
        const tokReset = read(['token', 'reset'], ['input', 'output']);
        return {
          requests: pair(read(['requests', 'remaining']), read(['requests', 'limit']), reqReset) + (reqReset ? `（${reqReset}）` : ''),
          tokens: pair(read(['token', 'remaining'], ['input', 'output']), read(['token', 'limit'], ['input', 'output'])) + (tokReset ? `（${tokReset}）` : ''),
          reset: reqReset || tokReset || '-'
        };
      }

      function rateSummary(rateLimit) {
        if (!rateLimit) return '-';
        if (typeof rateLimit === 'string') { try { rateLimit = JSON.parse(rateLimit); } catch (_) { return '-'; } }
        const p = rateParts(rateLimit);
        const out = [];
        if (p.requests !== '-') out.push(`${t('请求')} ${p.requests}`);
        if (p.tokens !== '-') out.push(`Token ${p.tokens}`);
        if (rateLimit.retry_after) out.push(`Retry-After ${rateLimit.retry_after}`);
        return out.length ? out.join(' · ') : t('已采集响应头（无标准限流字段）');
      }

      function buildMarkup() {
        const host = $('statsTabLatency');
        if (!host) return null;
        const noticeLabel = t('延迟指标来自网关实际计时；历史记录未包含这些字段时不计入统计。');
        const statHead = `<tr>
          <th style="text-align:left;">${t('模型')}</th><th style="text-align:right;">${t('请求数')}</th><th style="text-align:right;">${t('已采集')}</th>
          <th style="text-align:right;">TTFT P50</th><th style="text-align:right;">TTFT P75</th><th style="text-align:right;">TTFT P95</th><th style="text-align:right;">TTFT P99</th>
          <th style="text-align:right;">TPOT P50</th><th style="text-align:right;">${t('输出 TPS P50')}</th><th style="text-align:right;">E2E P95</th><th style="text-align:right;">${t('缓存命中')}</th></tr>`;
        const provHead = `<tr>
          <th style="text-align:left;">${t('供应商')}</th><th style="text-align:right;">${t('请求数')}</th><th style="text-align:right;">${t('已采集')}</th>
          <th style="text-align:right;">TTFT P50</th><th style="text-align:right;">TTFT P95</th><th style="text-align:right;">${t('输出 TPS P50')}</th><th style="text-align:right;">E2E P95</th><th style="text-align:right;">${t('缓存命中')}</th></tr>`;
        host.innerHTML = `
          <p id="${ids.notice}" class="latency-stats-notice">${noticeLabel}</p>
          <div id="${ids.cards}" class="stats-overview-grid" style="margin-bottom:24px;"></div>
          <div class="responsive-grid-2" style="margin-bottom:20px;">
            <div class="chart-card"><h4>${t('每日首字延迟（P50 / P95）')}</h4><div class="chart-container"><canvas id="${ids.ttftCanvas}"></canvas></div></div>
            <div class="chart-card"><h4>${t('每日输出速度（P50）')}</h4><div class="chart-container"><canvas id="${ids.tpsCanvas}"></canvas></div></div>
          </div>
          <div class="chart-card" style="margin-bottom:20px;">
            <h4>${t('模型延迟与吞吐')}</h4>
            <div style="overflow-x:auto;"><table class="stats-table"><thead>${statHead}</thead><tbody id="${ids.modelBody}"></tbody></table></div>
          </div>
          <div class="chart-card" style="margin-bottom:20px;">
            <h4>${t('供应商延迟与吞吐')}</h4>
            <div style="overflow-x:auto;"><table class="stats-table"><thead>${provHead}</thead><tbody id="${ids.providerBody}"></tbody></table></div>
          </div>
          <div class="chart-card">
            <h4>${t('最近一次上游限流状态')}</h4>
            <div style="overflow-x:auto;"><table class="stats-table"><thead><tr>
              <th style="text-align:left;">${t('供应商')}</th><th style="text-align:left;">${t('采集时间')}</th><th style="text-align:left;">${t('请求余量')}</th>
              <th style="text-align:left;">${t('Token 余量')}</th><th style="text-align:left;">${t('重置')}</th><th style="text-align:left;">${t('服务层级')}</th>
            </tr></thead><tbody id="${ids.rateBody}"></tbody></table></div>
          </div>`;
        return host;
      }

      function queryParams() {
        if (ctx.isTeam) {
          const params = new URLSearchParams({ days: $('adminStatsDays')?.value || '30' });
          const modelVal = ($('usageLogModelFilter')?.value || '').trim();
          if (modelVal) params.set('model_q', modelVal);
          return params;
        }
        const appObj = global.app;
        if (appObj && typeof appObj._latencyQueryParams === 'function') return appObj._latencyQueryParams();
        return new URLSearchParams({ days: '30' });
      }

      async function loadLatencyStats() {
        const cards = $(ids.cards), modelBody = $(ids.modelBody), providerBody = $(ids.providerBody), rateBody = $(ids.rateBody), notice = $(ids.notice);
        if (!cards) return;
        const mySeq = ++seq;
        const loading = ui.loadingHtml(t('加载延迟统计...'));
        [cards, modelBody, providerBody, rateBody].forEach(el => { if (el) ui.setHtml(el, loading); });
        if (notice) notice.textContent = t('正在加载延迟统计...');
        try {
          const data = await ctx.api.get(`/stats/latency?${queryParams().toString()}`);
          if (mySeq !== seq) return;
          renderLatencyStats(data);
          if (notice) {
            const cov = data.coverage || {};
            const win = data.window || {};
            const parts = [t('已采集 {measured} / {total} 次请求（{rate}）', {
              measured: Number(cov.measuredRequests || 0).toLocaleString('zh-CN'),
              total: Number(cov.totalRequests || 0).toLocaleString('zh-CN'),
              rate: `${((Number(cov.rate) || 0) * 100).toFixed(1)}%`
            })];
            if (win.clipped) parts.push(t('查询范围已裁剪为最近 {days} 天', { days: win.maxDays || 90 }));
            if (!Number(cov.measuredRequests || 0)) parts.push(t('所选范围的记录尚未包含延迟指标；新请求产生后会显示 TTFT、TPOT、输出速度等数据。'));
            notice.textContent = parts.join(' ');
          }
        } catch (error) {
          if (mySeq !== seq) return;
          if (notice) notice.textContent = error.message || t('延迟统计加载失败');
          if (modelBody) ui.setHtml(modelBody, `<tr><td colspan="11" style="text-align:center;padding:18px;color:var(--destructive);">${esc(error.message || t('加载失败'))}</td></tr>`);
          if (providerBody) ui.setHtml(providerBody, '');
          if (rateBody) ui.setHtml(rateBody, '');
          if (cards) ui.setHtml(cards, '');
        }
      }

      function upsertChart(key, canvas, data, options) {
        if (typeof global.Chart === 'undefined' || !canvas) return;
        if (charts[key]) { try { charts[key].destroy(); } catch (_) {} }
        charts[key] = new global.Chart(canvas.getContext('2d'), { type: 'line', data, options });
      }

      function renderLatencyStats(data) {
        lastData = data;
        const summary = data.summary || {};
        const card = (label, value) => `<div class="stats-overview-card" style="background:var(--muted);color:var(--foreground);"><div class="stats-overview-content"><span class="stats-overview-label">${esc(label)}</span><span class="stats-overview-value">${esc(String(value))}</span></div></div>`;
        const th = summary.tpsThresholds || {};
        const thText = th.ge50 == null ? '-' : [50, 80, 90, 100].map(v => `≥${v}: ${pct(th[`ge${v}`])}`).join(' · ');
        ui.setHtml($(ids.cards), [
          card(t('TTFT P50'), ms(summary.ttft?.p50)), card(t('TTFT P95'), ms(summary.ttft?.p95)),
          card(t('输出速度 P50'), `${tps(summary.outputTps?.p50)} t/s`),
          card(t('TPOT P50'), summary.tpot?.p50 == null ? '-' : `${Number(summary.tpot.p50).toFixed(1)}ms`),
          card(t('E2E P95'), ms(summary.e2e?.p95)), card(t('缓存命中率'), pct(summary.cacheHitRate)),
          card(t('上游处理时间均值'), ms(summary.upstreamProcessingAvg)), card(t('吞吐达标率'), thText)
        ].join(''));

        const modelRows = (data.byModel || []).map(row => {
          const label = row.name || row.id || '-';
          const disp = global.ModelIcon?.modelDisplayHtml?.(row, label, { className: 'model-inline-icon', escape: esc }) || esc(label);
          return `<tr><td>${disp}</td><td style="text-align:right;">${Number(row.requests || 0).toLocaleString('zh-CN')}</td><td style="text-align:right;">${Number(row.measuredRequests || 0).toLocaleString('zh-CN')}</td><td style="text-align:right;">${ms(row.ttft?.p50)}</td><td style="text-align:right;">${ms(row.ttft?.p75)}</td><td style="text-align:right;">${ms(row.ttft?.p95)}</td><td style="text-align:right;">${ms(row.ttft?.p99)}</td><td style="text-align:right;">${row.tpot?.p50 == null ? '-' : `${Number(row.tpot.p50).toFixed(1)}ms`}</td><td style="text-align:right;">${tps(row.outputTps?.p50)}</td><td style="text-align:right;">${ms(row.e2e?.p95)}</td><td style="text-align:right;">${pct(row.cacheHitRate)}</td></tr>`;
        }).join('');
        ui.setHtml($(ids.modelBody), modelRows || `<tr><td colspan="11" style="text-align:center;padding:18px;color:var(--muted-foreground);">${t('暂无数据')}</td></tr>`);

        const provRows = (data.byProvider || []).map(row => `<tr><td>${global.renderProviderNameTag ? global.renderProviderNameTag(row.name || row.id) : esc(row.name || row.id || '-')}</td><td style="text-align:right;">${Number(row.requests || 0).toLocaleString('zh-CN')}</td><td style="text-align:right;">${Number(row.measuredRequests || 0).toLocaleString('zh-CN')}</td><td style="text-align:right;">${ms(row.ttft?.p50)}</td><td style="text-align:right;">${ms(row.ttft?.p95)}</td><td style="text-align:right;">${tps(row.outputTps?.p50)}</td><td style="text-align:right;">${ms(row.e2e?.p95)}</td><td style="text-align:right;">${pct(row.cacheHitRate)}</td></tr>`).join('');
        ui.setHtml($(ids.providerBody), provRows || `<tr><td colspan="8" style="text-align:center;padding:18px;color:var(--muted-foreground);">${t('暂无数据')}</td></tr>`);

        const rateRows = (data.rateLimits || []).map(row => {
          const p = rateParts(row.rateLimit);
          const label = row.providerName || row.providerId;
          return `<tr><td>${global.renderProviderNameTag ? global.renderProviderNameTag(label) : esc(label || '-')}</td><td>${row.observedAt ? esc(global.CRTime ? global.CRTime.formatTime(row.observedAt) : row.observedAt) : '-'}</td><td>${esc(p.requests)}</td><td>${esc(p.tokens)}</td><td>${esc(p.reset)}</td><td>${esc(row.serviceTier || '-')}</td></tr>`;
        }).join('');
        ui.setHtml($(ids.rateBody), rateRows || `<tr><td colspan="6" style="text-align:center;padding:18px;color:var(--muted-foreground);">${t('暂无数据')}</td></tr>`);

        if (typeof global.Chart !== 'undefined') {
          const daily = data.daily || [];
          upsertChart('ttft', $(ids.ttftCanvas), {
            labels: daily.map(r => r.date),
            datasets: [
              { label: 'TTFT P50', data: daily.map(r => r.ttft?.p50), borderColor: 'var(--info)', backgroundColor: 'rgba(59,130,246,.12)', fill: true, tension: 0.25 },
              { label: 'TTFT P95', data: daily.map(r => r.ttft?.p95), borderColor: 'var(--warning)', backgroundColor: 'transparent', fill: false, tension: 0.25 }
            ]
          }, { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true } } });
          upsertChart('tps', $(ids.tpsCanvas), {
            labels: daily.map(r => r.date),
            datasets: [{ label: t('输出 TPS P50'), data: daily.map(r => r.outputTps?.p50), borderColor: 'var(--success)', backgroundColor: 'rgba(34,197,94,.12)', fill: true, tension: 0.25 }]
          }, { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true } } });
        }
      }

      function bindEvents() {
        if (bound || !rootEl) return;
        bound = true;
        $('adminStatsDays')?.addEventListener('change', () => {
          if (rootEl.style.display !== 'none') loadLatencyStats();
        });
      }

      return {
        mount(el) {
          rootEl = el;
          buildMarkup();
          bindEvents();
          return true;
        },
        onShow() { return loadLatencyStats(); },
        onHide() {},
        destroy() {
          bound = false; rootEl = null;
          for (const k of Object.keys(charts)) { try { charts[k].destroy(); } catch (_) {} delete charts[k]; }
        },
        loadLatencyStats,
        _renderLatencyStats: renderLatencyStats,
        _latencyMs: ms,
        _latencyTps: tps,
        _latencyPercent: pct,
        _latencyRateLimitParts: rateParts,
        _formatRateLimitSummary: rateSummary,
        get _latencyLoading() { return false; }
      };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
