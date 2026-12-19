// public/js/admin/stats-02-message-latency.js — extracted statistics methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _latencyTps(value) {
      if (value == null || !Number.isFinite(Number(value))) return '-';
      return Number(value).toFixed(1);
    },

    _latencyPercent(value) {
      if (value == null || !Number.isFinite(Number(value))) return '-';
      return `${(Number(value) * 100).toFixed(1)}%`;
    },

    _latencyRateLimitParts(rateLimit) {
      const headers = rateLimit?.headers || {};
      const entries = Object.entries(headers);
      const read = (fragments, exclude = []) => entries.find(([key, value]) => {
        const k = key.toLowerCase();
        return fragments.every(fragment => k.includes(fragment))
          && !exclude.some(fragment => k.includes(fragment))
          && value != null;
      })?.[1] || null;
      const requestRemaining = read(['requests', 'remaining']);
      const requestLimit = read(['requests', 'limit']);
      const requestReset = read(['requests', 'reset']);
      const tokenRemaining = read(['token', 'remaining'], ['input', 'output']);
      const tokenLimit = read(['token', 'limit'], ['input', 'output']);
      const tokenReset = read(['token', 'reset'], ['input', 'output']);
      const pair = (remaining, limit, reset) => {
        if (remaining == null && limit == null) return '-';
        const head = `${remaining != null ? remaining : '-'} / ${limit != null ? limit : '-'}`;
        return reset ? `${head}（${reset}）` : head;
      };
      return {
        requests: pair(requestRemaining, requestLimit, requestReset),
        tokens: pair(tokenRemaining, tokenLimit, tokenReset),
        reset: requestReset || tokenReset || '-',
      };
    },

    _formatRateLimitSummary(rateLimit) {
      if (!rateLimit) return '-';
      if (typeof rateLimit === 'string') {
        try { rateLimit = JSON.parse(rateLimit); } catch { return '-'; }
      }
      const parts = this._latencyRateLimitParts(rateLimit);
      const out = [];
      if (parts.requests !== '-') out.push(`${t('请求')} ${parts.requests}`);
      if (parts.tokens !== '-') out.push(`Token ${parts.tokens}`);
      if (rateLimit.retry_after) out.push(`Retry-After ${rateLimit.retry_after}`);
      if (!out.length) out.push(t('已采集响应头（无标准限流字段）'));
      return out.join(' · ');
    },

    async loadLatencyStats() {
      const summaryEl = document.getElementById('adminLatencySummaryCards');
      const modelBody = document.getElementById('adminLatencyModelTableBody');
      const providerBody = document.getElementById('adminLatencyProviderTableBody');
      const rateLimitBody = document.getElementById('adminLatencyRateLimitTableBody');
      const notice = document.getElementById('adminLatencyNotice');
      if (!summaryEl) return;
      const seq = (this._latencyLoadSeq = (this._latencyLoadSeq || 0) + 1);
      const loading = pageLoadingHtml(t('加载延迟统计...'), { compact: true });
      [summaryEl, modelBody, providerBody, rateLimitBody].forEach(el => { if (el) setHTML(el, loading); });
      if (notice) notice.textContent = t('正在加载延迟统计...');
      try {
        const days = document.getElementById('adminStatsDays')?.value || '30';
        const response = await fetch(`/api/admin/stats/latency?days=${encodeURIComponent(days)}`);
        if (!response.ok) {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error || t('延迟统计加载失败'));
        }
        const data = await response.json();
        if (seq !== this._latencyLoadSeq) return;
        this._renderLatencyStats(data);

        if (notice) {
          const coverage = data.coverage || {};
          const windowInfo = data.window || {};
          const parts = [
            t('已采集 {measured} / {total} 次请求（{rate}）', {
              measured: Number(coverage.measuredRequests || 0).toLocaleString('zh-CN'),
              total: Number(coverage.totalRequests || 0).toLocaleString('zh-CN'),
              rate: `${((Number(coverage.rate) || 0) * 100).toFixed(1)}%`
            })
          ];
          if (windowInfo.clipped) parts.push(t('查询范围已裁剪为最近 {days} 天', { days: windowInfo.maxDays || 90 }));
          if (!Number(coverage.measuredRequests || 0)) {
            parts.push(t('所选范围的记录尚未包含延迟指标；新请求产生后会显示 TTFT、TPOT、输出速度等数据。'));
          }
          notice.textContent = parts.join(' ');
        }
      } catch (error) {
        if (seq !== this._latencyLoadSeq) return;
        console.error(t('延迟统计加载失败:'), error);
        if (notice) notice.textContent = error.message || t('延迟统计加载失败');
        if (modelBody) setHTML(modelBody, `<tr><td colspan="11" style="text-align:center;padding:18px;color:var(--destructive);">${escapeHtml(error.message || t('加载失败'))}</td></tr>`);
        if (providerBody) setHTML(providerBody, '');
        if (rateLimitBody) setHTML(rateLimitBody, '');
      }
    },

    _renderLatencyStats(data) {
      const summary = data.summary || {};
      const card = (label, value) => `<div class="stats-overview-card" style="background:var(--muted);color:var(--foreground);"><div class="stats-overview-content"><span class="stats-overview-label">${escapeHtml(label)}</span><span class="stats-overview-value">${escapeHtml(String(value))}</span></div></div>`;
      const thresholds = summary.tpsThresholds || {};
      const thresholdText = thresholds.ge50 == null
        ? '-'
        : [50, 80, 90, 100].map(v => `≥${v}: ${this._latencyPercent(thresholds[`ge${v}`])}`).join(' · ');
      setHTML(document.getElementById('adminLatencySummaryCards'), [
        card(t('TTFT P50'), this._latencyMs(summary.ttft?.p50)),
        card(t('TTFT P95'), this._latencyMs(summary.ttft?.p95)),
        card(t('输出速度 P50'), `${this._latencyTps(summary.outputTps?.p50)} t/s`),
        card(t('TPOT P50'), `${summary.tpot?.p50 == null ? '-' : Number(summary.tpot.p50).toFixed(1)}ms`),
        card(t('E2E P95'), this._latencyMs(summary.e2e?.p95)),
        card(t('缓存命中率'), this._latencyPercent(summary.cacheHitRate)),
        card(t('上游处理时间均值'), this._latencyMs(summary.upstreamProcessingAvg)),
        card(t('吞吐达标率'), thresholdText)
      ].join(''));

      const modelRows = (data.byModel || []).map(row => {
        const modelLabel = row.name || row.id || '-';
        const modelDisplay = window.ModelIcon?.modelDisplayHtml?.(row, modelLabel, { className: 'model-inline-icon', escape: escapeHtml })
          || escapeHtml(modelLabel);
        return `<tr>
        <td>${modelDisplay}</td>
        <td style="text-align:right;">${Number(row.requests || 0).toLocaleString('zh-CN')}</td>
        <td style="text-align:right;">${Number(row.measuredRequests || 0).toLocaleString('zh-CN')}</td>
        <td style="text-align:right;">${this._latencyMs(row.ttft?.p50)}</td>
        <td style="text-align:right;">${this._latencyMs(row.ttft?.p75)}</td>
        <td style="text-align:right;">${this._latencyMs(row.ttft?.p95)}</td>
        <td style="text-align:right;">${this._latencyMs(row.ttft?.p99)}</td>
        <td style="text-align:right;">${row.tpot?.p50 == null ? '-' : `${Number(row.tpot.p50).toFixed(1)}ms`}</td>
        <td style="text-align:right;">${this._latencyTps(row.outputTps?.p50)}</td>
        <td style="text-align:right;">${this._latencyMs(row.e2e?.p95)}</td>
        <td style="text-align:right;">${this._latencyPercent(row.cacheHitRate)}</td>
      </tr>`;
      }).join('');
      setHTML(document.getElementById('adminLatencyModelTableBody'), modelRows || `<tr><td colspan="11" style="text-align:center;padding:18px;color:var(--muted-foreground);">${t('暂无数据')}</td></tr>`);

      const providerRows = (data.byProvider || []).map(row => `<tr>
        <td>${renderProviderNameTag(row.name || row.id) || escapeHtml(row.name || row.id || '-')}</td>
        <td style="text-align:right;">${Number(row.requests || 0).toLocaleString('zh-CN')}</td>
        <td style="text-align:right;">${Number(row.measuredRequests || 0).toLocaleString('zh-CN')}</td>
        <td style="text-align:right;">${this._latencyMs(row.ttft?.p50)}</td>
        <td style="text-align:right;">${this._latencyMs(row.ttft?.p95)}</td>
        <td style="text-align:right;">${this._latencyTps(row.outputTps?.p50)}</td>
        <td style="text-align:right;">${this._latencyMs(row.e2e?.p95)}</td>
        <td style="text-align:right;">${this._latencyPercent(row.cacheHitRate)}</td>
      </tr>`).join('');
      setHTML(document.getElementById('adminLatencyProviderTableBody'), providerRows || `<tr><td colspan="8" style="text-align:center;padding:18px;color:var(--muted-foreground);">${t('暂无数据')}</td></tr>`);

      const rateRows = (data.rateLimits || []).map(row => {
        const parts = this._latencyRateLimitParts(row.rateLimit);
        return `<tr>
          <td>${renderProviderNameTag(row.providerName || row.providerId) || escapeHtml(row.providerName || row.providerId || '-')}</td>
          <td>${row.observedAt ? escapeHtml(CRTime.formatTime(row.observedAt)) : '-'}</td>
          <td>${escapeHtml(parts.requests)}</td>
          <td>${escapeHtml(parts.tokens)}</td>
          <td>${escapeHtml(parts.reset)}</td>
          <td>${escapeHtml(row.serviceTier || '-')}</td>
        </tr>`;
      }).join('');
      setHTML(document.getElementById('adminLatencyRateLimitTableBody'), rateRows || `<tr><td colspan="6" style="text-align:center;padding:18px;color:var(--muted-foreground);">${t('暂无数据')}</td></tr>`);

      if (typeof Chart !== 'undefined') {
        const daily = data.daily || [];
        this._upsertChart('_adminLatencyTtftChart', document.getElementById('adminLatencyTtftChart'), 'line', {
          labels: daily.map(row => row.date),
          datasets: [
            { label: 'TTFT P50', data: daily.map(row => row.ttft?.p50), borderColor: 'var(--info)', backgroundColor: 'rgba(59,130,246,.12)', fill: true, tension: .25 },
            { label: 'TTFT P95', data: daily.map(row => row.ttft?.p95), borderColor: 'var(--warning)', backgroundColor: 'transparent', fill: false, tension: .25 }
          ]
        }, { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true } } });
        this._upsertChart('_adminLatencyTpsChart', document.getElementById('adminLatencyTpsChart'), 'line', {
          labels: daily.map(row => row.date),
          datasets: [{ label: t('输出 TPS P50'), data: daily.map(row => row.outputTps?.p50), borderColor: 'var(--success)', backgroundColor: 'rgba(34,197,94,.12)', fill: true, tension: .25 }]
        }, { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true } } });
      }
    },

    _resolveChartColor(value, style, glass = false) {
      if (Array.isArray(value)) return value.map(item => this._resolveChartColor(item, style, glass));
      if (typeof value !== 'string' || !value.includes('var(')) return value;
      return value.replace(/var\(\s*(--[\w-]+)\s*(?:,([^()]*))?\)/g, (_, name, fallback) => {
        const alias = glass ? AdminApp.GLASS_CHART_TOKENS[name] : '';
        return (alias && style.getPropertyValue(alias).trim()) || style.getPropertyValue(name).trim() || (fallback || '').trim() || '#8e8e93';
      });
    },

    _resolveChartDataset(ds, style) {
      const out = {};
      ['borderColor', 'backgroundColor', 'pointBackgroundColor', 'pointBorderColor', 'hoverBackgroundColor', 'hoverBorderColor'].forEach(key => {
        if (ds[key] != null) out[key] = this._resolveChartColor(ds[key], style);
      });
      return out;
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
