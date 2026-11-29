// public/js/admin/stats.js — 44 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadMultiStatsFilters() {
      const disclosure = document.getElementById('multiStatsFilterDisclosure');
      if (disclosure && !this._multiStatsDisclosureInitialized) {
        disclosure.open = window.innerWidth > 640;
        this._multiStatsDisclosureInitialized = true;
      }
      if (this._multiStatsFiltersLoaded) return;
      const res = await fetch('/api/admin/stats/multi/filters');
      if (!res.ok) throw new Error(t('多维统计筛选项加载失败'));
      const data = await res.json();
      const configs = [
        ['multiStatsUser', data.users, t('全部成员')], ['multiStatsTeam', data.teams, t('全部 Team')],
        ['multiStatsModel', data.models, t('全部模型')],
        ['multiStatsProvider', data.providers, t('全部供应商')], ['multiStatsSource', data.sources, t('全部客户端')],
        ['multiStatsProject', data.projects, t('全部项目')]
      ];
      configs.forEach(([id, rows, placeholder]) => {
        const el = document.getElementById(id);
        if (!el) return;
        setHTML(el, `<blora-option value="">${placeholder}</blora-option>${(rows || []).map(row => `<blora-option value="${escapeHtml(row.id)}">${escapeHtml(row.name || row.id)}</blora-option>`).join('')}`);
      });
      this._multiStatsFiltersLoaded = true;
    },

    _multiStatsParams() {
      const params = new URLSearchParams({ days: document.getElementById('adminStatsDays')?.value || '30', data_source: 'association' });
      [['user_id', 'multiStatsUser'], ['team_id', 'multiStatsTeam'], ['model_id', 'multiStatsModel'], ['provider_id', 'multiStatsProvider'], ['request_source', 'multiStatsSource'], ['workspace_path', 'multiStatsProject']].forEach(([key, id]) => {
        const value = document.getElementById(id)?.value || '';
        if (value) params.set(key, value);
      });
      return params;
    },

    async loadMultiStats() {
      window.CrewRouterQuotaStats?.refresh('admin');
      const disclosure = document.getElementById('multiStatsFilterDisclosure');
      if (disclosure && !this._multiStatsDisclosureInitialized) {
        disclosure.open = window.innerWidth > 640;
        this._multiStatsDisclosureInitialized = true;
      }
      const loadStatus = document.getElementById('multiStatsLoadStatus');
      if (loadStatus) { loadStatus.hidden = false; loadStatus.textContent = t('正在刷新多维统计…'); }
      const seq = (this._multiStatsLoadSeq = (this._multiStatsLoadSeq || 0) + 1);
      try {
        await this.loadMultiStatsFilters();
        const res = await fetch(`/api/admin/stats/multi?${this._multiStatsParams()}`);
        if (!res.ok) throw new Error(t('多维统计加载失败'));
        const data = await res.json();
        if (seq !== this._multiStatsLoadSeq) return;
        this._multiStatsDisclosureInitialized = true;
        this._multiStatsData = data;
        const period = document.getElementById('multiStatsPeriodLabel');
        const rangeControl = document.getElementById('adminStatsDays');
        const periodText = rangeControl?.selectedOptions?.[0]?.textContent?.trim() || rangeControl?.value;
        if (period && periodText) period.textContent = periodText;
        const filters = [['成员', 'multiStatsUser'], ['Team', 'multiStatsTeam'], ['模型', 'multiStatsModel'], ['供应商', 'multiStatsProvider'], ['客户端', 'multiStatsSource'], ['项目', 'multiStatsProject']];
        const active = filters.filter(([, id]) => document.getElementById(id)?.value).map(([label, id]) => `${label}: ${document.getElementById(id).selectedOptions?.[0]?.textContent?.trim() || document.getElementById(id).value}`);
        const summary = document.getElementById('multiStatsFilterSummary');
        if (summary) {
          const rangeLabel = periodText || '当前周期';
          if (period) period.textContent = rangeLabel;
          const defaultLabel = '全部成员、Team、模型、供应商、客户端、项目';
          const summaries = active.length ? active : [defaultLabel];
          const compact = summaries.join(' · ');
          summary.textContent = compact;
          summary.title = `${rangeLabel} · ${compact}`;
        }
        const primaryInsightCount = document.getElementById('multiStatsPrimaryInsightCount');
        if (primaryInsightCount) primaryInsightCount.textContent = `${data.dimensions?.models?.length || 0} 个模型 · ${data.relationships?.user_project?.length || 0} 条主要链路`;
        const secondaryCount = document.getElementById('multiStatsSecondaryCount');
        const relationCount = ['user_model', 'team_model', 'project_source', 'model_provider'].reduce((sum, key) => sum + (data.relationships?.[key]?.length || 0), 0);
        if (secondaryCount) { secondaryCount.textContent = `${relationCount} 组关系`; secondaryCount.hidden = !relationCount; }
        const secondary = document.getElementById('multiStatsSecondaryInsights');
        if (secondary && !this._multiStatsSecondaryInitialized) { secondary.open = false; this._multiStatsSecondaryInitialized = true; }
        const combinationDetails = document.getElementById('multiStatsCombinationDetails');
        if (combinationDetails && !this._multiStatsDetailsInitialized) { combinationDetails.open = false; this._multiStatsDetailsInitialized = true; }
        if (loadStatus) { loadStatus.hidden = true; loadStatus.textContent = ''; }
        this.renderMultiStats();
      } catch (error) {
        if (seq !== this._multiStatsLoadSeq) return;
        const errorStatus = document.getElementById('multiStatsLoadStatus');
        if (errorStatus) { errorStatus.hidden = false; errorStatus.textContent = `${t('多维统计加载失败')}：${error.message || t('请稍后重试')}`; }
        const message = `<p class="stats-insight-empty multi-stats-state-error">${escapeHtml(t('多维统计加载失败'))}：${escapeHtml(error.message || t('请稍后重试'))}</p>`;
        const summary = document.getElementById('adminStatsMultiSummary');
        if (summary) setHTML(summary, message);
        ['adminStatsRelationOverview', 'adminStatsUserModel', 'adminStatsOrgMember', 'adminStatsProjectSource', 'adminStatsModelProvider', 'adminStatsCombinationTable'].forEach(id => {
          const element = document.getElementById(id);
          if (element) setHTML(element, message);
        });
        const loadStatus = document.getElementById('multiStatsLoadStatus');
        if (loadStatus) { loadStatus.hidden = false; loadStatus.textContent = `${t('多维统计加载失败')}：${error.message || t('请稍后重试')}`; }
        const chartContainer = document.querySelector('#statsTabMulti .multi-stats-main-chart .chart-container');
        if (chartContainer) {
          try { this._multiDimensionChart?.destroy(); } catch (_) {}
          this._multiDimensionChart = null;
          chartContainer.innerHTML = message;
        }
      }
    },

    resetMultiStatsFilters() {
      ['multiStatsUser', 'multiStatsTeam', 'multiStatsModel', 'multiStatsProvider', 'multiStatsSource', 'multiStatsProject'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
      this.loadMultiStats();
    },

    _multiStatsDrill(key, value) {
      const map = { user_id: 'multiStatsUser', team_id: 'multiStatsTeam', model_id: 'multiStatsModel', provider_id: 'multiStatsProvider', request_source: 'multiStatsSource', workspace_path: 'multiStatsProject' };
      const el = document.getElementById(map[key]);
      if (el) { el.value = String(value); this.loadMultiStats(); }
    },

    renderMultiStats() {
      const data = this._multiStatsData;
      if (!data) return;
      const s = data.summary || {};
      const cards = [
        [t('总请求'), Number(s.requests || 0).toLocaleString()], [t('总 Token'), this._formatBigNumber(Number(s.tokens || 0))],
        [t('总积分'), Number(s.cost || 0).toFixed(4)], [t('活跃成员'), s.active_users || 0],
        [t('活跃项目'), s.active_projects || 0], [t('模型 / 供应商'), `${s.active_models || 0} / ${s.active_providers || 0}`],
        [t('客户端'), s.active_sources || 0], [t('平均延迟'), s.avg_latency == null ? '-' : `${Math.round(Number(s.avg_latency))}ms`]
      ];
      const summaryEl = document.getElementById('adminStatsMultiSummary');
      if (summaryEl) setHTML(summaryEl, cards.map(([label, value]) => `<div class="stats-overview-card multi-stats-metric-card"><div class="stats-overview-content"><span class="stats-overview-label">${label}</span><span class="stats-overview-value">${value}</span></div></div>`).join(''));
      const relation = data.relationships || {};
      const relationLabel = (item) => `${escapeHtml(item.left || t('未知'))} → ${escapeHtml(item.right || t('未知'))} <strong>${Number(item.requests || 0).toLocaleString()}</strong>`;
      const list = (items, empty = t('暂无关联数据')) => items?.length ? `<div class="stats-relation-items">${items.slice(0, 8).map(item => `<div class="stats-relation-item"><span>${relationLabel(item)}</span><b>${this._formatBigNumber(Number(item.tokens || 0))} Token</b></div>`).join('')}</div>` : `<p class="stats-insight-empty">${empty}</p>`;
      const renderRelation = (id, items, emptyText = t('暂无关联数据')) => {
        const element = document.getElementById(id);
        if (!element) return;
        const values = Array.isArray(items) ? items : [];
        const valuesSignature = JSON.stringify(values);
        if (!values.length) {
          const currentEmpty = element.querySelector('[data-multi-stats-empty]');
          if (currentEmpty?.textContent === emptyText) return;
          element.dataset.statsSignature = `empty:${emptyText}`;
          setHTML(element, `<p class="stats-insight-empty" data-multi-stats-empty="true">${emptyText}</p>`);
          return;
        }
        if (element.dataset.statsSignature === valuesSignature) return;
        element.dataset.statsSignature = valuesSignature;
        setHTML(element, list(values, emptyText));
      };
      renderRelation('adminStatsRelationOverview', relation.user_project);
      renderRelation('adminStatsUserModel', relation.user_model);
      renderRelation('adminStatsOrgMember', relation.team_model);
      renderRelation('adminStatsProjectSource', relation.project_source);
      renderRelation('adminStatsModelProvider', relation.model_provider);
      if (document.getElementById('statsTabMulti')?.style.display === 'block') {
        this.renderMultiStatsChart(data.dimensions || {});
      }
      const caveats = document.getElementById('adminStatsMultiCaveats');
      if (caveats) caveats.textContent = (data.caveats || []).join(' ');
      const combinationCount = document.getElementById('multiStatsCombinationCount');
      if (combinationCount) combinationCount.textContent = `${data.combinations?.length || 0} / 500 条`;
      this.renderMultiStatsTable(data.combinations || []);
    },

    renderMultiStatsChart(dimensions) {
      let canvas = document.getElementById('multiDimensionChart');
      const chartCard = document.querySelector('#statsTabMulti .multi-stats-main-chart');
      const container = canvas?.closest('.chart-container') || chartCard?.querySelector('.chart-container');
      const rows = (dimensions.models || []).slice(0, 20);
      if (!rows.length) {
        if (container?.querySelector('canvas')) {
          try { this._multiDimensionChart?.destroy(); } catch (_) {}
          this._multiDimensionChart = null;
        }
        const emptyText = t('当前筛选范围内暂无模型请求数据');
        if (container && container.querySelector('.stats-insight-empty')?.textContent !== emptyText) {
          container.dataset.statsSignature = 'empty:models';
          container.innerHTML = `<p class="stats-insight-empty">${emptyText}</p>`;
        }
        chartCard?.classList.add('has-empty-chart-state');
        return;
      }
      if (container?.querySelector('.stats-insight-empty')) container.innerHTML = '<canvas id="multiDimensionChart"></canvas>';
      if (container) container.dataset.statsSignature = JSON.stringify(rows);
      canvas = document.getElementById('multiDimensionChart');
      chartCard?.classList.remove('has-empty-chart-state');
      if (typeof Chart === 'undefined') {
        if (container && !container.querySelector('.stats-insight-empty')) {
          container.innerHTML = `<p class="stats-insight-empty">${t('图表组件未能加载，请刷新页面后重试')}</p>`;
        }
        return;
      }
      const labels = rows.map(row => row.name || t('未知模型'));
      const values = rows.map(row => Number(row.requests || 0));
      const style = getComputedStyle(document.documentElement);
      const textSecondary = style.getPropertyValue('--muted-foreground').trim() || readCssVar('--text-muted-soft', '#94a3b8');
      const chartColor = readCssVar('--chart-8', '').trim();
      const backgroundColor = chartColor && chartColor !== 'currentColor' ? chartColor : '#14b8a6';
      const gridColor = style.getPropertyValue('--border').trim() || 'rgba(148, 163, 184, .18)';
      this._upsertChart('_multiDimensionChart', document.getElementById('multiDimensionChart'), 'bar', {
        labels,
        datasets: [{ label: t('请求数'), data: values, backgroundColor, borderRadius: 6, barThickness: 16 }]
      }, {
        responsive: true,
        maintainAspectRatio: false,
        indexAxis: 'y',
        plugins: { legend: { display: false } },
        scales: {
          x: { beginAtZero: true, ticks: { color: textSecondary }, grid: { color: gridColor } },
          y: { ticks: { color: textSecondary, autoSkip: false, font: { size: 11 } }, grid: { display: false } }
        }
      });
    },

    renderMultiStatsTable(rows) {
      const el = document.getElementById('adminStatsCombinationTable');
      if (!el) return;
      if (!rows.length) { setHTML(el, '<blora-empty title="' + t('当前筛选条件下暂无组合数据') + '"></blora-empty>'); return; }
      const sourceLabel = (source) => this._usageRequestSourceMeta(source).label;
      setHTML(el, `<div class="blora-table-wrap multi-stats-combination-table-wrap"><table class="blora-table multi-stats-combination-table"><colgroup><col class="multi-stats-col-member"><col class="multi-stats-col-team"><col class="multi-stats-col-project"><col class="multi-stats-col-source"><col class="multi-stats-col-model"><col class="multi-stats-col-provider"><col class="multi-stats-col-requests"><col class="multi-stats-col-tokens"><col class="multi-stats-col-cost"><col class="multi-stats-col-latency"></colgroup><thead><tr><th>${t('成员')}</th><th>Team</th><th>项目</th><th>客户端</th><th>模型</th><th>供应商</th><th>请求</th><th>Token</th><th>积分</th><th>平均延迟</th></tr></thead><tbody>${rows.map(row => `<tr><td>${escapeHtml(row.user_name || t('未知成员'))}</td><td>${escapeHtml(row.team_name || t('未分配 Team'))}</td><td>${escapeHtml(row.workspace_path === '__unknown__' ? t('未识别项目') : (row.workspace_path || t('未识别项目')))}</td><td>${escapeHtml(sourceLabel(row.request_source))}</td><td>${escapeHtml(row.model_name || t('未知模型'))}</td><td>${renderProviderNameTag(row.provider_name) || '<span class="model-provider-missing">' + t('未知供应商') + '</span>'}</td><td>${Number(row.requests || 0).toLocaleString()}</td><td title="${Number(row.tokens || 0).toLocaleString()}">${this._formatBigNumber(Number(row.tokens || 0))}</td><td>${Number(row.cost || 0).toFixed(4)}</td><td>${row.avg_latency == null ? '-' : `${Math.round(Number(row.avg_latency))}ms`}</td></tr>`).join('')}</tbody></table></div>`);
    },

    async loadStats() {
      window.CrewRouterQuotaStats?.refresh('admin');
      // 防止 3s 轮询与手动切换叠加时的乱序覆盖
      const seq = (this._statsLoadSeq = (this._statsLoadSeq || 0) + 1);
      const details = document.getElementById('detailedStats');
      if (details) {
        details.setAttribute('aria-busy', 'true');
        setHTML(details, pageLoadingHtml(t('加载统计数据...'), { compact: true }));
      }
      try {
        const days = document.getElementById('adminStatsDays')?.value || '30';
        if (document.getElementById('statsTabMulti')?.style.display === 'block') {
          window.CrewRouterMultiDimension?.load('admin');
        }
        const response = await fetch(`/api/admin/stats?days=${encodeURIComponent(days)}`);
        if (!response.ok) {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error || t('加载失败'));
        }
        const data = await response.json();
        if (seq !== this._statsLoadSeq) return; // 过期响应丢弃
        const signature = JSON.stringify(data);
        if (signature === this._statsDataSignature) { details?.removeAttribute('aria-busy'); return; }
        this._statsDataSignature = signature;
        this.stats = data;

        this.renderStatsOverview();
        this.renderCharts();
        this.renderDailyBarCharts();
        this.renderModelCharts();
        this.renderProviderCharts();
        this.renderSourceCharts();
        this.renderMemberStatsCharts();
        this.renderMemberStatsTables();
        if (document.getElementById('statsTabLatency')?.style.display === 'block') {
          this.loadLatencyStats();
        }

        const container = document.getElementById('detailedStats');
        if (!container) return;
        if (!this.stats.daily || this.stats.daily.length === 0) {
          if (this._statsDailyTableSig !== 'empty') {
            setHTML(container, '<p style="text-align: center; color: var(--muted-foreground); padding: 20px;">' + t('暂无使用数据') + '</p>');
            this._statsDailyTableSig = 'empty';
          }
          this.renderModelStatsTable();
          this.renderProviderStatsTable();
          this.renderSourceStatsTable();
          this.renderSourceModelStatsTable();
          this.renderMemberStatsCharts();
          this.renderMemberStatsTables();
          return;
        }

        // 表格内容未变时不重写 DOM，避免滚动位置跳动
        const tableSig = JSON.stringify(this.stats.daily.map(u => [
          u.date, u.requests, u.tokens, u.cached_tokens, u.cost
        ]));
        if (tableSig !== this._statsDailyTableSig) {
          this._statsDailyTableSig = tableSig;
          setHTML(container, `
            <div style="background:var(--muted);border-radius:12px;padding:20px;">
              <h3 style="margin:0 0 16px 0;font-size:14px;">每日详细统计</h3>
              <div style="overflow-x:auto;overflow-y:hidden;">
                <table>
                  <thead>
                    <tr>
                      <th>日期</th>
                      <th>请求数</th>
                      <th>Token使用量</th>
                      <th>缓存命中</th>
                      <th>积分</th>
                      <th>平均Token/请求</th>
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
        }

        this.renderModelStatsTable();
        this.renderProviderStatsTable();
        this.renderSourceStatsTable();
        this.renderSourceModelStatsTable();
      } catch (error) {
        if (seq !== this._statsLoadSeq) return;
        console.error(t('加载统计数据失败:'), error);
        const el = document.getElementById('detailedStats');
        if (el) setHTML(el, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载统计数据失败'))}</p>`);
      } finally {
        if (seq === this._statsLoadSeq) details?.removeAttribute('aria-busy');
      }
    },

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
        const arrow = isUp ? '↑' : '↓';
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
      this._glassChartThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-blora-color-scheme'] });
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
          try { existing.destroy(); } catch (_) {}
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

    renderModelStatsTable() {
      const container = document.getElementById('modelStatsTable');
      if (!container || !this.stats || !this.stats.byModel) return;

      if (this.stats.byModel.length === 0) {
        setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:20px;">' + t('暂无模型使用数据') + '</p>');
        return;
      }

      const q = this._searchQ('modelStatsSearchInput');
      const rows = q
        ? this.stats.byModel.filter(m => this._matchSearch(q, m.model_name, m.model_id))
        : this.stats.byModel;
      if (!rows.length) {
        setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:20px;">' + t('未找到匹配的模型') + '</p>');
        return;
      }

      const totalRequests = rows.reduce((sum, m) => sum + (m.requests || 0), 0);
      const totalTokens = rows.reduce((sum, m) => sum + (m.tokens || 0), 0);
      const totalCached = rows.reduce((sum, m) => sum + parseInt(m.cached_tokens || 0), 0);
      const totalCost = rows.reduce((sum, m) => sum + parseFloat(m.cost || 0), 0);
      const modelPg = this._paginate(rows, this.modelStatsPage, this.statsTablePageSize);
      this.modelStatsPage = modelPg.page;

      setHTML(container, `
        <div style="overflow-x:auto;overflow-y:hidden;">
          <table>
            <thead>
              <tr>
                <th>模型</th>
                <th>请求数</th>
                <th>请求占比</th>
                <th>Token消耗</th>
                <th>缓存命中</th>
                <th>积分</th>
                <th>积分占比</th>
                <th>平均Token/请求</th>
              </tr>
            </thead>
            <tbody>
              ${modelPg.items.map(m => {
                const reqPercent = totalRequests > 0 ? ((m.requests / totalRequests) * 100).toFixed(1) : '0';
                const costPercent = totalCost > 0 ? (parseFloat(m.cost || 0) / totalCost * 100).toFixed(1) : '0';
                const avgTokens = m.requests > 0 ? Math.round(m.tokens / m.requests) : 0;
                const cachedTokens = parseInt(m.cached_tokens || 0);
                const cacheRate = m.tokens > 0 ? (cachedTokens / m.tokens * 100).toFixed(1) : '0.0';
                const cacheDisplay = cachedTokens > 0
                  ? `<span style="color:var(--success);" title="${cachedTokens.toLocaleString()}">${this._formatBigNumber(cachedTokens)}</span> <span style="font-size:11px;color:var(--muted-foreground);">(${cacheRate}%)</span>`
                  : '-';
                return `
                  <tr>
                    <td>${escapeHtml(m.model_name || t('(已删除)'))}</td>
                    <td>${(m.requests || 0).toLocaleString()}</td>
                    <td>${reqPercent}%</td>
                    <td title="${(m.tokens || 0).toLocaleString()}">${this._formatBigNumber(m.tokens || 0)}</td>
                    <td>${cacheDisplay}</td>
                    <td>¥${parseFloat(m.cost || 0).toFixed(4)}</td>
                    <td>${costPercent}%</td>
                    <td title="${avgTokens.toLocaleString()}">${this._formatBigNumber(avgTokens)}</td>
                  </tr>`;
              }).join('')}
            </tbody>
            <tfoot>
              <tr style="font-weight:600;background:var(--background);">
                <td>' + t('合计') + '</td>
                <td>${totalRequests.toLocaleString()}</td>
                <td>100%</td>
                <td title="${totalTokens.toLocaleString()}">${this._formatBigNumber(totalTokens)}</td>
                <td>${totalCached > 0 ? '<span style="color:var(--success);" title="' + totalCached.toLocaleString() + '">' + this._formatBigNumber(totalCached) + '</span>' : '-'}</td>
                <td>¥${totalCost.toFixed(4)}</td>
                <td>100%</td>
                <td>${totalRequests > 0 ? this._formatBigNumber(Math.round(totalTokens / totalRequests)) : '-'}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        ${modelPg.totalPages > 1 ? this._renderPagination('modelStats', modelPg.page, modelPg.totalPages, modelPg.total) : ''}
      `);
    },

    modelStatsPageGo(page) {
      this.modelStatsPage = page;
      this.renderModelStatsTable();
    },

    filterProviderStatsTable() {
      this._debounceSearch('_providerStatsFilterTimer', () => {
        this.providerStatsPage = 0;
        this.renderProviderStatsTable();
      });
    },

    renderProviderStatsTable() {
      const container = document.getElementById('providerStatsTable');
      if (!container || !this.stats || !this.stats.byProvider) return;

      if (this.stats.byProvider.length === 0) {
        setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:20px;">' + t('暂无供应商使用数据') + '</p>');
        return;
      }

      const q = this._searchQ('providerStatsSearchInput');
      const rows = q
        ? this.stats.byProvider.filter(p => this._matchSearch(q, p.provider, p.provider_name, p.provider_id))
        : this.stats.byProvider;
      if (!rows.length) {
        setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:20px;">' + t('未找到匹配的供应商') + '</p>');
        return;
      }

      const totalRequests = rows.reduce((sum, p) => sum + (p.requests || 0), 0);
      const totalTokens = rows.reduce((sum, p) => sum + (p.tokens || 0), 0);
      const totalCached = rows.reduce((sum, p) => sum + parseInt(p.cached_tokens || 0), 0);
      const totalCost = rows.reduce((sum, p) => sum + parseFloat(p.cost || 0), 0);
      const providerPg = this._paginate(rows, this.providerStatsPage, this.statsTablePageSize);
      this.providerStatsPage = providerPg.page;

      setHTML(container, `
        <div style="overflow-x:auto;overflow-y:hidden;">
          <table>
            <thead>
              <tr>
                <th>供应商</th>
                <th>请求数</th>
                <th>请求占比</th>
                <th>Token消耗</th>
                <th>缓存命中</th>
                <th>积分</th>
                <th>积分占比</th>
                <th>平均Token/请求</th>
              </tr>
            </thead>
            <tbody>
              ${providerPg.items.map(p => {
                const reqPercent = totalRequests > 0 ? ((p.requests / totalRequests) * 100).toFixed(1) : '0';
                const costPercent = totalCost > 0 ? (parseFloat(p.cost || 0) / totalCost * 100).toFixed(1) : '0';
                const avgTokens = p.requests > 0 ? Math.round(p.tokens / p.requests) : 0;
                const cachedTokens = parseInt(p.cached_tokens || 0);
                const cacheRate = p.tokens > 0 ? (cachedTokens / p.tokens * 100).toFixed(1) : '0.0';
                const cacheDisplay = cachedTokens > 0
                  ? `<span style="color:var(--success);" title="${cachedTokens.toLocaleString()}">${this._formatBigNumber(cachedTokens)}</span> <span style="font-size:11px;color:var(--muted-foreground);">(${cacheRate}%)</span>`
                  : '-';
                return `
                  <tr>
                    <td style="font-size:13px;">${renderProviderNameTag(p.provider) || '<span class="model-provider-missing">' + t('未知') + '</span>'}</td>
                    <td>${(p.requests || 0).toLocaleString()}</td>
                    <td>${reqPercent}%</td>
                    <td title="${(p.tokens || 0).toLocaleString()}">${this._formatBigNumber(p.tokens || 0)}</td>
                    <td>${cacheDisplay}</td>
                    <td>¥${parseFloat(p.cost || 0).toFixed(4)}</td>
                    <td>${costPercent}%</td>
                    <td title="${avgTokens.toLocaleString()}">${this._formatBigNumber(avgTokens)}</td>
                  </tr>`;
              }).join('')}
            </tbody>
            <tfoot>
              <tr style="font-weight:600;background:var(--background);">
                <td>' + t('合计') + '</td>
                <td>${totalRequests.toLocaleString()}</td>
                <td>100%</td>
                <td title="${totalTokens.toLocaleString()}">${this._formatBigNumber(totalTokens)}</td>
                <td>${totalCached > 0 ? '<span style="color:var(--success);" title="' + totalCached.toLocaleString() + '">' + this._formatBigNumber(totalCached) + '</span>' : '-'}</td>
                <td>¥${totalCost.toFixed(4)}</td>
                <td>100%</td>
                <td>${totalRequests > 0 ? this._formatBigNumber(Math.round(totalTokens / totalRequests)) : '-'}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        ${providerPg.totalPages > 1 ? this._renderPagination('providerStats', providerPg.page, providerPg.totalPages, providerPg.total) : ''}
      `);
    },

    renderSourceCharts() {
      if (!this.stats || typeof Chart === 'undefined') return;
      const rows = (this.stats.bySource || []).filter((s) => parseInt(s.requests || 0, 10) > 0);
      const labels = rows.map((s) => this._usageRequestSourceMeta(s.request_source).label);
      const colors = rows.map((s) => this._usageRequestSourceMeta(s.request_source, true).color);
      const reqs = rows.map((s) => parseInt(s.requests || 0, 10));
      const costs = rows.map((s) => parseFloat(s.cost || 0));
      const pieOpts = {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'right', labels: { boxWidth: 12, font: { size: 11 } } }
        }
      };
      const reqCanvas = document.getElementById('adminSourceRequestsChart');
      if (reqCanvas) {
        this._upsertChart('_adminSourceReqChart', reqCanvas, 'doughnut', {
          labels, datasets: [{ data: reqs, backgroundColor: colors, borderWidth: 0 }]
        }, pieOpts);
      }
      const costCanvas = document.getElementById('adminSourceCostChart');
      if (costCanvas) {
        this._upsertChart('_adminSourceCostChart', costCanvas, 'doughnut', {
          labels, datasets: [{ data: costs, backgroundColor: colors, borderWidth: 0 }]
        }, pieOpts);
      }
      const dailyCanvas = document.getElementById('adminSourceDailyChart');
      if (dailyCanvas) {
        const series = this.stats.dailyBySource || [];
        const dates = [...new Set(series.map((r) => r.date))].sort();
        const sourceIds = [...new Set(series.map((r) => r.request_source || 'unknown'))];
        if (!dates.length) {
          this._destroyChart?.('_adminSourceDailyChart');
        } else {
          const datasets = sourceIds.map((sid) => {
            const meta = this._usageRequestSourceMeta(sid, true);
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
          this._upsertChart('_adminSourceDailyChart', dailyCanvas, 'line', { labels: dates, datasets }, {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } } },
            scales: {
              x: { stacked: true, ticks: { maxTicksLimit: 12 } },
              y: { stacked: true }
            }
          });
        }
      }
    },

    renderMemberStatsCharts() {
      if (!this.stats || typeof Chart === 'undefined') return;
      const groups = [
        { key: 'byUser', label: t('成员'), requests: 'memberRequestsChart', cost: 'memberCostChart', reqStore: '_memberReqChart', costStore: '_memberCostChart', name: 'user_name' },
        { key: 'byTeam', label: 'Team', requests: 'teamRequestsChart', reqStore: '_teamReqChart', name: 'team_name' },
        { key: 'byUser', label: t('成员积分消耗排行'), cost: 'memberCostChart', costStore: '_memberCostChart', name: 'user_name' },
      ];
      const colors = [readCssVar('--status-info', '#2563eb'), readCssVar('--chart-2', '#a855f7'), readCssVar('--status-success', '#16a34a'), readCssVar('--status-warn', '#d97706'), readCssVar('--status-danger', '#dc2626'), readCssVar('--cyan', '#06b6d4'), readCssVar('--pink', '#ec4899'), readCssVar('--chart-8', '#14b8a6'), readCssVar('--warning', '#f59e0b'), readCssVar('--status-neutral', '#64748b')];
      const style = getComputedStyle(document.documentElement);
      const textSecondary = style.getPropertyValue('--muted-foreground').trim() || readCssVar('--text-muted-soft', '#94a3b8');
      const options = {
        responsive: true,
        maintainAspectRatio: false,
        indexAxis: 'y',
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: (ctx) => ` ${Number(ctx.raw || 0).toLocaleString()}` } } },
        scales: {
          x: { beginAtZero: true, ticks: { color: textSecondary, font: { size: 10 } }, grid: { color: 'rgba(148,163,184,0.1)' } },
          y: { ticks: { color: textSecondary, font: { size: 10 } }, grid: { display: false } }
        }
      };
      groups.forEach((group) => {
        const rows = (this.stats[group.key] || []).slice(0, 10);
        const labels = rows.map(row => row[group.name] || t('未分配'));
        const requests = rows.map(row => Number(row.requests || 0));
        const requestCanvas = document.getElementById(group.requests);
        if (requestCanvas) {
          this._upsertChart(group.reqStore, requestCanvas, 'bar', { labels, datasets: [{ label: t('请求数'), data: requests, backgroundColor: colors, borderRadius: 5, borderWidth: 0 }] }, options);
        }
        if (group.cost) {
          const costs = rows.map(row => Number(row.cost || 0));
          const costCanvas = document.getElementById(group.cost);
          if (costCanvas) {
            this._upsertChart(group.costStore, costCanvas, 'bar', { labels, datasets: [{ label: t('积分'), data: costs, backgroundColor: colors, borderRadius: 5, borderWidth: 0 }] }, options);
          }
        }
      });
    },

    renderMemberStatsTables() {
      if (!this.stats) return;
      const render = (containerId, rows, labelKey, emptyText) => {
        const container = document.getElementById(containerId);
        if (!container) return;
        if (!rows || rows.length === 0) {
          const signature = 'empty:' + emptyText;
          if (container.dataset.statsSignature !== signature) {
            container.dataset.statsSignature = signature;
            setHTML(container, `<p style="text-align:center;padding:20px;">${emptyText}</p>`);
          }
          return;
        }
        const signature = JSON.stringify(rows.map(row => [row[labelKey], row.requests, row.tokens, row.cost, row.avg_latency]));
        if (container.dataset.statsSignature === signature) return;
        container.dataset.statsSignature = signature;
        const totalRequests = rows.reduce((sum, row) => sum + Number(row.requests || 0), 0);
        const totalCost = rows.reduce((sum, row) => sum + Number(row.cost || 0), 0);
        setHTML(container, `<div class="blora-table-wrap"><table class="blora-table"><thead><tr><th>${labelKey === 'user_name' ? t('成员') : labelKey === 'team_name' ? 'Team' : t('模型')}</th><th>请求数</th><th>占比</th><th>Token</th><th>积分</th><th>平均延迟</th></tr></thead><tbody>${rows.map(row => {
          const requests = Number(row.requests || 0);
          const cost = Number(row.cost || 0);
          return `<tr><td>${escapeHtml(row[labelKey] || t('未分配'))}</td><td>${requests.toLocaleString()}</td><td>${totalRequests ? (requests / totalRequests * 100).toFixed(1) : '0.0'}%</td><td title="${Number(row.tokens || 0).toLocaleString()}">${this._formatBigNumber(Number(row.tokens || 0))}</td><td>${cost.toFixed(4)}</td><td>${row.avg_latency == null ? '-' : `${Math.round(Number(row.avg_latency))}ms`}</td></tr>`;
        }).join('')}</tbody><tfoot><tr><td>${t('合计')}</td><td>${totalRequests.toLocaleString()}</td><td>100%</td><td title="${rows.reduce((sum, row) => sum + Number(row.tokens || 0), 0).toLocaleString()}">${this._formatBigNumber(rows.reduce((sum, row) => sum + Number(row.tokens || 0), 0))}</td><td>${totalCost.toFixed(4)}</td><td>-</td></tr></tfoot></table></div>`);
      };
      const summaryRows = [
        [t('成员'), this.stats.byUser || [], 'user_name'],
        ['Team', this.stats.byTeam || [], 'team_name'],

      ];
      const summary = summaryRows.map(([label, rows]) => {
        const requests = rows.reduce((sum, row) => sum + Number(row.requests || 0), 0);
        const tokens = rows.reduce((sum, row) => sum + Number(row.tokens || 0), 0);
        const cost = rows.reduce((sum, row) => sum + Number(row.cost || 0), 0);
        return `<div class="cr-admin-overview-card blora-card"  data-size="sm"><div class="blora-stat"><span class="blora-stat__label">${label}${t('数量')}</span><span class="blora-stat__value">${rows.length}</span><span class="blora-text-muted">${requests.toLocaleString()}${t('次 ·')}${this._formatBigNumber(tokens)} Token · ${cost.toFixed(2)}${t('积分')}</span></div></div>`;
      }).join('');
      const summaryEl = document.getElementById('memberStatsSummary');
      if (summaryEl && summaryEl.dataset.statsSignature !== summary) {
        summaryEl.dataset.statsSignature = summary;
        setHTML(summaryEl, summary);
      }
      render('memberStatsTable', this.stats.byUser, 'user_name', t('暂无成员用量数据'));
      render('teamStatsTable', this.stats.byTeam, 'team_name', t('暂无 Team 用量数据'));

    },

    renderSourceStatsTable() {
      const container = document.getElementById('sourceStatsTable');
      if (!container || !this.stats) return;
      const rows = this.stats.bySource || [];
      if (rows.length === 0) {
        if (container.dataset.statsSignature !== 'empty') {
          container.dataset.statsSignature = 'empty';
          setHTML(container, '<p style="color:var(--muted-foreground);font-size:13px;">' + t('暂无来源数据（历史记录在功能上线前均为「未知/其他」）') + '</p>');
        }
        return;
      }
      const signature = JSON.stringify(rows);
      if (container.dataset.statsSignature === signature) return;
      container.dataset.statsSignature = signature;
      setHTML(container, `
        <div style="overflow-x:auto;overflow-y:hidden;">
          <table>
            <thead>
              <tr>
                <th>客户端</th>
                <th style="text-align:right;">请求数</th>
                <th style="text-align:right;">占比</th>
                <th style="text-align:right;">Token</th>
                <th style="text-align:right;">Prompt</th>
                <th style="text-align:right;">Completion</th>
                <th style="text-align:right;">缓存</th>
                <th style="text-align:right;">积分</th>
                <th style="text-align:right;">平均延迟</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map((r) => {
                const reqs = parseInt(r.requests || 0, 10);
                const share = ((r.share_requests || 0) * 100).toFixed(1);
                const tokens = parseInt(r.tokens || 0, 10);
                const cached = parseInt(r.cached_tokens || 0, 10);
                const cost = parseFloat(r.cost || 0);
                const latency = r.avg_latency != null ? `${Math.round(parseFloat(r.avg_latency))}ms` : '-';
                return `<tr>
                  <td>${this._usageRequestSourceBadge(r.request_source)}</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;">${reqs.toLocaleString()}</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;">${share}%</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;" title="${tokens.toLocaleString()}">${this._formatBigNumber(tokens)}</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;" title="${parseInt(r.prompt_tokens || 0, 10).toLocaleString()}">${this._formatBigNumber(parseInt(r.prompt_tokens || 0, 10))}</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;" title="${parseInt(r.completion_tokens || 0, 10).toLocaleString()}">${this._formatBigNumber(parseInt(r.completion_tokens || 0, 10))}</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;">${cached > 0 ? `<span title="${cached.toLocaleString()}">${this._formatBigNumber(cached)}</span>` : '-'}</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;">${cost.toFixed(4)}</td>
                  <td style="text-align:right;">${latency}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      `);
    },

    renderSourceModelStatsTable() {
      const container = document.getElementById('sourceModelStatsTable');
      if (!container || !this.stats) return;
      const rows = this.stats.bySourceModel || [];
      if (rows.length === 0) {
        if (container.dataset.statsSignature !== 'empty') {
          container.dataset.statsSignature = 'empty';
          setHTML(container, '<p style="color:var(--muted-foreground);font-size:13px;">' + t('暂无交叉数据') + '</p>');
        }
        return;
      }
      const signature = JSON.stringify(rows);
      if (container.dataset.statsSignature === signature) return;
      container.dataset.statsSignature = signature;
      setHTML(container, `
        <div style="overflow-x:auto;overflow-y:hidden;">
          <table>
            <thead>
              <tr>
                <th>客户端</th>
                <th>模型</th>
                <th style="text-align:right;">请求数</th>
                <th style="text-align:right;">Token</th>
                <th style="text-align:right;">积分</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map((r) => {
                const modelLabel = r.model_name || r.model_id || t('(未知)');
                return `<tr>
                  <td>${this._usageRequestSourceBadge(r.request_source)}</td>
                  <td>${escapeHtml(String(modelLabel))}</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;">${parseInt(r.requests || 0, 10).toLocaleString()}</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;" title="${parseInt(r.tokens || 0, 10).toLocaleString()}">${this._formatBigNumber(parseInt(r.tokens || 0, 10))}</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums;">${parseFloat(r.cost || 0).toFixed(4)}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      `);
    },

    providerStatsPageGo(page) {
      this.providerStatsPage = page;
      this.renderProviderStatsTable();
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
