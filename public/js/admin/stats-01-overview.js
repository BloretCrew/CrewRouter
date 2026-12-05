// public/js/admin/stats-01-overview.js — extracted statistics methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    renderStatsOverview() {
      if (!this.stats || !this.stats.daily) return;

      const daily = [...this.stats.daily].reverse();
      const totalRequests = daily.reduce((sum, d) => sum + parseInt(d.requests || 0, 10), 0);
      const totalTokens = daily.reduce((sum, d) => sum + parseInt(d.tokens || 0, 10), 0);
      const totalCost = daily.reduce((sum, d) => sum + parseFloat(d.cost || 0), 0);
      const dayCount = daily.length || 1;
      const activeModels = this.stats.byModel ? this.stats.byModel.length : 0;
      const activeProviders = this.stats.byProvider ? this.stats.byProvider.length : 0;

      document.getElementById('statsTotalRequests').textContent = totalRequests.toLocaleString();
      document.getElementById('statsTotalTokens').textContent = this._formatBigNumber(totalTokens);
      document.getElementById('statsTotalCost').textContent = totalCost.toFixed(2) + t(' 积分');
      document.getElementById('statsAvgDailyRequests').textContent = t('日均 ') + Math.round(totalRequests / dayCount).toLocaleString();
      document.getElementById('statsAvgDailyTokens').textContent = t('日均 ') + this._formatBigNumber(Math.round(totalTokens / dayCount));
      document.getElementById('statsAvgDailyCost').textContent = t('日均 ¥') + (totalCost / dayCount).toFixed(2);
      document.getElementById('statsActiveModels').textContent = activeModels;
      document.getElementById('statsTotalProviders').textContent = t('供应商 ') + activeProviders;

      const ss = this.stats.sourceSummary || {};
      const rateEl = document.getElementById('statsIdentifiedRate');
      const srcEl = document.getElementById('statsActiveSources');
      if (rateEl) rateEl.textContent = ((ss.identified_rate || 0) * 100).toFixed(1) + '%';
      if (srcEl) {
        srcEl.textContent = `${t('活跃')}${ss.active_sources || 0}${t('种 · 未知')}${(ss.unknown_requests || 0).toLocaleString()}${t('次')}`;
      }
      const sumCards = document.getElementById('adminSourceSummaryCards');
      if (sumCards) {
        setHTML(sumCards, `
          <div class="stats-overview-card" style="background:linear-gradient(135deg,var(--chart-1),var(--chart-1));">
            <div class="stats-overview-content">
              <span class="stats-overview-label">识别率</span>
              <span class="stats-overview-value">${((ss.identified_rate || 0) * 100).toFixed(1)}%</span>
              <span class="stats-overview-sub">已知 ${(ss.known_requests || 0).toLocaleString()} / 共 ${(ss.total_requests || 0).toLocaleString()}</span>
            </div>
          </div>
          <div class="stats-overview-card" style="background:linear-gradient(135deg,var(--chart-2),var(--chart-2));">
            <div class="stats-overview-content">
              <span class="stats-overview-label">活跃客户端</span>
              <span class="stats-overview-value">${ss.active_sources || 0}</span>
              <span class="stats-overview-sub">不含未知/其他</span>
            </div>
          </div>
          <div class="stats-overview-card" style="background:linear-gradient(135deg,var(--status-neutral),var(--text-muted-soft));">
            <div class="stats-overview-content">
              <span class="stats-overview-label">未知请求</span>
              <span class="stats-overview-value">${(ss.unknown_requests || 0).toLocaleString()}</span>
              <span class="stats-overview-sub">历史或未识别</span>
            </div>
          </div>
        `);
      }

      const now = new Date();
      // 与后端一致：按 Asia/Shanghai 日历日匹配「今日/昨日」
      const shDay = (date) => new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(date);
      const today = shDay(now);
      const yesterday = shDay(new Date(now.getTime() - 86400000));
      const todayData = daily.find(d => d.date === today);
      const yesterdayData = daily.find(d => d.date === yesterday);

      const todayReqs = todayData ? parseInt(todayData.requests || 0, 10) : 0;
      const todayToks = todayData ? parseInt(todayData.tokens || 0, 10) : 0;
      const todayCst = todayData ? parseFloat(todayData.cost || 0) : 0;
      const yestReqs = yesterdayData ? parseInt(yesterdayData.requests || 0, 10) : 0;
      const yestToks = yesterdayData ? parseInt(yesterdayData.tokens || 0, 10) : 0;
      const yestCst = yesterdayData ? parseFloat(yesterdayData.cost || 0) : 0;

      document.getElementById('todayRequests').textContent = todayReqs.toLocaleString();
      document.getElementById('todayTokens').textContent = this._formatBigNumber(todayToks);
      document.getElementById('todayCost').textContent = todayCst.toFixed(2) + t(' 积分');
      document.getElementById('yesterdayRequests').textContent = yestReqs.toLocaleString();
      document.getElementById('yesterdayTokens').textContent = this._formatBigNumber(yestToks);
      document.getElementById('yesterdayCost').textContent = yestCst.toFixed(2) + t(' 积分');

      // 计算趋势
      this._renderAdminTrend('todayRequestsTrend', todayReqs, yestReqs);
      this._renderAdminTrend('todayTokensTrend', todayToks, yestToks);
      this._renderAdminTrend('todayCostTrend', todayCst, yestCst);
    },

    _renderAdminTrend(elementId, current, previous) {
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
        const arrow = isUp ? '<span data-fluent-icon="arrow-up-16-regular" data-fluent-size="16" aria-hidden="true"></span>' : '<span data-fluent-icon="arrow-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>';
        const colorClass = isUp ? 'trend-up' : 'trend-down';
        setHTML(element, `<span class="${colorClass}">${arrow} ${Math.abs(change)}%</span>`);
      }
    },

    switchStatsTab(tab) {
      document.querySelectorAll('.stats-tab-bar button, .stats-tab').forEach(btn => {
        btn.classList.remove('active');
      });
      document.querySelectorAll('.stats-tab-content').forEach(content => {
        content.style.display = 'none';
      });

      const activeBtn = document.querySelector(`.stats-tab-bar button[onclick*="${tab}"], .stats-tab[onclick*="${tab}"]`);
      if (activeBtn) {
        activeBtn.classList.add('active');
      }

      const tabContent = document.getElementById('statsTab' + tab.charAt(0).toUpperCase() + tab.slice(1));
      if (tabContent) {
        tabContent.style.display = 'block';
      }

      if (tab === 'multi') {
        this.loadMultiStats();
        window.CrewRouterMultiDimension?.load('admin');
      }
      if (tab === 'messages') {
        this.loadMessageStats();
      }
      if (tab === 'latency') {
        this.loadLatencyStats();
      }
      if (tab === 'logs' && !this._usageLogsLoaded) {
        this.loadUsageLogs(1);
        this._usageLogsLoaded = true;
      }

      // 切换到供应商或组织分析 tab 时重新渲染图表（Chart.js 需要 canvas 可见才能正确计算尺寸）
      if (tab === 'members' && this.stats) {
        setTimeout(() => {
          this.renderMemberStatsCharts();
          this.renderMemberStatsTables();
        }, 50);
      }

      // 切换到供应商分析 tab 时重新渲染图表（Chart.js 需要 canvas 可见才能正确计算尺寸）
      if (tab === 'providers' && this.stats) {
        setTimeout(() => {
          this.renderProviderCharts();
          this.renderProviderStatsTable();
        }, 50);
      }
    },

    async loadMessageStats() {
      const seq = this._messageStatsLoadSeq = (this._messageStatsLoadSeq || 0) + 1;
      const summaryEl = document.getElementById('messageStatsSummary');
      const sourceEl = document.getElementById('messageStatsSourceTable');
      const blockEl = document.getElementById('messageStatsBlockTable');
      const workspaceEl = document.getElementById('messageStatsWorkspaceTable');
      const loading = pageLoadingHtml(t('正在读取项目活动...'), { compact: true });
      [summaryEl, sourceEl, blockEl, workspaceEl].forEach((el) => { if (el) setHTML(el, loading); });
      const days = document.getElementById('adminStatsDays')?.value || '30';
      const source = document.getElementById('messageStatsSourceFilter')?.value || '';
      const workspace = document.getElementById('messageStatsWorkspaceFilter')?.value || '';
      const block = document.getElementById('messageStatsBlockFilter')?.value || '';
      const params = new URLSearchParams({ days });
      if (source) params.set('request_source', source);
      if (workspace) params.set('workspace_path', workspace);
      if (block) params.set('block', block);
      try {
        const res = await fetch(`/api/admin/message-stats?${params}`);
        if (!res.ok) throw new Error(t('消息统计加载失败'));
        const data = await res.json();
        if (seq !== this._messageStatsLoadSeq) return;
        const s = data.summary || {};
        if (!data || data.error) throw new Error(data.error || t('消息统计返回数据为空'));
        if (!(data.by_workspace || []).length && !(data.daily || []).length) {
          const empty = '<div class="empty-state" style="padding:28px;text-align:center;color:var(--muted-foreground);">' + t('所选时间范围内暂无可分析的项目消息记录') + '</div>';
          [summaryEl, sourceEl, blockEl, workspaceEl].forEach((el) => { if (el) setHTML(el, empty); });
          return;
        }
        const card = (label, value) => `<div class="stats-overview-card" style="background:var(--muted);color:var(--foreground);"><div class="stats-overview-content"><span class="stats-overview-label">${label}</span><span class="stats-overview-value">${value}</span></div></div>`;
        const analysisStatus = s.analysis_status || {};
        const pendingLabel = analysisStatus.pending_requests ? card(t('后台待分析'), analysisStatus.pending_requests.toLocaleString()) : '';
        setHTML(document.getElementById('messageStatsSummary'), [card(t('活跃请求'), s.analyzed_requests || 0), card(t('活跃项目'), (data.by_workspace || []).length), card(t('活跃天数'), s.active_days || 0), card(t('日均请求'), Number(s.avg_daily_requests || 0).toFixed(1)), card(t('总 Token'), this._formatBigNumber(Number(s.total_tokens || 0))), card(t('Git 状态率'), `${((s.git_rate || 0) * 100).toFixed(1)}%`), pendingLabel].join(''));
        const table = (headers, rows) => `<div style="overflow-x:auto;overflow-y:hidden;"><table class="stats-table"><thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows || '<tr><td colspan="5" style="text-align:center;padding:18px;color:var(--muted-foreground);">' + t('暂无数据') + '</td></tr>'}</tbody></table></div>`;
        setHTML(document.getElementById('messageStatsSourceTable'), table(['Harness', t('请求数'), t('平均消息'), t('平均字符'), 'Token', t('Git率')], (data.by_source || []).map(r => { const n = Number(r.tokens || 0); return `<tr><td>${escapeHtml(r.request_source)}</td><td>${r.requests}</td><td>${(r.messages / Math.max(r.requests, 1)).toFixed(1)}</td><td>${Math.round(r.characters / Math.max(r.requests, 1)).toLocaleString()}</td><td title="${n.toLocaleString()}">${this._formatBigNumber(n)}</td><td>${(r.git_requests / Math.max(r.requests, 1) * 100).toFixed(1)}%</td></tr>`; }).join('')));
        setHTML(document.getElementById('messageStatsBlockTable'), table([t('区块'), t('请求数'), t('出现次数')], (data.by_block || []).map(r => `<tr><td><code>${escapeHtml(r.block)}</code></td><td>${r.requests}</td><td>${r.occurrences}</td></tr>`).join('')));
        setHTML(document.getElementById('messageStatsWorkspaceTable'), table([t('项目/工作区'), t('请求数'), 'Token', t('积分'), t('来源')], (data.by_workspace || []).map(r => { const n = Number(r.tokens || 0); return `<tr><td><code>${escapeHtml(r.workspace_path)}</code></td><td>${r.requests}</td><td title="${n.toLocaleString()}">${this._formatBigNumber(n)}</td><td>${Number(r.cost || 0).toFixed(4)}</td><td>${escapeHtml(Object.entries(r.sources || {}).map(([k, v]) => `${k}: ${v}`).join(', '))}</td></tr>`; }).join('')));
        if (typeof Chart !== 'undefined') {
          this._upsertChart('_messageStatsDailyChart', document.getElementById('messageStatsDailyChart'), 'line', { labels: (data.daily || []).map(r => r.date), datasets: [{ label: t('请求数'), data: (data.daily || []).map(r => r.requests), borderColor: 'var(--info)', backgroundColor: 'rgba(59,130,246,.15)', fill: true, tension: .25 }, { label: 'Token', data: (data.daily || []).map(r => r.tokens), borderColor: 'var(--purple)', backgroundColor: 'rgba(139,92,246,.08)', fill: false, tension: .25 }] }, { responsive: true, maintainAspectRatio: false });
        }
      } catch (error) {
        if (seq !== this._messageStatsLoadSeq) return;
        console.error(error);
        const message = `<p style="color:var(--destructive);">${escapeHtml(error.message || t('消息统计加载失败'))}</p>`;
        [summaryEl, sourceEl, blockEl, workspaceEl].forEach(el => { if (el) setHTML(el, message); });
      }
    },

    _latencyMs(value) {
      if (value == null || !Number.isFinite(Number(value))) return '-';
      return `${Math.round(Number(value)).toLocaleString('zh-CN')}ms`;
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
