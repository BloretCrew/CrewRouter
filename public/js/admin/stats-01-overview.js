// public/js/admin/stats-01-overview.js — extracted statistics methods.
(function (parts) {
  'use strict';
  let adminShDayFmt = null;
  Object.assign(parts, {
    renderStatsOverview(options = {}) {
      if (!this.stats) return;

      const daily = Array.isArray(this.stats.daily) ? [...this.stats.daily].reverse() : [];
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
              <span class="stats-overview-label">${t('识别率')}</span>
              <span class="stats-overview-value">${((ss.identified_rate || 0) * 100).toFixed(1)}%</span>
              <span class="stats-overview-sub">${t('已知')} ${(ss.known_requests || 0).toLocaleString()} ${t('/ 共')} ${(ss.total_requests || 0).toLocaleString()}</span>
            </div>
          </div>
          <div class="stats-overview-card" style="background:linear-gradient(135deg,var(--chart-2),var(--chart-2));">
            <div class="stats-overview-content">
              <span class="stats-overview-label">${t('活跃客户端')}</span>
              <span class="stats-overview-value">${ss.active_sources || 0}</span>
              <span class="stats-overview-sub">${t('不含未知/其他')}</span>
            </div>
          </div>
          <div class="stats-overview-card" style="background:linear-gradient(135deg,var(--status-neutral),var(--text-muted-soft));">
            <div class="stats-overview-content">
              <span class="stats-overview-label">${t('未知请求')}</span>
              <span class="stats-overview-value">${(ss.unknown_requests || 0).toLocaleString()}</span>
              <span class="stats-overview-sub">${t('历史或未识别')}</span>
            </div>
          </div>
        `);
      }

      const now = new Date();
      // 与后端一致：按 Asia/Shanghai 日历日匹配「今日/昨日」
      adminShDayFmt ||= new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
      });
      const shDay = (date) => adminShDayFmt.format(date);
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

      this._mHealthData = {
        daily,
        days: dayCount,
        totalReqs: totalRequests,
        totalTokens,
        totalCost,
        activeModels,
        activeProviders,
        identifiedRate: Number(ss.identified_rate || 0),
        activeSources: parseInt(ss.active_sources || 0, 10),
        unknownReqs: parseInt(ss.unknown_requests || 0, 10),
        todayReqs,
        yesterdayReqs: yestReqs,
        todayToks,
        yesterdayToks: yestToks,
        todayCost: todayCst,
        yesterdayCost: yestCst
      };
      if (this._isMobileStatsViewport?.() ?? window.innerWidth <= 640) {
        this._renderMobileHealthStats(this._mHealthData);
      } else {
        window.CrewRouterStatsBento?.renderAdmin(this.stats, this, { animate: options.animate !== false });
      }
      if (this._mHealthMetric && this._mHealthMetric !== 'all') {
        this._renderMobileHealthDetail(this._mHealthMetric);
      }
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

    _syncAdminStatsViewport() {
      if (this.currentPage !== 'adminStats' || !this.stats) return;
      const mobile = this._isMobileStatsViewport?.() ?? window.innerWidth <= 640;
      if (mobile) {
        if (this._mHealthData) this._renderMobileHealthStats(this._mHealthData);
        if (this._mHealthMetric && this._mHealthMetric !== 'all') {
          this._renderMobileHealthDetail(this._mHealthMetric);
        }
      }
    },

    _adminStatsTabRenderers: {
      overview: ['renderCharts'],
      daily: ['renderDailyBarCharts', 'renderAdminDailyTable'],
      models: ['renderModelCharts', 'renderModelStatsTable'],
      providers: ['renderProviderCharts', 'renderProviderStatsTable'],
      clients: ['renderSourceCharts', 'renderSourceStatsTable', 'renderSourceModelStatsTable'],
      members: ['renderMemberStatsCharts', 'renderMemberStatsTables']
    },

    _visibleAdminStatsTab() {
      const tabs = ['overview', 'latency', 'traffic', 'multi', 'daily', 'models', 'providers', 'clients', 'members', 'messages', 'billing', 'database', 'logs'];
      for (const tab of tabs) {
        const el = document.getElementById('statsTab' + tab.charAt(0).toUpperCase() + tab.slice(1));
        if (el && el.style.display !== 'none') return tab;
      }
      return 'overview';
    },

    _ensureAdminStatsChart() {
      if (typeof Chart !== 'undefined') return Promise.resolve(Chart);
      if (!this._adminStatsChartPromise) {
        const promise = window.CrewRouterConsoleBoot?.loadChart?.();
        this._adminStatsChartPromise = promise && typeof promise.then === 'function' ? promise : null;
      }
      return this._adminStatsChartPromise || Promise.resolve();
    },

    _runWhenAdminStatsChartReady(fn) {
      if (typeof Chart !== 'undefined') { fn(); return; }
      const pending = this._ensureAdminStatsChart();
      if (pending && typeof pending.then === 'function') pending.then(() => { if (typeof Chart !== 'undefined') fn(); }, () => {});
      else fn();
    },

    _adminStatsTabNeedsChart(tab) {
      const renderers = this._adminStatsTabRenderers?.[tab];
      return Array.isArray(renderers) && renderers.some(name => /Charts$/.test(name));
    },

    _renderAdminStatsTabGroup(tab, data) {
      const renderers = this._adminStatsTabRenderers?.[tab];
      if (!Array.isArray(renderers)) return;
      const run = () => {
        if (this._adminStatsData !== data) return;
        for (const name of renderers) {
          if (typeof this[name] === 'function') this[name]();
        }
        this._adminStatsTabDirty?.delete(tab);
      };
      if (this._adminStatsTabNeedsChart(tab)) this._runWhenAdminStatsChartReady(run);
      else run();
    },

    _ensureAdminStatsTabRendered(tab) {
      if (!this._adminStatsTabDirty?.has(tab)) return false;
      const data = this._adminStatsData || this.stats;
      if (!data) return false;
      this._renderAdminStatsTabGroup(tab, data);
      return true;
    },

    renderAdminDailyTable() {
      if (!this.stats) return;
      const container = document.getElementById('detailedStats');
      if (!container) return;
      if (!this.stats.daily || this.stats.daily.length === 0) {
        if (this._statsDailyTableSig !== 'empty') {
          setHTML(container, '<p style="text-align: center; color: var(--muted-foreground); padding: 20px;">' + t('暂无使用数据') + '</p>');
          this._statsDailyTableSig = 'empty';
        }
        return;
      }
      // 表格内容未变时不重写 DOM，避免滚动位置跳动
      const tableSig = JSON.stringify(this.stats.daily.map(u => [
        u.date, u.requests, u.tokens, u.cached_tokens, u.cost
      ]));
      if (tableSig === this._statsDailyTableSig) return;
      this._statsDailyTableSig = tableSig;
      setHTML(container, `
        <div style="background:var(--muted);border-radius:12px;padding:20px;">
          <h3 style="margin:0 0 16px 0;font-size:14px;">${t('每日详细统计')}</h3>
          <div style="overflow-x:auto;overflow-y:hidden;">
            <table>
              <thead>
                <tr>
                  <th>${t('日期')}</th>
                  <th>${t('请求数')}</th>
                  <th>${t('Token使用量')}</th>
                  <th>${t('缓存命中')}</th>
                  <th>${t('积分')}</th>
                  <th>${t('平均Token/请求')}</th>
                </tr>
              </thead>
              <tbody>
                ${this.stats.daily.map(usage => {
                  const avgTokens = usage.requests > 0 ? Math.round(usage.tokens / usage.requests) : 0;
                  const cachedTokens = parseInt(usage.cached_tokens || 0);
                  const totalTokens = parseInt(usage.tokens || 0);
                  const cacheRate = totalTokens > 0 ? (cachedTokens / totalTokens * 100).toFixed(1) : '0.0';
                  const cacheDisplay = cachedTokens > 0
                    ? `<span style="color:var(--success);" title="${cachedTokens.toLocaleString()}">${this._formatBigNumber(cachedTokens)}</span> <span style="font-size:11px;color:var(--muted-foreground);">(${cacheRate}%)</span>`
                    : '<span style="color:var(--muted-foreground);">-</span>';
                  return `
                  <tr>
                    <td>${CRTime.formatDate(usage.date)}</td>
                    <td>${(usage.requests || 0).toLocaleString()}</td>
                    <td title="${Number(usage.tokens || 0).toLocaleString()}">${this._formatBigNumber(Number(usage.tokens || 0))}</td>
                    <td>${cacheDisplay}</td>
                    <td>¥${parseFloat(usage.cost || 0).toFixed(4)}</td>
                    <td title="${avgTokens.toLocaleString()}">${this._formatBigNumber(avgTokens)}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `);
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
      window.CrewRouterLiquid?.scan?.(tabContent || undefined);

      if (tab === 'multi') {
        this.loadMultiStats();
        window.CrewRouterMultiDimension?.load('admin');
      }
      if (tab === 'messages') {
        this.loadMessageStats();
      }
      if (tab === 'billing' && !this._automaticBillingDataLoaded) {
        this.loadAutomaticBillingData();
      }
      if (tab === 'database' && !this._databaseStatsLoaded) {
        this._databaseStatsLoaded = true;
        this.loadDatabaseStats();
      }
      if (tab === 'latency') {
        if (window.CrewFeatures) {
          CrewFeatures.mountForPage('statsTabLatency', 'admin', 'statsTabLatency', { scope: 'team', hostTag: 'admin' });
        } else {
          this.loadLatencyStats();
        }
      }
      if (tab === 'traffic') {
        window.CrewRouterTraffic?.load();
      }
      if (tab === 'logs') {
        if (window.CrewFeatures) {
          CrewFeatures.mountForPage('statsTabLogs', 'admin', 'statsTabLogs', { scope: 'team', hostTag: 'admin' });
          this._usageLogsLoaded = true;
        } else if (!this._usageLogsLoaded) {
          this.loadUsageLogs(1);
          this._usageLogsLoaded = true;
        }
      }

      // 数据 tab 懒渲染：首次切到该 tab 时再创建图表与表格（图表库按需加载）。
      if (this._adminStatsTabRenderers?.[tab] && this._adminStatsData) {
        this._runWhenAdminStatsChartReady(() => {
          if (this._visibleAdminStatsTab?.() === tab || document.getElementById('statsTab' + tab.charAt(0).toUpperCase() + tab.slice(1))?.style.display === 'block') {
            this._ensureAdminStatsTabRendered(tab);
          }
        });
      }
    },

    async openAdminStatsTab(tab = 'overview') {
      await this.navigateTo('adminStats');
      if (this.currentPage !== 'adminStats') return;
      this.closeMobileStatsDetail?.();
      this.switchStatsTab(tab);
      window.scrollTo({ top: 0 });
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

    _setStatsLoadingState(loading, options = {}) {
      const page = document.getElementById('adminStatsPage');
      if (page) page.classList.toggle('is-stats-loading', Boolean(loading));
      const overviewCards = document.querySelectorAll('#adminStatsPage #statsTabOverview .stats-overview-card');
      overviewCards.forEach(c => c.classList.toggle('is-stats-loading', Boolean(loading)));
      if (loading && !options.preserveContent && !(this._isMobileStatsViewport?.() ?? window.innerWidth <= 640)) {
        window.CrewRouterStatsBento?.showLoading?.('admin');
      }
      if (!loading || options.preserveContent) return;
      const spinnerCard = (text) => `<div class="m-health-loading-card"><span class="blora-spinner" data-size="sm" aria-hidden="true"></span><span>${escapeHtml(text)}</span></div>`;
      const healthHost = document.getElementById('mAdminStatsHealth');
      if (healthHost && !healthHost.querySelector('.m-health-card')) {
        setHTML(healthHost, `
          <div class="m-health-list">
            ${spinnerCard(t('正在加载置顶统计...'))}
            <div class="m-health-skeleton-card"><div class="blora-skeleton" data-variant="text" style="width:36%"></div><div class="blora-skeleton" data-variant="text" style="width:62%;height:26px"></div></div>
            <div class="m-health-skeleton-card"><div class="blora-skeleton" data-variant="text" style="width:42%"></div><div class="blora-skeleton" data-variant="text" style="width:55%;height:26px"></div></div>
          </div>
          <div class="m-health-section-head m-health-section-head--sub">
            <h3 class="m-health-section-title">${escapeHtml(t('提要'))}</h3>
          </div>
          <div class="m-health-list">${spinnerCard(t('正在加载对比提要...'))}</div>
        `);
      }
      const detailHost = document.getElementById('mAdminHealthDetailPage');
      if (detailHost && !detailHost.hidden && !detailHost.querySelector('.m-health-seg')) {
        setHTML(detailHost, `<div class="m-health-loading-card m-health-loading-card--tall"><span class="blora-spinner" data-size="md" aria-hidden="true"></span><span>${escapeHtml(t('正在更新数据...'))}</span></div>`);
      }
    },

    openMobileStatsDetail(metricKey, tabHint) {
      const page = document.getElementById('adminStatsPage');
      const detailHost = document.getElementById('mAdminHealthDetailPage');
      if (!page || !detailHost) return;
      this._mHealthMetric = metricKey || 'requests';
      const titleMap = {
        requests: t('总请求数'),
        tokens: t('总 Token 消耗'),
        cost: t('总积分消耗'),
        models: t('活跃模型与供应商'),
        source: t('客户端识别率'),
        all: t('所有统计与明细')
      };
      page.classList.add('m-health-sub');
      page.classList.toggle('m-health-sub--all', this._mHealthMetric === 'all');
      detailHost.hidden = this._mHealthMetric === 'all';
      document.body.dataset.mobileNavDepth = 'sub';
      document.body.dataset.mobileNavDir = 'push';
      const backBtn = document.getElementById('mobileBackBtn');
      const titleEl = document.getElementById('mobilePageTitle');
      if (backBtn) backBtn.hidden = false;
      if (titleEl) titleEl.textContent = titleMap[this._mHealthMetric] || t('统计详情');
      if (this._mHealthMetric === 'all') {
        if (tabHint && typeof this.switchStatsTab === 'function') this.switchStatsTab(tabHint);
      } else {
        this._renderMobileHealthDetail(this._mHealthMetric);
      }
      window.scrollTo({ top: 0 });
    },

    closeMobileStatsDetail() {
      const page = document.getElementById('adminStatsPage');
      const detailHost = document.getElementById('mAdminHealthDetailPage');
      this._mHealthMetric = null;
      if (page) page.classList.remove('m-health-sub', 'm-health-sub--all');
      if (detailHost) detailHost.hidden = true;
      document.body.dataset.mobileNavDepth = 'root';
      document.body.dataset.mobileNavDir = 'pop';
      const backBtn = document.getElementById('mobileBackBtn');
      const titleEl = document.getElementById('mobilePageTitle');
      if (backBtn) backBtn.hidden = true;
      if (titleEl) titleEl.textContent = t('统计信息');
      window.scrollTo({ top: 0 });
    },

    _setMobileStatsRange(daysValue) {
      const select = document.getElementById('adminStatsDays');
      if (!select) return;
      select.value = String(daysValue);
      this.loadStats();
    },

    _jumpMobileStatsTab(tabName) {
      this.openMobileStatsDetail('all', tabName);
    },

    _healthDetailChartSvg(points, color) {
      const list = Array.isArray(points) ? points : [];
      if (!list.length) {
        return `<div class="m-health-detail-empty">${escapeHtml(t('当前时间范围内暂无每日数据'))}</div>`;
      }
      const w = 320;
      const h = 170;
      const padL = 8;
      const padR = 38;
      const padT = 14;
      const padB = 24;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const maxVal = Math.max(...list.map(p => p.val), 1);
      const midVal = maxVal / 2;
      const fmtY = (v) => v >= 1000 ? this._formatBigNumber(Math.round(v)) : (Number.isInteger(v) ? String(v) : v.toFixed(1));
      const barStep = plotW / Math.max(list.length, 1);
      const barW = Math.max(3, Math.min(10, barStep * 0.55));
      const bars = list.map((p, idx) => {
        const bh = Math.max(4, Math.round((p.val / maxVal) * plotH));
        const x = (padL + idx * barStep + (barStep - barW) / 2).toFixed(1);
        const y = (padT + plotH - bh).toFixed(1);
        return `<rect x="${x}" y="${y}" width="${barW.toFixed(1)}" height="${bh}" rx="${(barW / 2).toFixed(1)}" fill="${color}" opacity="${idx === list.length - 1 ? '1' : '0.82'}"/>`;
      }).join('');
      const xLabelsIdx = [0, Math.floor((list.length - 1) / 2), list.length - 1].filter((v, i, a) => a.indexOf(v) === i && list[v]);
      const xLabels = xLabelsIdx.map(idx => {
        const x = (padL + idx * barStep + barStep / 2).toFixed(1);
        const label = String(list[idx].date || '').slice(5);
        return `<text x="${x}" y="${h - 5}" text-anchor="middle" class="m-health-axis-text">${escapeHtml(label)}</text>`;
      }).join('');
      return `
        <svg viewBox="0 0 ${w} ${h}" class="m-health-detail-svg" role="img" aria-label="${escapeHtml(t('趋势图'))}">
          <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" class="m-health-grid-line"/>
          <line x1="${padL}" y1="${padT + plotH / 2}" x2="${w - padR}" y2="${padT + plotH / 2}" class="m-health-grid-line"/>
          <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" class="m-health-grid-line"/>
          <text x="${w - padR + 6}" y="${padT + 4}" class="m-health-axis-text">${escapeHtml(fmtY(maxVal))}</text>
          <text x="${w - padR + 6}" y="${padT + plotH / 2 + 4}" class="m-health-axis-text">${escapeHtml(fmtY(midVal))}</text>
          <text x="${w - padR + 6}" y="${padT + plotH + 4}" class="m-health-axis-text">0</text>
          ${bars}
          ${xLabels}
        </svg>`;
    },

    _renderMobileHealthDetail(metricKey) {
      const host = document.getElementById('mAdminHealthDetailPage');
      const m = this._mHealthData;
      if (!host || (host.hidden && !this._isMobileStatsViewport?.())) return;
      if (!m) {
        setHTML(host, `<div class="m-health-loading-card m-health-loading-card--tall"><span class="blora-spinner" data-size="md" aria-hidden="true"></span><span>${escapeHtml(t('正在加载数据...'))}</span></div>`);
        return;
      }
      const daily = m.daily || [];
      const curRange = document.getElementById('adminStatsDays')?.value || '30';
      const ranges = [
        { val: '7', label: t('周') },
        { val: '30', label: t('月') },
        { val: '90', label: t('季') },
        { val: '180', label: t('半年') },
        { val: '365', label: t('年') }
      ];
      const dateSpan = daily.length >= 2
        ? `${String(daily[0].date || '').slice(5)} – ${String(daily[daily.length - 1].date || '').slice(5)}`
        : t('当前统计周期');

      const configs = {
        requests: {
          color: '#0a84ff',
          kicker: t('总计'),
          bigVal: m.totalReqs.toLocaleString(),
          unit: t('次'),
          points: daily.map(r => ({ date: r.date, val: parseInt(r.requests || 0, 10) })),
          latestLabel: t('今日请求'),
          latestVal: `${m.todayReqs.toLocaleString()} ${t('次')}`,
          avgVal: `${Math.round(m.totalReqs / m.days).toLocaleString()} ${t('次/日')}`,
          moreLabel: t('显示每日详细数据'),
          moreTab: 'daily',
          aboutTitle: t('关于全局请求数'),
          aboutBody: t('统计所选时间范围内全平台路由处理的 API 请求总次数，包含成功与已记录的响应。')
        },
        tokens: {
          color: '#32ade6',
          kicker: t('总消耗'),
          bigVal: this._formatBigNumber(m.totalTokens),
          unit: 'Token',
          points: daily.map(r => ({ date: r.date, val: parseInt(r.tokens || 0, 10) })),
          latestLabel: t('今日 Token'),
          latestVal: this._formatBigNumber(m.todayToks),
          avgVal: `${this._formatBigNumber(Math.round(m.totalTokens / m.days))} / ${t('日')}`,
          moreLabel: t('显示每日 Token 明细'),
          moreTab: 'daily',
          aboutTitle: t('关于全局 Token 消耗'),
          aboutBody: t('汇总所选周期内全平台所有成员、模型与供应商累计消耗的 Token 总量。')
        },
        cost: {
          color: '#ff9500',
          kicker: t('总积分'),
          bigVal: m.totalCost.toFixed(2),
          unit: t('积分'),
          points: daily.map(r => ({ date: r.date, val: parseFloat(r.cost || 0) })),
          latestLabel: t('今日积分'),
          latestVal: `${m.todayCost.toFixed(2)} ${t('积分')}`,
          avgVal: `¥${(m.totalCost / m.days).toFixed(2)} / ${t('日')}`,
          moreLabel: t('显示模型与供应商消耗'),
          moreTab: 'models',
          aboutTitle: t('关于积分消耗'),
          aboutBody: t('按模型定价与请求量折算的全平台计费消耗总额，可在供应商与模型分析中进一步拆解。')
        },
        models: {
          color: '#af52de',
          kicker: t('活跃模型'),
          bigVal: String(m.activeModels),
          unit: t('个'),
          points: daily.map(r => ({ date: r.date, val: parseInt(r.requests || 0, 10) })),
          latestLabel: t('活跃供应商'),
          latestVal: `${m.activeProviders} ${t('个')}`,
          avgVal: `${m.totalReqs > 0 ? this._formatBigNumber(Math.round(m.totalTokens / m.totalReqs)) : 0} Token/${t('请求')}`,
          moreLabel: t('查看模型分析排行'),
          moreTab: 'models',
          aboutTitle: t('关于模型与供应商'),
          aboutBody: t('统计所选周期内实际产生过调用记录的模型与上游供应商数量。')
        },
        source: {
          color: '#5ac8fa',
          kicker: t('识别率'),
          bigVal: (m.identifiedRate * 100).toFixed(1),
          unit: '%',
          points: daily.map(r => ({ date: r.date, val: parseInt(r.requests || 0, 10) })),
          latestLabel: t('活跃客户端类型'),
          latestVal: `${m.activeSources} ${t('种')}`,
          avgVal: `${m.unknownReqs.toLocaleString()} ${t('次未知')}`,
          moreLabel: t('显示更多客户端数据'),
          moreTab: 'clients',
          aboutTitle: t('关于客户端识别率'),
          aboutBody: t('统计能够识别出明确客户端（如 Claude Code、Codex、OpenCode 等）的请求占比。')
        }
      };

      const cfg = configs[metricKey] || configs.requests;
      setHTML(host, `
        <div class="m-health-seg" role="tablist" aria-label="${escapeHtml(t('时间范围'))}">
          ${ranges.map(r => `<button type="button" class="m-health-seg__btn ${curRange === r.val ? 'is-active' : ''}" onclick="adminApp._setMobileStatsRange('${r.val}')">${escapeHtml(r.label)}</button>`).join('')}
        </div>
        <div class="m-health-detail-summary">
          <span class="m-health-detail-summary__kicker">${escapeHtml(cfg.kicker)}</span>
          <div class="m-health-detail-summary__val"><strong>${escapeHtml(cfg.bigVal)}</strong><span>${escapeHtml(cfg.unit)}</span></div>
          <span class="m-health-detail-summary__date">${escapeHtml(dateSpan)}</span>
        </div>
        <div class="m-health-detail-chart">
          ${this._healthDetailChartSvg(cfg.points, cfg.color)}
        </div>
        <div class="m-health-detail-rows">
          <div class="m-health-detail-row"><span>${escapeHtml(cfg.latestLabel)}</span><strong>${escapeHtml(cfg.latestVal)}</strong></div>
          <div class="m-health-detail-row"><span>${escapeHtml(t('周期均值'))}</span><strong>${escapeHtml(cfg.avgVal)}</strong></div>
        </div>
        <button type="button" class="m-health-detail-more" onclick="adminApp._jumpMobileStatsTab('${cfg.moreTab}')">${escapeHtml(cfg.moreLabel)}</button>
        <div class="m-health-detail-about">
          <h4>${escapeHtml(cfg.aboutTitle)}</h4>
          <p>${escapeHtml(cfg.aboutBody)}</p>
        </div>
      `);
    },

    _healthSparkSvg(values, toneColor) {
      const pts = (Array.isArray(values) ? values : []).slice(-10).map(v => Math.max(0, Number(v) || 0));
      const len = pts.length;
      if (!len) {
        return `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><line x1="6" y1="16" x2="82" y2="16" stroke="${toneColor}" stroke-width="2.5" stroke-linecap="round" opacity="0.45"/></svg>`;
      }
      const max = Math.max(...pts, 1);
      const barW = 5;
      const gap = 3.5;
      const totalW = len * barW + (len - 1) * gap;
      const startX = Math.max(2, 88 - totalW);
      const bars = pts.map((v, idx) => {
        const h = Math.max(5, Math.round((v / max) * 26));
        const x = (startX + idx * (barW + gap)).toFixed(1);
        const y = (30 - h).toFixed(1);
        const isLast = idx === len - 1;
        return `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="2.5" fill="${isLast ? toneColor : 'currentColor'}" opacity="${isLast ? '1' : '0.24'}"/>`;
      }).join('');
      return `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true">${bars}</svg>`;
    },

    _renderMobileHealthStats(m) {
      const host = document.getElementById('mAdminStatsHealth');
      if (!host) return;
      if (!this._isMobileStatsViewport?.() && window.innerWidth > 640) return;
      host.classList.remove('is-refreshing');
      if (window.CrewRouterStatsMobile?.renderAdmin) {
        window.CrewRouterStatsMobile.renderAdmin(host, m, this);
        return;
      }
      const rangeSelect = document.getElementById('adminStatsDays');
      const selectedOpt = rangeSelect?.querySelector(`blora-option[value="${rangeSelect.value}"]`) || rangeSelect?.querySelector('blora-option[selected]');
      const rangeLabel = selectedOpt?.textContent?.trim() || t('最近 30 天');

      const reqSeries = m.daily.map(d => parseInt(d.requests || 0, 10));
      const tokSeries = m.daily.map(d => parseInt(d.tokens || 0, 10));
      const costSeries = m.daily.map(d => parseFloat(d.cost || 0));
      const avgDailyReqs = Math.round(m.totalReqs / m.days).toLocaleString();
      const avgDailyCost = (m.totalCost / m.days).toFixed(2);

      const pinnedCards = [
        {
          key: 'requests',
          tone: 'blue',
          color: '#0a84ff',
          icon: 'pulse-20-regular',
          title: t('总请求数'),
          sub: `${t('日均 ')}${avgDailyReqs}`,
          value: m.totalReqs.toLocaleString(),
          unit: t('次'),
          spark: this._healthSparkSvg(reqSeries, '#0a84ff')
        },
        {
          key: 'tokens',
          tone: 'teal',
          color: '#32ade6',
          icon: 'data-histogram-20-regular',
          title: t('总 Token 消耗'),
          sub: `${t('日均 ')}${this._formatBigNumber(Math.round(m.totalTokens / m.days))}`,
          value: this._formatBigNumber(m.totalTokens),
          unit: 'Token',
          spark: this._healthSparkSvg(tokSeries, '#32ade6')
        },
        {
          key: 'cost',
          tone: 'orange',
          color: '#ff9500',
          icon: 'fire-20-regular',
          title: t('总积分消耗'),
          sub: `${t('日均 ¥')}${avgDailyCost}`,
          value: m.totalCost.toFixed(2),
          unit: t('积分'),
          spark: this._healthSparkSvg(costSeries, '#ff9500')
        },
        {
          key: 'models',
          tone: 'purple',
          color: '#af52de',
          icon: 'cube-20-regular',
          title: t('活跃模型'),
          sub: `${t('供应商 ')}${m.activeProviders}`,
          value: String(m.activeModels),
          unit: t('个'),
          spark: `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><line x1="8" y1="16" x2="72" y2="16" stroke="#af52de" stroke-width="2.5" stroke-linecap="round" opacity="0.35"/><circle cx="76" cy="16" r="4" fill="#af52de"/></svg>`
        },
        {
          key: 'source',
          tone: 'cyan',
          color: '#5ac8fa',
          icon: 'people-20-regular',
          title: t('客户端识别率'),
          sub: `${t('活跃')}${m.activeSources}${t('种 · 未知')}${m.unknownReqs.toLocaleString()}${t('次')}`,
          value: (m.identifiedRate * 100).toFixed(1),
          unit: '%',
          spark: `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><rect x="8" y="13" width="74" height="6" rx="3" fill="currentColor" opacity="0.18"/><rect x="8" y="13" width="${Math.max(8, Math.round(m.identifiedRate * 74))}" height="6" rx="3" fill="#5ac8fa"/></svg>`
        }
      ];

      const reqMax = Math.max(m.todayReqs, m.yesterdayReqs, 1);
      const reqInsight = m.todayReqs > m.yesterdayReqs
        ? t('今天的全局请求数比昨天多。')
        : m.todayReqs < m.yesterdayReqs
          ? t('今天的全局请求数比昨天少。')
          : t('今天的全局请求数与昨天持平。');

      const tokMax = Math.max(m.todayToks, m.yesterdayToks, 1);
      const tokInsight = m.todayToks > m.yesterdayToks
        ? t('今天的 Token 消耗比昨天多。')
        : m.todayToks < m.yesterdayToks
          ? t('今天的 Token 消耗比昨天少。')
          : t('今天的 Token 消耗与昨天持平。');

      const renderPinned = (c) => `
        <button type="button" class="m-health-card" data-tone="${c.tone}" onclick="adminApp.openMobileStatsDetail('${c.key}')">
          <div class="m-health-card__top">
            <span class="m-health-card__cat" style="color:${c.color};">
              <span data-fluent-icon="${c.icon}" data-fluent-size="16" aria-hidden="true"></span>
              <span>${escapeHtml(c.title)}</span>
            </span>
            <span class="m-health-card__meta">
              <span>${escapeHtml(rangeLabel)}</span>
              <span class="m-health-card__chev" aria-hidden="true">›</span>
            </span>
          </div>
          <div class="m-health-card__bottom">
            <div class="m-health-card__metric">
              <span class="m-health-card__sub">${escapeHtml(c.sub)}</span>
              <div class="m-health-card__val-row">
                <strong class="m-health-card__val">${escapeHtml(c.value)}</strong>
                <span class="m-health-card__unit">${escapeHtml(c.unit)}</span>
              </div>
            </div>
            <div class="m-health-card__spark">${c.spark}</div>
          </div>
        </button>`;

      const renderCompare = ({ key, tone, color, icon, title, insight, curVal, curText, prevVal, prevText, unit, max }) => {
        const curPct = curVal > 0 ? Math.max(18, Math.round((curVal / max) * 100)) : 14;
        const prevPct = prevVal > 0 ? Math.max(18, Math.round((prevVal / max) * 100)) : 14;
        return `
          <button type="button" class="m-health-card m-health-compare" data-tone="${tone}" onclick="adminApp.openMobileStatsDetail('${key}')">
            <div class="m-health-card__top">
              <span class="m-health-card__cat" style="color:${color};">
                <span data-fluent-icon="${icon}" data-fluent-size="16" aria-hidden="true"></span>
                <span>${escapeHtml(title)}</span>
              </span>
              <span class="m-health-card__meta"><span class="m-health-card__chev" aria-hidden="true">›</span></span>
            </div>
            <p class="m-health-compare__insight">${escapeHtml(insight)}</p>
            <div class="m-health-compare__rows">
              <div class="m-health-compare__row">
                <div class="m-health-compare__num"><strong>${escapeHtml(curText)}</strong><span>${escapeHtml(unit)}</span></div>
                <div class="m-health-compare__bar" style="width:${curPct}%;background:${color};"><span>${escapeHtml(t('今日'))}</span></div>
              </div>
              <div class="m-health-compare__row">
                <div class="m-health-compare__num"><strong>${escapeHtml(prevText)}</strong><span>${escapeHtml(unit)}</span></div>
                <div class="m-health-compare__bar m-health-compare__bar--muted" style="width:${prevPct}%;"><span>${escapeHtml(t('昨日'))}</span></div>
              </div>
            </div>
          </button>`;
      };

      setHTML(host, `
        <div class="m-health-list">${pinnedCards.map(renderPinned).join('')}</div>
        <div class="m-health-section-head m-health-section-head--sub">
          <h3 class="m-health-section-title">${escapeHtml(t('提要'))}</h3>
        </div>
        <div class="m-health-list">
          ${renderCompare({
            key: 'requests', tone: 'orange', color: '#ff9500', icon: 'fire-20-regular',
            title: t('请求对比'), insight: reqInsight,
            curVal: m.todayReqs, curText: m.todayReqs.toLocaleString(),
            prevVal: m.yesterdayReqs, prevText: m.yesterdayReqs.toLocaleString(),
            unit: t('次'), max: reqMax
          })}
          ${renderCompare({
            key: 'tokens', tone: 'blue', color: '#0a84ff', icon: 'data-histogram-20-regular',
            title: t('Token 对比'), insight: tokInsight,
            curVal: m.todayToks, curText: this._formatBigNumber(m.todayToks),
            prevVal: m.yesterdayToks, prevText: this._formatBigNumber(m.yesterdayToks),
            unit: 'Token', max: tokMax
          })}
        </div>
        <button type="button" class="m-health-all-link" onclick="adminApp.openMobileStatsDetail('all', 'overview')">
          <span>${escapeHtml(t('显示所有统计与明细'))}</span>
          <span class="m-health-card__chev" aria-hidden="true">›</span>
        </button>
      `);
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
