// public/js/app/stats-02-trends-leaderboard.js — extracted console statistics methods.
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
      const find = (fragments) => entries.find(([key, value]) => {
        const k = key.toLowerCase();
        return fragments.every(fragment => k.includes(fragment)) && value != null;
      });
      const read = (fragments) => find(fragments)?.[1] || null;
      const requestRemaining = read(['requests', 'remaining']);
      const requestLimit = read(['requests', 'limit']);
      const requestReset = read(['requests', 'reset']);
      const tokenRemaining = (() => {
        const entry = entries.find(([key, value]) => {
          const k = key.toLowerCase();
          return k.includes('token') && k.includes('remaining') && !k.includes('input') && !k.includes('output') && value != null;
        });
        return entry?.[1] || null;
      })();
      const tokenLimit = (() => {
        const entry = entries.find(([key, value]) => {
          const k = key.toLowerCase();
          return k.includes('token') && k.includes('limit') && !k.includes('input') && !k.includes('output') && value != null;
        });
        return entry?.[1] || null;
      })();
      const tokenReset = (() => {
        const entry = entries.find(([key, value]) => {
          const k = key.toLowerCase();
          return k.includes('token') && k.includes('reset') && !k.includes('input') && !k.includes('output') && value != null;
        });
        return entry?.[1] || null;
      })();
      const pair = (remaining, limit, reset) => {
        if (remaining == null && limit == null) return '-';
        const head = `${remaining != null ? remaining : '-'} / ${limit != null ? limit : '-'}`;
        return reset ? `${head}（${reset}）` : head;
      };
      return {
        requests: pair(requestRemaining, requestLimit, requestReset),
        tokens: pair(tokenRemaining, tokenLimit, tokenReset),
        reset: requestReset || tokenReset || '-',
        retryAfter: rateLimit?.retry_after || null,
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
      const summaryEl = document.getElementById('latencySummaryCards');
      const modelBody = document.getElementById('latencyModelTableBody');
      const rateLimitBody = document.getElementById('latencyRateLimitTableBody');
      const notice = document.getElementById('latencyStatsNotice');
      if (!summaryEl) return;
      const seq = (this._latencyLoadSeq = (this._latencyLoadSeq || 0) + 1);
      this._latencyLoading = true;
      setHTML(summaryEl, pageLoadingHtml(t('加载延迟统计...'), { compact: true }));
      try {
        const response = await fetch(`/api/user/stats/latency?${this._latencyQueryParams().toString()}`);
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
          const parts = [];
          parts.push(t('已采集 {measured} / {total} 次请求（{rate}）', {
            measured: Number(coverage.measuredRequests || 0).toLocaleString('zh-CN'),
            total: Number(coverage.totalRequests || 0).toLocaleString('zh-CN'),
            rate: `${((Number(coverage.rate) || 0) * 100).toFixed(1)}%`
          }));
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
        if (rateLimitBody) setHTML(rateLimitBody, '');
        setHTML(summaryEl, '');
      } finally {
        if (seq === this._latencyLoadSeq) this._latencyLoading = false;
      }
    },

    _renderLatencyStats(data) {
      const summary = data.summary || {};
      const card = (label, value) => `<div class="stats-overview-card" style="background:var(--muted);color:var(--foreground);"><div class="stats-overview-content"><span class="stats-overview-label">${escapeHtml(label)}</span><span class="stats-overview-value">${escapeHtml(String(value))}</span></div></div>`;
      const thresholds = summary.tpsThresholds || {};
      const thresholdText = thresholds.ge50 == null
        ? '-'
        : [50, 80, 90, 100].map(v => `≥${v}: ${this._latencyPercent(thresholds[`ge${v}`])}`).join(' · ');
      const cards = [
        card(t('TTFT P50'), this._latencyMs(summary.ttft?.p50)),
        card(t('TTFT P95'), this._latencyMs(summary.ttft?.p95)),
        card(t('输出速度 P50'), `${this._latencyTps(summary.outputTps?.p50)} t/s`),
        card(t('TPOT P50'), `${summary.tpot?.p50 == null ? '-' : Number(summary.tpot.p50).toFixed(1)}ms`),
        card(t('E2E P95'), this._latencyMs(summary.e2e?.p95)),
        card(t('缓存命中率'), this._latencyPercent(summary.cacheHitRate)),
        card(t('上游处理时间均值'), this._latencyMs(summary.upstreamProcessingAvg)),
        card(t('吞吐达标率'), thresholdText)
      ];
      setHTML(document.getElementById('latencySummaryCards'), cards.join(''));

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
      setHTML(document.getElementById('latencyModelTableBody'), modelRows || `<tr><td colspan="11" style="text-align:center;padding:18px;color:var(--muted-foreground);">${t('暂无数据')}</td></tr>`);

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
      setHTML(document.getElementById('latencyRateLimitTableBody'), rateRows || `<tr><td colspan="6" style="text-align:center;padding:18px;color:var(--muted-foreground);">${t('暂无数据')}</td></tr>`);

      if (typeof Chart !== 'undefined') {
        const daily = data.daily || [];
        this._upsertChart('_userLatencyTtftChart', document.getElementById('userLatencyTtftChart'), 'line', {
          labels: daily.map(row => row.date),
          datasets: [
            { label: 'TTFT P50', data: daily.map(row => row.ttft?.p50), borderColor: 'var(--info)', backgroundColor: 'rgba(59,130,246,.12)', fill: true, tension: .25 },
            { label: 'TTFT P95', data: daily.map(row => row.ttft?.p95), borderColor: 'var(--warning)', backgroundColor: 'transparent', fill: false, tension: .25 }
          ]
        }, { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true } } });
        this._upsertChart('_userLatencyTpsChart', document.getElementById('userLatencyTpsChart'), 'line', {
          labels: daily.map(row => row.date),
          datasets: [{ label: t('输出 TPS P50'), data: daily.map(row => row.outputTps?.p50), borderColor: 'var(--success)', backgroundColor: 'rgba(34,197,94,.12)', fill: true, tension: .25 }]
        }, { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true } } });
      }
    },

    _ensureStatsFilterBar() {
      if (this._statsFilterBar) return this._statsFilterBar;
      const host = document.getElementById('statsFilterHost');
      if (!host || typeof window.PageFilterBar !== 'function') return null;

      const bar = new window.PageFilterBar({
        container: host,
        t: (k) => t(k),
        sticky: false,
        hideSearch: true,
        hashPrefix: '#stats',
        moreLabel: '维度筛选',
        defaults: { days: '30', model_id: '', provider_id: '', team_id: '', request_source: '', start: '', end: '' },
        labels: { days: '时间', model_id: '模型', provider_id: '供应商', team_id: 'Team', request_source: '客户端', start: '开始日期', end: '结束日期' },
        quickChips: [
          { id: 'st-7', key: 'days', value: '7', label: '最近 7 天', groupLabel: '时间' },
          { id: 'st-30', key: 'days', value: '30', label: '最近 30 天', groupLabel: '时间' },
          { id: 'st-90', key: 'days', value: '90', label: '最近 90 天', groupLabel: '时间' },
          { id: 'st-365', key: 'days', value: '365', label: '最近 1 年', groupLabel: '时间' },
          { id: 'st-custom', key: 'days', value: 'custom', label: '自定义', groupLabel: '时间' }
        ],
        advancedFields: [
          { key: 'model_id', label: '模型', allLabel: '全部模型' },
          { key: 'provider_id', label: '供应商', allLabel: '全部供应商' },
          { key: 'team_id', label: 'Team', allLabel: '全部 Team' },
          {
            key: 'request_source',
            label: '客户端',
            allLabel: '全部客户端',
            options: [
              { value: 'grok', label: 'Grok' },
              { value: 'codex', label: 'Codex' },
              { value: 'claude_code', label: 'Claude Code' },
              { value: 'opencode', label: 'OpenCode' },
              { value: 'qwen_code', label: 'Qwen Code' },
              { value: 'hermes', label: 'Hermes' },
              { value: 'openclaw', label: 'OpenClaw' },
              { value: 'deepseek_harness', label: 'DeepSeek Harness' },
              { value: 'blora_agent', label: 'Blora Agent' },
              { value: 'unknown', label: '未知/其他' }
            ]
          },
          {
            type: 'date-range',
            key: 'customRange',
            startKey: 'start',
            endKey: 'end',
            label: '自定义日期',
            visible: (s) => s.days === 'custom'
          }
        ],
        onChange: (state, meta) => {
          if (state.days === 'custom' && meta?.source === 'chip') {
            bar.advancedOpen = true;
          }
          bar.refreshVisibility();
          this.loadStats();
        }
      });

      bar.mount();
      this._statsFilterBar = bar;
      return bar;
    },

    async _loadStatsFilters() {
      try {
        const res = await fetch('/api/user/stats/filters');
        if (!res.ok) return;
        const data = await res.json();
        const bar = this._ensureStatsFilterBar();
        if (bar) {
          if (data.models) bar.setOptions('model_id', data.models.map(m => ({
            value: m.model_id, label: m.name,
            series_icon_url: m.series_icon_url || '', icon_url: m.icon_url || '', series: m.series || ''
          })));
          if (data.providers) bar.setOptions('provider_id', data.providers.map(p => ({ value: p.provider_id, label: p.name })));
          if (data.teams) bar.setOptions('team_id', data.teams.map(tm => ({ value: String(tm.id), label: tm.name })));
        }
        this._statsFiltersLoaded = true;
      } catch (e) {
        console.error(t('加载统计筛选选项失败:'), e);
      }
    },

    resetStatsFilters() {
      this._statsFilterBar?.reset({ silent: true });
      this._statsFilterBar?.refreshVisibility?.();
      this.loadStats();
    },

    filterStatsBySource(sourceId) {
      this._ensureStatsFilterBar()?.setState({ request_source: sourceId || '' }, { silent: true });
      this.loadStats();
    },

    jumpToUsageLogsBySource(sourceId) {
      this._ensureStatsFilterBar()?.setState({ request_source: sourceId || '' }, { silent: true });
      const logSource = document.getElementById('usageLogRequestSourceFilter');
      if (logSource) logSource.value = sourceId || '';
      this.switchStatsTab('logs');
      this.loadUsageLogs(1);
    },

    _ensureLeaderboardFilterBar() {
      if (this._leaderboardFilterBar) return this._leaderboardFilterBar;
      const host = document.getElementById('leaderboardFilterHost');
      if (!host || typeof window.PageFilterBar !== 'function') return null;
      const bar = new window.PageFilterBar({
        container: host,
        t: (k) => t(k),
        sticky: false,
        hashPrefix: '#leaderboard',
        showReset: false,
        requiredQuickKeys: ['days'],
        searchLabel: '搜索用户',
        searchPlaceholder: '搜索用户名...',
        defaults: { q: '', days: '30', sort: 'tokens' },
        labels: { days: '时间' },
        quickChips: [
          { id: 'lb-1', key: 'days', value: '1', label: '今日', groupLabel: '时间' },
          { id: 'lb-7', key: 'days', value: '7', label: '最近 7 天', groupLabel: '时间' },
          { id: 'lb-30', key: 'days', value: '30', label: '最近 30 天', groupLabel: '时间' },
          { id: 'lb-90', key: 'days', value: '90', label: '最近 90 天', groupLabel: '时间' },
          { id: 'lb-all', key: 'days', value: 'all', label: '总榜', groupLabel: '时间' }
        ],
        sortOptions: [
          { value: 'tokens', label: 'Token 数' },
          { value: 'requests', label: '请求数' },
          { value: 'points', label: '消耗积分' },
          { value: 'cache', label: '缓存命中率' },
          { value: 'balance', label: '当前余额' }
        ],
        primaryExtraHtml: `<button type="button" class="blora-button" data-variant="outline" data-size="sm" onclick="app.locateMeInLeaderboard()">${t('定位我')}</button>`,
        onChange: () => this.loadLeaderboard()
      });
      bar.mount();
      this._leaderboardFilterBar = bar;
      return bar;
    },

    locateMeInLeaderboard() {
      const row = document.querySelector('#leaderboardContent .leaderboard-current-row');
      if (row) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      else this.showToast(t('当前筛选范围内未上榜'), 'info');
    },

    async loadLeaderboard() {
      this._ensureLeaderboardFilterBar();
      const seq = this._leaderboardLoadSeq = (this._leaderboardLoadSeq || 0) + 1;
      const container = document.getElementById('leaderboardContent');
      if (container) setHTML(container, pageLoadingHtml(t('正在加载排行榜...'), { compact: true }));
      try {
        const st = this._leaderboardFilterBar?.getState?.() || { days: '30', sort: 'tokens', q: '' };
        const params = new URLSearchParams({ days: st.days || '30', sort: st.sort || 'tokens' });
        if (st.q) params.set('q', st.q.trim());
        const res = await fetch(`/api/user/leaderboard?${params}`);
        if (!res.ok) throw new Error(t('加载排行榜失败'));
        const data = await res.json();
        if (seq !== this._leaderboardLoadSeq) return;
        this._leaderboardFilterBar?.setResultCount(data.leaderboard?.length ? `${data.leaderboard.length} ${t('位用户')}` : '');
        this._renderLeaderboard(data);
      } catch (error) {
        if (seq !== this._leaderboardLoadSeq) return;
        console.error(t('加载排行榜失败:'), error);
        if (container) setHTML(container, `<div class="empty-state"><p style="color:var(--destructive);">${escapeHtml(error.message || t('加载失败，请稍后重试'))}</p><button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.loadLeaderboard()">${t('重试')}</button></div>`);
      }
    },

    _renderLeaderboard(data) {
      const container = document.getElementById('leaderboardContent');
      if (!container) return;

      if (!data.leaderboard || data.leaderboard.length === 0) {
        setHTML(container, '<div class="empty-state"><p>' + t('暂无排行数据') + '</p></div>');
        return;
      }

      const st = this._leaderboardFilterBar?.getState?.() || {};
      const sort = st.sort || 'tokens';
      const primaryMetric = (u, cacheRate) => {
        if (sort === 'requests') return { val: u.totalRequests.toLocaleString(), unit: t('请求') };
        if (sort === 'points') return { val: u.totalPoints.toFixed(2), unit: t('积分') };
        if (sort === 'cache') return { val: `${cacheRate}%`, unit: t('命中率') };
        if (sort === 'balance') return { val: u.balance.toFixed(2), unit: t('余额') };
        return { val: this._formatBigNumber(u.totalTokens), unit: 'Tokens' };
      };

      const rows = data.leaderboard.map(u => {
        const rank = u.rank;
        const isCurrent = u.isCurrentUser;
        const cacheRate = u.cacheHitRate !== undefined && u.cacheHitRate !== null
          ? u.cacheHitRate.toFixed(1) : '0.0';

        // 生成排名徽章
        const rankHtml = rank <= 3
          ? `<span class="rank-badge rank-${rank}" aria-label="${t('第 {n} 名', { n: rank })}">${rank}</span>`
          : `<span class="rank-num">${rank}</span>`;

        // 用户头像
        const avatarHtml = u.avatar
          ? `<img src="${escapeHtml(u.avatar)}" class="leaderboard-avatar" onerror="this.style.display='none'">`
          : `<div class="leaderboard-avatar-placeholder">${escapeHtml((u.username || '?').charAt(0).toUpperCase())}</div>`;

        return `<tr class="${isCurrent ? 'leaderboard-current-row' : ''}">
          <td class="leaderboard-rank-cell">${rankHtml}</td>
          <td>
            <div class="leaderboard-user-cell">
              ${avatarHtml}
              <span class="leaderboard-username">${escapeHtml(u.username)}</span>
              ${isCurrent ? '<span class="blora-badge" data-variant="info">' + t('我') + '</span>' : ''}
            </div>
          </td>
          <td class="leaderboard-stat-cell">${u.totalRequests.toLocaleString()}</td>
          <td class="leaderboard-stat-cell">${this._formatBigNumber(u.totalTokens)}</td>
          <td class="leaderboard-stat-cell">${u.totalPoints.toFixed(2)}</td>
          <td class="leaderboard-stat-cell">${cacheRate}%</td>
          <td class="leaderboard-stat-cell">${u.balance.toFixed(2)}</td>
        </tr>`;
      }).join('');

      const list = data.leaderboard;
      const showPodium = list.length >= 3;
      const podiumItems = showPodium ? list.slice(0, 3) : [];
      const restItems = showPodium ? list.slice(3) : list;
      const mobileAvatar = (u, cls) => u.avatar
        ? `<img src="${escapeHtml(u.avatar)}" class="${cls}" alt="" onerror="this.style.display='none'">`
        : `<div class="${cls} is-placeholder">${escapeHtml((u.username || '?').charAt(0).toUpperCase())}</div>`;
      const detailGrid = (u, cacheRate) => `
        <div class="m-lb-detail">
          <div><span>${t('请求数')}</span><strong>${u.totalRequests.toLocaleString()}</strong></div>
          <div><span>Token</span><strong>${this._formatBigNumber(u.totalTokens)}</strong></div>
          <div><span>${t('消耗积分')}</span><strong>${u.totalPoints.toFixed(2)}</strong></div>
          <div><span>${t('缓存命中')}</span><strong>${cacheRate}%</strong></div>
          <div><span>${t('当前余额')}</span><strong>${u.balance.toFixed(2)}</strong></div>
        </div>`;

      const podiumHtml = showPodium ? `
        <div class="m-lb-podium">
          ${podiumItems.map(u => {
            const cacheRate = u.cacheHitRate != null ? u.cacheHitRate.toFixed(1) : '0.0';
            const metric = primaryMetric(u, cacheRate);
            return `<button type="button" class="m-lb-podium-card rank-${u.rank}${u.isCurrentUser ? ' is-current' : ''}" onclick="this.classList.toggle('is-expanded')">
              <div class="m-lb-podium-avatar-wrap">
                ${mobileAvatar(u, 'm-lb-podium-avatar')}
                <span class="rank-badge rank-${u.rank}">${u.rank}</span>
              </div>
              <div class="m-lb-podium-name">${escapeHtml(u.username)}${u.isCurrentUser ? ` <span class="m-lb-me">${t('我')}</span>` : ''}</div>
              <div class="m-lb-podium-val">${escapeHtml(metric.val)}</div>
              <div class="m-lb-podium-unit">${escapeHtml(metric.unit)}</div>
              ${detailGrid(u, cacheRate)}
            </button>`;
          }).join('')}
        </div>` : '';

      const restHtml = restItems.length ? `
        <div class="m-lb-list">
          ${restItems.map(u => {
            const cacheRate = u.cacheHitRate != null ? u.cacheHitRate.toFixed(1) : '0.0';
            const metric = primaryMetric(u, cacheRate);
            const sub = sort === 'requests'
              ? `Token ${this._formatBigNumber(u.totalTokens)} · ${t('命中')} ${cacheRate}%`
              : `${u.totalRequests.toLocaleString()} ${t('请求')} · ${t('命中')} ${cacheRate}%`;
            return `<button type="button" class="m-lb-row${u.isCurrentUser ? ' is-current' : ''}" onclick="this.classList.toggle('is-expanded')">
              <div class="m-lb-row-main">
                <span class="m-lb-rank">${u.rank}</span>
                ${mobileAvatar(u, 'm-lb-avatar')}
                <div class="m-lb-user">
                  <div class="m-lb-name-line">
                    <span class="m-lb-name">${escapeHtml(u.username)}</span>
                    ${u.isCurrentUser ? `<span class="m-lb-me">${t('我')}</span>` : ''}
                  </div>
                  <div class="m-lb-sub">${escapeHtml(sub)}</div>
                </div>
                <div class="m-lb-metric">
                  <strong>${escapeHtml(metric.val)}</strong>
                  <span>${escapeHtml(metric.unit)}</span>
                </div>
              </div>
              ${detailGrid(u, cacheRate)}
            </button>`;
          }).join('')}
        </div>` : '';

      const mobileHtml = `
        <div class="m-leaderboard">
          <div class="m-lb-summary">
            <span>${t('共')} ${data.totalUsers} ${t('名活跃用户')}</span>
            ${data.currentUserRank > 0 ? `<span class="m-lb-my-rank">${t('我的排名')} <strong>#${data.currentUserRank}</strong></span>` : ''}
          </div>
          ${podiumHtml}
          ${restHtml}
        </div>`;

      setHTML(container, `
        ${mobileHtml}
        <div class="leaderboard-desktop">
          <div class="table-wrapper" data-m-no-cards>
            <table class="table leaderboard-table">
              <thead>
                <tr>
                  <th style="width:60px;text-align:center;">${t('排名')}</th>
                  <th>${t('用户')}</th>
                  <th style="text-align:right;">${t('请求数')}</th>
                  <th style="text-align:right;">${t('Token 数')}</th>
                  <th style="text-align:right;">${t('消耗积分')}</th>
                  <th style="text-align:right;">${t('缓存命中率')}</th>
                  <th style="text-align:right;">${t('当前余额')}</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
          <div class="leaderboard-footer">
            ${t('共')} ${data.totalUsers} ${t('名活跃用户')}
            ${data.currentUserRank > 0 ? `${t('· 您的排名：第 ')}<strong>${data.currentUserRank}${'</strong>' + t('名')}` : ''}
          </div>
        </div>
      `);
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
