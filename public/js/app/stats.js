// public/js/app/stats.js — 51 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadProjectWorkStats() {
      const range = document.getElementById('projectWorkTimeRange')?.value || document.getElementById('statsTimeRange')?.value || '30';
      const source = document.getElementById('projectWorkSourceFilter')?.value || document.getElementById('statsSourceFilter')?.value || '';
      const statusEl = document.getElementById('projectWorkStatus');
      const summaryEl = document.getElementById('projectWorkSummary');
      const recentEl = document.getElementById('projectWorkRecent');
      const projectsEl = document.getElementById('projectWorkProjects');
      const seq = this._projectWorkLoadSeq = (this._projectWorkLoadSeq || 0) + 1;
      if (range === 'custom') {
        const start = document.getElementById('projectWorkStartDate')?.value || document.getElementById('statsStartDate')?.value || '';
        const end = document.getElementById('projectWorkEndDate')?.value || document.getElementById('statsEndDate')?.value || '';
        if (!start || !end || start > end) {
          const message = '<div class="project-work-empty">' + t('请选择有效的开始和结束日期') + '</div>';
          [summaryEl, recentEl, projectsEl].forEach(el => { if (el) setHTML(el, message); });
          if (statusEl) statusEl.textContent = t('请选择有效的开始和结束日期');
          return;
        }
      }
      [summaryEl, recentEl, projectsEl].forEach((el) => { if (el) setHTML(el, '<div class="project-work-loading" role="status">' + t('正在读取项目活动...') + '</div>'); });
      try {
        const params = new URLSearchParams();
        if (range === 'custom') {
          const start = document.getElementById('projectWorkStartDate')?.value || document.getElementById('statsStartDate')?.value || '';
          const end = document.getElementById('projectWorkEndDate')?.value || document.getElementById('statsEndDate')?.value || '';
          params.set('start', start);
          params.set('end', end);
        } else {
          params.set('days', range);
        }
        if (source) params.set('request_source', source);
        const res = await fetch(`/api/user/project-stats?${params}`);
        if (!res.ok) throw new Error(t('项目工作统计加载失败'));
        const data = await res.json();
        if (seq !== this._projectWorkLoadSeq) return;
        const summary = data.summary || {};
        const projects = Array.isArray(data.projects) ? data.projects : [];
        const fmt = (value) => Number(value || 0).toLocaleString();
        const fmtTok = (value) => { const n = Number(value || 0); return `<span title="${n.toLocaleString()}">${this._formatBigNumber(n)}</span>`; };
        const money = (value) => Number(value || 0).toFixed(2);
        const date = (value) => value ? CRTime.formatDate(value) : '-';
        const status = summary.analysis_status || {};
        if (statusEl) statusEl.textContent = status.pending_requests ? `${t('后台还有')}${fmt(status.pending_requests)}${t('条记录待整理')}` : `${t('已同步 · 最近更新')}${date(status.last_scanned_at)}`;
          if (!projects.length) {
          const empty = '<div class="project-work-empty"><strong>' + t('还没有项目活动') + '</strong><span>' + t('当你的 Harness 请求包含工作区信息后，这里会自动形成项目工作记录。') + '</span></div>';
          [summaryEl, recentEl, projectsEl].forEach((el) => { if (el) setHTML(el, empty); });
          return;
        }
        const cards = [
          [t('活跃项目'), fmt(summary.projects), t('个工作区')],
          [t('活跃天数'), fmt(summary.active_days), t('天')],
          [t('AI 请求'), fmt(summary.requests), t('次调用')],
          ['Token', fmtTok(summary.tokens), t('总投入')],
          [t('最近活动'), date(summary.last_activity), t('最后一次工作')],
        ];
        setHTML(summaryEl, cards.map(([label, value, sub]) => `<div class="project-work-stat"><span>${escapeHtml(label)}</span><strong>${value}</strong><small>${sub}</small></div>`).join(''));
        setHTML(recentEl, projects.slice(0, 4).map((p, i) => `<button class="project-work-recent-item" type="button" onclick="app.copyProjectPath(${JSON.stringify(p.workspace_path)})"><span class="project-work-rank">0${i + 1}</span><span class="project-work-recent-main"><strong>${escapeHtml(this.projectDisplayName(p.workspace_path))}</strong><small>${fmt(p.requests)}${t('次 ·')}${fmtTok(p.tokens)}${t('Token · 最近')}${date(p.last_activity)}</small></span><span class="project-work-arrow">→</span></button>`).join(''));
        setHTML(projectsEl, projects.map((p) => `<article class="project-work-project-card"><div class="project-work-project-top"><div class="project-work-project-icon">${escapeHtml(this.projectProjectMark(p.workspace_path))}</div><div class="project-work-project-title"><h4>${escapeHtml(this.projectDisplayName(p.workspace_path))}</h4><button type="button" onclick="app.copyProjectPath(${JSON.stringify(p.workspace_path)}${t(')" title="' + t('复制工作区路径') + '">')}${escapeHtml(p.workspace_path)}${'</button></div></div><div class="project-work-project-metrics"><div><span>' + t('请求')}</span><strong>${fmt(p.requests)}</strong></div><div><span>Token</span><strong>${fmtTok(p.tokens)}${'</strong></div><div><span>' + t('活跃')}</span><strong>${fmt(p.active_days)}${t('天')}</strong></div><div><span>最近</span><strong>${date(p.last_activity)}</strong></div></div><div class="project-work-project-footer"><span>${Object.keys(p.sources || {}).map(escapeHtml).join(' · ') || t('未标记客户端')}</span><span>${money(p.cost)}${t('积分')}</span></div></article>`).join(''));
        if (typeof Chart !== 'undefined') this._upsertChart('_userProjectDailyChart', document.getElementById('userProjectDailyChart'), 'line', { labels: (data.daily || []).map(r => r.date), datasets: [{ label: t('AI 请求'), data: (data.daily || []).map(r => r.requests), borderColor: 'var(--chart-6, #0f766e)', backgroundColor: 'rgba(15,118,110,.14)', fill: true, tension: .3 }, { label: t('活跃项目'), data: (data.daily || []).map(r => r.projects), borderColor: 'var(--warning)', backgroundColor: 'transparent', fill: false, tension: .3, yAxisID: 'projects' }] }, { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true }, projects: { beginAtZero: true, position: 'right', grid: { drawOnChartArea: false } } } });
      } catch (error) {
        if (seq !== this._projectWorkLoadSeq) return;
        console.error(error);
        if (statusEl) statusEl.textContent = t('同步失败');
        const message = `<div class="project-work-empty project-work-error"><strong>${t('项目统计暂时不可用')}</strong><span>${escapeHtml(error.message)}</span></div>`;
        [summaryEl, recentEl, projectsEl].forEach((el) => { if (el) setHTML(el, message); });
      }
    },

    projectDisplayName(path) {
      const value = String(path || '').replace(/[\\/]+$/, '');
      return value.split(/[\\/]/).pop() || value || t('未命名项目');
    },

    projectProjectMark(path) {
      const name = this.projectDisplayName(path).replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
      return (name.slice(0, 2) || 'AI').toUpperCase();
    },

    async copyProjectPath(path) {
      try {
        await navigator.clipboard.writeText(String(path || ''));
        this.showToast(t('工作区路径已复制'), 'success');
      } catch (_) {
        this.showToast(t('复制失败，请手动选择路径'), 'error');
      }
    },

    async loadMessageStats() {
      const seq = this._userMessageStatsSeq = (this._userMessageStatsSeq || 0) + 1;
      const summaryEl = document.getElementById('userMessageStatsSummary');
      const blockEl = document.getElementById('userMessageStatsBlockTable');
      const sourceEl = document.getElementById('userMessageStatsSourceTable');
      const loading = pageLoadingHtml(t('正在读取项目活动...'), { compact: true });
      [summaryEl, blockEl, sourceEl].forEach((el) => { if (el) setHTML(el, loading); });
      try {
        const params = new URLSearchParams({ days: document.getElementById('statsTimeRange')?.value || '30' });
        const source = document.getElementById('statsSourceFilter')?.value || '';
        if (source) params.set('request_source', source);
        const res = await fetch(`/api/user/message-stats?${params}`);
        if (!res.ok) throw new Error(t('消息统计加载失败'));
        const data = await res.json();
        if (seq !== this._userMessageStatsSeq) return;
        const s = data.summary || {};
        if (!data || data.error) throw new Error(data.error || t('消息统计返回数据为空'));
        if (!(data.by_workspace || []).length && !(data.daily || []).length) {
          const empty = '<div class="empty-state" style="padding:28px;text-align:center;color:var(--muted-foreground);">' + t('所选时间范围内暂无可分析的项目消息记录') + '</div>';
          [summaryEl, blockEl, sourceEl].forEach((el) => { if (el) setHTML(el, empty); });
          return;
        }
        const row = (label, value) => `<div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);">${label}</span><strong>${value}</strong></div>`;
        const analysisStatus = s.analysis_status || {};
        const pendingLabel = analysisStatus.pending_requests ? row(t('后台待分析'), analysisStatus.pending_requests.toLocaleString()) : '';
        const fmtTok = (v) => { const n = Number(v || 0); return `<span title="${n.toLocaleString()}">${this._formatBigNumber(n)}</span>`; };
        setHTML(document.getElementById('userMessageStatsSummary'), [row(t('活跃请求'), s.analyzed_requests || 0), row(t('项目数'), (data.by_workspace || []).length), row(t('活跃天数'), s.active_days || 0), row(t('日均请求'), Number(s.avg_daily_requests || 0).toFixed(1)), row(t('总 Token'), fmtTok(s.total_tokens)), row(t('Git 状态率'), `${((s.git_rate || 0) * 100).toFixed(1)}%`), pendingLabel].join(''));
        const table = (headers, rows) => `<div style="overflow-x:auto;overflow-y:hidden;"><table class="stats-table"><thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows || ('<tr><td colspan="4" style="text-align:center;padding:18px;color:var(--muted-foreground);">' + t('暂无数据') + '</td></tr>')}</tbody></table></div>`;
        setHTML(document.getElementById('userMessageStatsBlockTable'), table([t('区块'), t('请求数'), t('出现次数')], (data.by_block || []).map(r => `<tr><td><code>${escapeHtml(r.block)}</code></td><td>${r.requests}</td><td>${r.occurrences}</td></tr>`).join('')));
        setHTML(document.getElementById('userMessageStatsSourceTable'), table(['Harness', t('请求数'), t('平均消息'), t('平均字符'), 'Token'], (data.by_source || []).map(r => { const n = Number(r.tokens || 0); return `<tr><td>${escapeHtml(r.request_source)}</td><td>${r.requests}</td><td>${(r.messages / Math.max(r.requests, 1)).toFixed(1)}</td><td>${Math.round(r.characters / Math.max(r.requests, 1)).toLocaleString()}</td><td title="${n.toLocaleString()}">${this._formatBigNumber(n)}</td></tr>`; }).join('')));
        if (typeof Chart !== 'undefined') this._upsertChart('_userMessageStatsDailyChart', document.getElementById('userMessageStatsDailyChart'), 'line', { labels: (data.daily || []).map(r => r.date), datasets: [{ label: t('请求数'), data: (data.daily || []).map(r => r.requests), borderColor: 'var(--info)', backgroundColor: 'rgba(59,130,246,.15)', fill: true, tension: .25 }, { label: 'Token', data: (data.daily || []).map(r => r.tokens), borderColor: 'var(--purple)', fill: false, tension: .25 }] }, { responsive: true, maintainAspectRatio: false });
      } catch (error) {
        if (seq !== this._userMessageStatsSeq) return;
        console.error(error);
        const message = `<p style="color:var(--destructive);">${escapeHtml(error.message || t('消息统计加载失败'))}</p>`;
        [summaryEl, blockEl, sourceEl].forEach(el => { if (el) setHTML(el, message); });
      }
    },

    async loadLiveActivity() {
      const wrap = document.getElementById('liveActivitySection');
      if (!wrap) return;
      try {
        const res = await fetch('/api/client-events/live?window=300');
        if (!res.ok) throw new Error('live activity failed');
        const data = await res.json();
        const sources = Array.isArray(data.sources) ? data.sources : [];
        const sessions = Array.isArray(data.sessions) ? data.sessions : [];
        const machines = data.machines && typeof data.machines === 'object' ? Object.values(data.machines) : [];
        // 无任何数据（还没客户端上报过）就隐藏整块
        const totalEvents = sources.reduce((a, s) => a + (Number(s.total_events) || 0), 0);
        if (totalEvents === 0) {
          wrap.style.display = 'none';
          return;
        }
        wrap.style.display = '';
        const byHarness = {};
        sources.forEach((s) => { byHarness[s.harness] = s; });
        const rows = this._libraryHarnessList()
          .filter((h) => byHarness[h.id])
          .map((h) => {
            const s = byHarness[h.id];
            const meta = this._usageRequestSourceMeta(h.id);
            const last = s.last_event_at ? this.formatRelativeTime(s.last_event_at) : '-';
            return `<div class="live-activity-row">
              <span class="live-activity-harness">${this._harnessIconHtml(h.id, 16)} ${escapeHtml(meta.label)}</span>
              <span class="live-activity-num" title="${Number(s.active_sessions) || 0} ${t('个活跃会话')}">${this._formatBigNumber(Number(s.active_sessions) || 0)} ${t('个活跃会话')}</span>
              <span class="live-activity-num" title="${Number(s.tool_calls) || 0} ${t('次工具调用')} / 5 ${t('分钟')}">${this._formatBigNumber(Number(s.tool_calls) || 0)} ${t('次工具调用')}</span>
              <span class="live-activity-last">${escapeHtml(last)}</span>
            </div>`;
          });
        const sessLines = sessions.slice(0, 8).map((sess) => {
          const meta = this._usageRequestSourceMeta(sess.harness);
          const dir = (sess.cwd || '').split('/').filter(Boolean).pop() || sess.cwd || '-';
          const when = sess.ts ? this.formatRelativeTime(sess.ts) : '-';
          return `<div class="live-activity-sess">
            <span class="live-activity-harness">${this._harnessIconHtml(sess.harness, 14)} ${escapeHtml(meta.label)}</span>
            <span class="live-activity-cwd" title="${escapeHtml(sess.cwd || '')}">${escapeHtml(dir)}</span>
            ${sess.tool_name ? `<span class="live-activity-tool">${escapeHtml(sess.tool_name)}</span>` : ''}
            <span class="live-activity-last">${escapeHtml(when)}</span>
          </div>`;
        });
        setHTML(document.getElementById('liveActivityRows'), rows.join(''));
        setHTML(document.getElementById('liveActivityMachines'), machines.slice(0, 8).map(machine => `<div class="live-activity-sess"><span class="live-activity-harness">${escapeHtml(machine.name || '未命名机器')}</span><span>${escapeHtml(machine.harness || '-')}</span><span>${escapeHtml(machine.last_session || '-')}</span><span class="live-activity-last">${machine.suspected_offline ? escapeHtml(t('疑似离线')) : escapeHtml(t('在线'))}</span></div>`).join(''));
        setHTML(document.getElementById('liveActivitySessions'),
          sessLines.join('') || `<div class="live-activity-empty">${t('最近 5 分钟没有活跃会话')}</div>`);
      } catch (_e) {
        // 看板加载失败不打扰主流程，静默保留旧内容
      }
    },

    async loadStats() {
      window.CrewRouterQuotaStats?.refresh('user');
      const rangeSelect = document.getElementById('statsTimeRange');
      const customRange = document.getElementById('statsCustomDateRange');
      const range = rangeSelect?.value || '30';
      if (customRange) customRange.style.display = range === 'custom' ? 'flex' : 'none';

      // 加载筛选选项（仅首次）
      if (!this._statsFiltersLoaded) {
        await this._loadStatsFilters();
      }

      const modelId = document.getElementById('statsModelFilter')?.value || '';
      const providerId = document.getElementById('statsProviderFilter')?.value || '';
      const teamId = document.getElementById('statsTeamFilter')?.value || '';
      const sourceId = document.getElementById('statsSourceFilter')?.value || '';
      const filterParams = [
        modelId && `model_id=${encodeURIComponent(modelId)}`,
        providerId && `provider_id=${encodeURIComponent(providerId)}`,
        teamId && `team_id=${encodeURIComponent(teamId)}`,
        sourceId && `request_source=${encodeURIComponent(sourceId)}`
      ].filter(Boolean).join('&');

      if (range === 'custom') {
        customRange.style.display = 'flex';
        const start = document.getElementById('statsStartDate').value;
        const end = document.getElementById('statsEndDate').value;
        if (!start || !end) return;
        await this._fetchStats(`start=${start}&end=${end}${filterParams ? '&' + filterParams : ''}`);
      } else {
        customRange.style.display = 'none';
        await this._fetchStats(`days=${range}${filterParams ? '&' + filterParams : ''}`);
      }
      if (document.getElementById('statsTabMulti')?.style.display === 'block') {
        window.CrewRouterMultiDimension?.load('user');
      }
      if (document.getElementById('statsTabLatency')?.style.display === 'block') {
        this.loadLatencyStats();
      }
    },

    _latencyQueryParams() {
      const params = new URLSearchParams();
      const range = document.getElementById('statsTimeRange')?.value || '30';
      if (range === 'custom') {
        const start = document.getElementById('statsStartDate')?.value;
        const end = document.getElementById('statsEndDate')?.value;
        if (start) params.set('start', start);
        if (end) params.set('end', end);
      } else {
        params.set('days', range);
      }
      const modelId = document.getElementById('statsModelFilter')?.value || '';
      const providerId = document.getElementById('statsProviderFilter')?.value || '';
      const sourceId = document.getElementById('statsSourceFilter')?.value || '';
      if (modelId) params.set('model_id', modelId);
      if (providerId) params.set('provider_id', providerId);
      if (sourceId) params.set('request_source', sourceId);
      return params;
    },

    _latencyMs(value) {
      if (value == null || !Number.isFinite(Number(value))) return '-';
      return `${Math.round(Number(value)).toLocaleString('zh-CN')}ms`;
    },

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

      const modelRows = (data.byModel || []).map(row => `<tr>
        <td>${escapeHtml(row.name || row.id || '-')}</td>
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
      </tr>`).join('');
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

    async _loadStatsFilters() {
      try {
        const res = await fetch('/api/user/stats/filters');
        if (!res.ok) return;
        const data = await res.json();

        const modelSelect = document.getElementById('statsModelFilter');
        const providerSelect = document.getElementById('statsProviderFilter');
        const teamSelect = document.getElementById('statsTeamFilter');

        if (modelSelect && data.models) {
          setHTML(modelSelect, '<blora-option value="">' + t('全部模型') + '</blora-option>' +
            data.models.map(m => `<blora-option value="${escapeHtml(m.model_id)}">${escapeHtml(m.name)}</blora-option>`).join(''));
        }
        if (providerSelect && data.providers) {
          setHTML(providerSelect, '<blora-option value="">' + t('全部供应商') + '</blora-option>' +
            data.providers.map(p => `<blora-option value="${escapeHtml(p.provider_id)}">${escapeHtml(p.name)}</blora-option>`).join(''));
        }
        if (teamSelect && data.teams) {
          setHTML(teamSelect, '<blora-option value="">' + t('全部 Team') + '</blora-option>' +
            data.teams.map(t => `<blora-option value="${t.id}">${escapeHtml(t.name)}</blora-option>`).join(''));
        }

        this._statsFiltersLoaded = true;
      } catch (e) {
        console.error(t('加载统计筛选选项失败:'), e);
      }
    },

    resetStatsFilters() {
      document.getElementById('statsTimeRange').value = '30';
      document.getElementById('statsModelFilter').value = '';
      document.getElementById('statsProviderFilter').value = '';
      document.getElementById('statsTeamFilter').value = '';
      const sourceEl = document.getElementById('statsSourceFilter');
      if (sourceEl) sourceEl.value = '';
      document.getElementById('statsCustomDateRange').style.display = 'none';
      this.loadStats();
    },

    filterStatsBySource(sourceId) {
      const el = document.getElementById('statsSourceFilter');
      if (el) el.value = sourceId || '';
      this.loadStats();
    },

    jumpToUsageLogsBySource(sourceId) {
      const statsSource = document.getElementById('statsSourceFilter');
      if (statsSource) statsSource.value = sourceId || '';
      const logSource = document.getElementById('usageLogRequestSourceFilter');
      if (logSource) logSource.value = sourceId || '';
      this.switchStatsTab('logs');
      this.loadUsageLogs(1);
    },

    async loadLeaderboard() {
      const seq = this._leaderboardLoadSeq = (this._leaderboardLoadSeq || 0) + 1;
      const container = document.getElementById('leaderboardContent');
      if (container) setHTML(container, pageLoadingHtml(t('正在加载排行榜...'), { compact: true }));
      try {
        const days = document.getElementById('leaderboardTimeRange').value;
        const sort = document.getElementById('leaderboardSort').value;
        const res = await fetch(`/api/user/leaderboard?days=${days}&sort=${sort}`);
        if (!res.ok) throw new Error(t('加载排行榜失败'));
        const data = await res.json();
        if (seq !== this._leaderboardLoadSeq) return;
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

      setHTML(container, `
        <div class="table-wrapper">
          <table class="table leaderboard-table">
            <thead>
              <tr>
                <th style="width:60px;text-align:center;">排名</th>
                <th>用户</th>
                <th style="text-align:right;">请求数</th>
                <th style="text-align:right;">Token 数</th>
                <th style="text-align:right;">消耗积分</th>
                <th style="text-align:right;">缓存命中率</th>
                <th style="text-align:right;">当前余额</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        <div class="leaderboard-footer">
          共 ${data.totalUsers} 名活跃用户
          ${data.currentUserRank > 0 ? `${t('· 您的排名：第 ')}<strong>${data.currentUserRank}${'</strong>' + t('名')}` : ''}
        </div>
      `);
    },

    _formatBigNumber(num) {
      if (!num && num !== 0) return '-';
      const compact = (value, unit, digits) => {
        const text = Number((value / unit).toFixed(digits)).toString();
        return `${text}${unit === 1000000000 ? 'B' : unit === 1000000 ? 'M' : 'K'}`;
      };
      if (num >= 1000000000) return compact(num, 1000000000, 2);
      if (num >= 1000000) return compact(num, 1000000, 2);
      if (num >= 1000) return compact(num, 1000, 1);
      return Number(num).toLocaleString();
    },

    async _fetchStats(params) {
      const seq = (this._statsLoadSeq = (this._statsLoadSeq || 0) + 1);
      const details = document.getElementById('detailedStats');
      if (details) {
        details.setAttribute('aria-busy', 'true');
        setHTML(details, pageLoadingHtml(t('正在加载统计数据...'), { compact: true }));
      }
      try {
        const res = await fetch(`/api/user/stats?${params}`);
        if (!res.ok) throw new Error(t('加载失败'));
        const data = await res.json();
        if (seq !== this._statsLoadSeq) return; // 丢弃过期响应
        this._statsData = data;
        this._renderStatsOverview();
        this._renderOverviewInsights();
        this._renderDailyCharts();
        this._renderHourlyChart();
        this._renderModelCharts();
        this._renderApiKeyChart();
        this._renderSourceCharts();
        this._renderDailyTable();
        this._renderModelTable();
        this._renderApiKeyTable();
        this._renderSourceTable();
        this._renderSourceModelTable();
      } catch (error) {
        if (seq !== this._statsLoadSeq) return;
        console.error(t('加载统计数据失败:'), error);
        if (details) setHTML(details, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载统计数据失败'))}</p>`);
      } finally {
        if (seq === this._statsLoadSeq) details?.removeAttribute('aria-busy');
      }
    },

    _renderStatsOverview() {
      const d = this._statsData;
      if (!d) return;
      const s = d.summary || {};
      const totalReqs = parseInt(s.total_requests || 0);
      const totalTokens = parseInt(s.total_tokens || 0);
      const totalPrompt = parseInt(s.total_prompt_tokens || 0);
      const totalCompletion = parseInt(s.total_completion_tokens || 0);
      const totalCached = parseInt(s.total_cached_tokens || 0);
      const totalCost = parseFloat(s.total_cost || 0);
      const avgLatency = parseFloat(s.avg_latency || 0);
      const daily = Array.isArray(d.daily) ? d.daily : [];
      const days = daily.length || 1;

      document.getElementById('statsTotalRequests').textContent = totalReqs.toLocaleString();
      document.getElementById('statsTotalTokens').textContent = this._formatBigNumber(totalTokens);
      document.getElementById('statsTotalCost').textContent = totalCost.toFixed(4) + t(' 积分');
      document.getElementById('statsAvgLatency').textContent = Math.round(avgLatency) + 'ms';
      document.getElementById('statsAvgDailyRequests').textContent = t('日均 ') + Math.round(totalReqs / days).toLocaleString();
      document.getElementById('statsAvgDailyCost').textContent = t('日均 ') + (totalCost / days).toFixed(4) + t(' 积分');

      document.getElementById('statsTokenBreakdown').textContent = `${t('输入')}${this._formatBigNumber(totalPrompt)}${t('/ 输出')}${this._formatBigNumber(totalCompletion)}`;
      document.getElementById('statsAvgTokensPerReq').textContent = t('平均 ') + (totalReqs > 0 ? this._formatBigNumber(Math.round(totalTokens / totalReqs)) : 0) + t(' Token/请求');

      const identifiedRate = parseFloat(s.identified_rate != null ? s.identified_rate : (d.sourceSummary?.identified_rate || 0));
      const activeSources = parseInt(s.active_sources != null ? s.active_sources : (d.sourceSummary?.active_sources || 0), 10);
      const unknownReqs = parseInt(s.unknown_requests != null ? s.unknown_requests : (d.sourceSummary?.unknown_requests || 0), 10);
      const rateEl = document.getElementById('statsIdentifiedRate');
      const activeEl = document.getElementById('statsActiveSources');
      if (rateEl) rateEl.textContent = (identifiedRate * 100).toFixed(1) + '%';
      if (activeEl) {
        activeEl.textContent = `${t('活跃')}${activeSources}${t('种 · 未知')}${unknownReqs.toLocaleString()}${t('次')}`;
      }

      // 缓存命中率进度条
      const cacheSection = document.getElementById('cacheHitSection');
      if (totalCached > 0 || totalPrompt > 0) {
        const cacheHitRate = totalPrompt > 0 ? (totalCached / totalPrompt * 100) : 0;
        const savedTokens = totalCached; // 缓存命中的 token 本应按原价计费，命中后节省了 90%
        document.getElementById('cacheHitPercent').textContent = cacheHitRate.toFixed(1) + '%';
        document.getElementById('cacheHitBar').style.width = Math.min(cacheHitRate, 100) + '%';
        document.getElementById('cacheHitTokens').textContent = this._formatBigNumber(totalCached);
        document.getElementById('cacheTotalPrompt').textContent = this._formatBigNumber(totalPrompt);
        document.getElementById('cacheSavedTokens').textContent = this._formatBigNumber(savedTokens);
        cacheSection.style.display = 'block';
      } else {
        cacheSection.style.display = 'none';
      }

      // 与后端一致：按 Asia/Shanghai 日历日匹配「今日/昨日」
      const shParts = (date) => {
        const fmt = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
        });
        return fmt.format(date); // YYYY-MM-DD
      };
      const today = shParts(new Date());
      const yesterday = shParts(new Date(Date.now() - 86400000));
      const todayData = daily.find(r => r.date === today);
      const yesterdayData = daily.find(r => r.date === yesterday);

      document.getElementById('todayRequests').textContent = todayData ? parseInt(todayData.requests).toLocaleString() : '0';
      document.getElementById('todayTokens').textContent = todayData ? this._formatBigNumber(parseInt(todayData.tokens)) : '0';
      document.getElementById('todayCost').textContent = todayData ? parseFloat(todayData.cost).toFixed(4) + t(' 积分') : t('0 积分');
      document.getElementById('yesterdayRequests').textContent = yesterdayData ? parseInt(yesterdayData.requests).toLocaleString() : '0';
      document.getElementById('yesterdayTokens').textContent = yesterdayData ? this._formatBigNumber(parseInt(yesterdayData.tokens)) : '0';
      document.getElementById('yesterdayCost').textContent = yesterdayData ? parseFloat(yesterdayData.cost).toFixed(4) + t(' 积分') : t('0 积分');

      // 计算趋势
      this._renderTrend('todayRequestsTrend', todayData ? parseInt(todayData.requests) : 0, yesterdayData ? parseInt(yesterdayData.requests) : 0);
      this._renderTrend('todayTokensTrend', todayData ? parseInt(todayData.tokens) : 0, yesterdayData ? parseInt(yesterdayData.tokens) : 0);
      this._renderTrend('todayCostTrend', todayData ? parseFloat(todayData.cost) : 0, yesterdayData ? parseFloat(yesterdayData.cost) : 0);
    },

    _renderTrend(elementId, current, previous) {
      const element = document.getElementById(elementId);
      if (!element) return;

      if (previous === 0) {
        setHTML(element, current > 0 ? '<span class="trend-up">' + t('新增') + '</span>' : '');
        return;
      }

      const change = ((current - previous) / previous * 100).toFixed(1);
      const isUp = current > previous;
      const isNeutral = current === previous;

      if (isNeutral) {
        setHTML(element, '<span class="trend-neutral">' + t('持平') + '</span>');
      } else {
        const arrow = isUp ? '↑' : '↓';
        const colorClass = isUp ? 'trend-up' : 'trend-down';
        setHTML(element, `<span class="${colorClass}">${arrow} ${Math.abs(change)}%</span>`);
      }
    },

    _renderOverviewInsights() {
      const d = this._statsData;
      if (!d) return;
      const daily = Array.isArray(d.daily) ? d.daily : [];

      // 最常用模型 Top 3
      const topModelsContainer = document.getElementById('topModelsList');
      if (topModelsContainer && d.byModel && d.byModel.length > 0) {
        const top3 = d.byModel.slice(0, 3);
        setHTML(topModelsContainer, top3.map((m, i) => {
          const modelName = m.model_name || t('(已删除)');
          const requests = parseInt(m.requests || 0);
          const cost = parseFloat(m.cost || 0);
          const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : '🥉';
          return `<div class="stats-insight-item">
            <span class="stats-insight-rank">${medal}</span>
            <span class="stats-insight-name">${modelName}</span>
            <span class="stats-insight-value">${requests.toLocaleString()} 次</span>
          </div>`;
        }).join(''));
      }

      // 高峰时段
      const peakHoursContainer = document.getElementById('peakHoursList');
      if (peakHoursContainer && d.hourly && d.hourly.length > 0) {
        const sortedHours = [...d.hourly].sort((a, b) => parseInt(b.requests || 0) - parseInt(a.requests || 0));
        const top3Hours = sortedHours.slice(0, 3);
        setHTML(peakHoursContainer, top3Hours.map((h, i) => {
          const hour = parseInt(h.hour);
          const requests = parseInt(h.requests || 0);
          const timeRange = `${hour}:00 - ${hour + 1}:00`;
          return `<div class="stats-insight-item">
            <span class="stats-insight-rank">${i === 0 ? '🔥' : i === 1 ? '⚡' : '📊'}</span>
            <span class="stats-insight-name">${timeRange}</span>
            <span class="stats-insight-value">${requests.toLocaleString()} 次</span>
          </div>`;
        }).join(''));
      }

      // 客户端来源（有数据的全部列出 + 占比条）
      const topClientsContainer = document.getElementById('topClientsList');
      if (topClientsContainer) {
        const rows = (d.bySource || []).filter((s) => parseInt(s.requests || 0, 10) > 0);
        if (rows.length > 0) {
          const maxReq = Math.max(...rows.map((s) => parseInt(s.requests || 0, 10)), 1);
          setHTML(topClientsContainer, rows.map((s) => {
            const meta = this._usageRequestSourceMeta(s.request_source);
            const requests = parseInt(s.requests || 0, 10);
            const share = s.share_requests != null ? s.share_requests : (requests / maxReq);
            const pct = ((s.share_requests != null ? s.share_requests : requests / Math.max(parseInt(d.summary?.total_requests || 0, 10), 1)) * 100).toFixed(1);
            const barW = Math.max(4, Math.round((requests / maxReq) * 100));
            const sid = escapeHtml(String(s.request_source || 'unknown'));
            return `<div class="stats-insight-item" style="flex-direction:column;align-items:stretch;gap:4px;cursor:pointer;" onclick="app.filterStatsBySource('${sid}')" title="${t('点击筛选此客户端')}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <span class="stats-insight-name">${this._usageRequestSourceBadge(s.request_source)}</span>
                <span class="stats-insight-value">${requests.toLocaleString()} · ${pct}%</span>
              </div>
              <div style="height:4px;background:var(--muted);border-radius:2px;overflow:hidden;">
                <div style="height:100%;width:${barW}%;background:${meta.color};border-radius:2px;"></div>
              </div>
            </div>`;
          }).join(''));
        } else {
          setHTML(topClientsContainer, '<div class="stats-insight-empty">' + t('暂无数据') + '</div>');
        }
      }

      // 插件维度（stats:record 写入的 plugin_meta 维度键）
      const topPluginsContainer = document.getElementById('topPluginsList');
      if (topPluginsContainer) {
        const rows = (d.byPlugin || []).filter((s) => parseInt(s.requests || 0, 10) > 0).slice(0, 5);
        if (rows.length > 0) {
          const maxReq = Math.max(...rows.map((s) => parseInt(s.requests || 0, 10)), 1);
          setHTML(topPluginsContainer, rows.map((s) => {
            const requests = parseInt(s.requests || 0, 10);
            const barW = Math.max(4, Math.round((requests / maxReq) * 100));
            const dim = escapeHtml(String(s.plugin_dim || 'plugin'));
            return `<div class="stats-insight-item" style="flex-direction:column;align-items:stretch;gap:4px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <span class="stats-insight-name">🧩 ${dim}</span>
                <span class="stats-insight-value">${requests.toLocaleString()}</span>
              </div>
              <div style="height:4px;background:var(--muted);border-radius:2px;overflow:hidden;">
                <div style="height:100%;width:${barW}%;background:var(--cyan);border-radius:2px;"></div>
              </div>
            </div>`;
          }).join(''));
        } else {
          setHTML(topPluginsContainer, '<div class="stats-insight-empty">' + t('暂无数据') + '</div>');
        }
      }

      // 费用趋势（最近 7 天 vs 前 7 天）
      const costTrendContainer = document.getElementById('costTrendList');
      if (costTrendContainer && daily.length >= 14) {
        const recent7 = daily.slice(-7);
        const prev7 = daily.slice(-14, -7);
        const recent7Cost = recent7.reduce((sum, r) => sum + parseFloat(r.cost || 0), 0);
        const prev7Cost = prev7.reduce((sum, r) => sum + parseFloat(r.cost || 0), 0);
        const change = prev7Cost > 0 ? ((recent7Cost - prev7Cost) / prev7Cost * 100).toFixed(1) : 0;
        const isUp = recent7Cost > prev7Cost;

        setHTML(costTrendContainer, `
          <div class="stats-insight-item">
            <span class="stats-insight-rank">💰</span>
            <span class="stats-insight-name">最近 7 天</span>
            <span class="stats-insight-value">${recent7Cost.toFixed(4)} 积分</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">📅</span>
            <span class="stats-insight-name">前 7 天</span>
            <span class="stats-insight-value">${prev7Cost.toFixed(4)} 积分</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">${isUp ? '📈' : '📉'}</span>
            <span class="stats-insight-name">环比变化</span>
            <span class="stats-insight-value ${isUp ? 'trend-up-text' : 'trend-down-text'}">${isUp ? '+' : ''}${change}%</span>
          </div>`);
      }

      // 关键指标
      const keyMetricsContainer = document.getElementById('keyMetricsList');
      if (keyMetricsContainer) {
        const s = d.summary || {};
        const totalReqs = parseInt(s.total_requests || 0);
        const totalTokens = parseInt(s.total_tokens || 0);
        const totalCost = parseFloat(s.total_cost || 0);
        const avgLatency = parseFloat(s.avg_latency || 0);
        const daily = Array.isArray(d.daily) ? d.daily : [];
        const days = daily.length || 1;

        setHTML(keyMetricsContainer, `
          <div class="stats-insight-item">
            <span class="stats-insight-rank">📊</span>
            <span class="stats-insight-name">日均请求</span>
            <span class="stats-insight-value">${Math.round(totalReqs / days).toLocaleString()}</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">🎯</span>
            <span class="stats-insight-name">平均 Token/请求</span>
            <span class="stats-insight-value">${totalReqs > 0 ? this._formatBigNumber(Math.round(totalTokens / totalReqs)) : 0}</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">💵</span>
            <span class="stats-insight-name">日均积分</span>
            <span class="stats-insight-value">${(totalCost / days).toFixed(4)} 积分</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">⏱️</span>
            <span class="stats-insight-name">平均延迟</span>
            <span class="stats-insight-value">${Math.round(avgLatency)}ms</span>
          </div>`);
      }
    },

    _getChartColors() {
      const style = getComputedStyle(document.documentElement);
      return {
        text: style.getPropertyValue('--muted-foreground').trim() || readCssVar('--text-muted-soft', '#94a3b8'),
        border: style.getPropertyValue('--border').trim() || 'rgba(148,163,184,0.1)'
      };
    },

    _destroyChart(name) {
      if (this[name]) { this[name].destroy(); this[name] = null; }
    },

    _upsertChart(storeKey, canvasEl, type, data, options) {
      if (!canvasEl || typeof Chart === 'undefined') return null;
      // canvas 不认识 var(--x)，先按图表所在页面解析颜色；Liquid Glass 页再套玻璃图表外观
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
          while (existing.data.datasets.length < nextDatasets.length) {
            existing.data.datasets.push({ data: [] });
          }
          if (existing.data.datasets.length > nextDatasets.length) {
            existing.data.datasets.length = nextDatasets.length;
          }
          nextDatasets.forEach((ds, i) => {
            const cur = existing.data.datasets[i];
            Object.keys(ds).forEach(k => {
              cur[k] = ds[k];
            });
          });
          existing.update('none');
          return existing;
        } catch (e) {
          console.warn(t('[Chart] update 失败，回退重建:'), e);
          try { existing.destroy(); } catch (_) {}
          this[storeKey] = null;
        }
      }
      this[storeKey] = new Chart(canvasEl, { type, data, options });
      return this[storeKey];
    },

    _resolveChartColor(value, style, glass = false) {
      if (Array.isArray(value)) return value.map(v => this._resolveChartColor(v, style, glass));
      if (typeof value !== 'string' || !value.includes('var(')) return value;
      return value.replace(/var\(\s*(--[\w-]+)\s*(?:,([^()]*))?\)/g, (_, name, fallback) => {
        const alias = glass ? this._glassChartTokens[name] : '';
        return (alias && style.getPropertyValue(alias).trim()) || style.getPropertyValue(name).trim() || (fallback || '').trim() || '#8e8e93';
      });
    },

    _resolveChartDataset(ds, style) {
      const out = {};
      ['borderColor', 'backgroundColor', 'pointBackgroundColor', 'pointBorderColor', 'hoverBackgroundColor', 'hoverBorderColor'].forEach((key) => {
        if (ds[key] != null) out[key] = this._resolveChartColor(ds[key], style);
      });
      return out;
    },

    _chartColorWithAlpha(color, alpha) {
      if (typeof color !== 'string') return color;
      const c = color.trim();
      const hex = c.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
      if (hex) {
        const full = hex[1].length <= 4 ? hex[1].replace(/./g, ch => ch + ch) : hex[1];
        const [r, g, b] = [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16));
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
      const rgb = c.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
      return rgb ? `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})` : c;
    },

    _chartAlphaOf(color) {
      if (typeof color !== 'string') return null;
      const c = color.trim();
      const hex = c.match(/^#[0-9a-f]{6}([0-9a-f]{2})$/i);
      if (hex) return Math.round(parseInt(hex[1], 16) / 2.55) / 100;
      const rgba = c.match(/^rgba?\(.*[,/]\s*([\d.]+)(%?)\s*\)$/i);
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
          // 堆叠面积：只填到下一层，各层不互相叠色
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
        const tint = c => this._chartColorWithAlpha(c, alpha);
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
      this._glassChartThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-blora-color-scheme'] });
    },

    _restyleGlassCharts() {
      if (typeof Chart === 'undefined') return;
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
          <td style="padding:8px;border-bottom:1px solid var(--border);font-size:12px;">${m.model_name || t('(已删除)')}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${parseInt(m.requests).toLocaleString()}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);" title="${promptTokens.toLocaleString()}">${this._formatBigNumber(promptTokens)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);" title="${parseInt(m.completion_tokens || 0).toLocaleString()}">${this._formatBigNumber(parseInt(m.completion_tokens || 0))}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);"><span style="color:${cacheColor};" title="${cachedTokens.toLocaleString()}">${this._formatBigNumber(cachedTokens)}</span> <span style="font-size:11px;color:var(--muted-foreground);">(${cacheRate}%)</span></td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">¥${parseFloat(m.cost).toFixed(4)}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);">${Math.round(parseFloat(m.avg_latency || 0))}ms</td>
        </tr>`;
      }).join(''));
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
        const sourceIds = [...new Set(series.map((r) => r.request_source || 'unknown'))];
        if (dates.length === 0 || sourceIds.length === 0) {
          this._destroyChart('_userSourceDailyChart');
        } else {
          const datasets = sourceIds.map((sid) => {
            const meta = this._usageRequestSourceMeta(sid);
            const byDate = {};
            series.filter((r) => (r.request_source || 'unknown') === sid).forEach((r) => {
              byDate[r.date] = parseInt(r.requests || 0, 10);
            });
            return {
              label: meta.label,
              data: dates.map((dt) => byDate[dt] || 0),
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
            <button type="button" class="blora-button" style="font-size:11px;padding:2px 8px;" onclick="app.filterStatsBySource('${escapeHtml(sid)}')" data-variant="secondary" data-size="sm">筛选</button>
            <button type="button" class="blora-button" style="font-size:11px;padding:2px 8px;margin-left:4px;" onclick="app.jumpToUsageLogsBySource('${escapeHtml(sid)}')" data-variant="secondary" data-size="sm">记录</button>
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
      setHTML(tbody, rows.map((r) => {
        const modelLabel = r.model_name || r.model_id || t('(未知)');
        return `<tr>
          <td style="padding:8px;border-bottom:1px solid var(--border);">${this._usageRequestSourceBadge(r.request_source)}</td>
          <td style="padding:8px;border-bottom:1px solid var(--border);">${escapeHtml(String(modelLabel))}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;">${parseInt(r.requests || 0, 10).toLocaleString()}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;" title="${parseInt(r.tokens || 0, 10).toLocaleString()}">${this._formatBigNumber(parseInt(r.tokens || 0, 10))}</td>
          <td style="text-align:right;padding:8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums;">${parseFloat(r.cost || 0).toFixed(4)}</td>
        </tr>`;
      }).join(''));
    },

    _initTableSort() {
      document.querySelectorAll('.stats-table .sortable').forEach(th => {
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

      if (tab === 'multi' || tab === 'overview') window.CrewRouterQuotaStats?.refresh('user');
      if (tab === 'multi') {
        window.CrewRouterMultiDimension?.load('user');
      }
      if (tab === 'messages') {
        this.loadMessageStats();
      }
      if (tab === 'latency') {
        this.loadLatencyStats();
      }
      if (tab === 'logs') {
        this.loadUsageLogs(this.usageLogPage || 1);
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
