// public/js/admin/stats-00-multidimension.js — extracted statistics methods.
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
        setHTML(el, `<blora-option value="">${placeholder}</blora-option>${(rows || []).map(row => {
          const isModelOptions = id === 'multiStatsModel';
          const icon = isModelOptions ? (window.ModelIcon?.resolveModelIconUrl(row) || '') : '';
          const iconAttr = icon ? ` data-icon="${escapeHtml(icon)}"` : '';
          return `<blora-option value="${escapeHtml(row.id)}"${iconAttr}>${escapeHtml(row.name || row.id)}</blora-option>`;
        }).join('')}`);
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
        const filters = [[t('成员'), 'multiStatsUser'], ['Team', 'multiStatsTeam'], [t('模型'), 'multiStatsModel'], [t('供应商'), 'multiStatsProvider'], [t('客户端'), 'multiStatsSource'], [t('项目'), 'multiStatsProject']];
        const active = filters.filter(([, id]) => document.getElementById(id)?.value).map(([label, id]) => `${label}: ${document.getElementById(id).selectedOptions?.[0]?.textContent?.trim() || document.getElementById(id).value}`);
        const summary = document.getElementById('multiStatsFilterSummary');
        if (summary) {
          const rangeLabel = periodText || t('当前周期');
          if (period) period.textContent = rangeLabel;
          const defaultLabel = t('全部成员、Team、模型、供应商、客户端、项目');
          const summaries = active.length ? active : [defaultLabel];
          const compact = summaries.join(' · ');
          summary.textContent = compact;
          summary.title = `${rangeLabel} · ${compact}`;
        }
        const primaryInsightCount = document.getElementById('multiStatsPrimaryInsightCount');
        if (primaryInsightCount) primaryInsightCount.textContent = `${data.dimensions?.models?.length || 0} ${t('个模型 ·')} ${data.relationships?.user_project?.length || 0} ${t('条主要链路')}`;
        const secondaryCount = document.getElementById('multiStatsSecondaryCount');
        const relationCount = ['user_model', 'team_model', 'project_source', 'model_provider'].reduce((sum, key) => sum + (data.relationships?.[key]?.length || 0), 0);
        if (secondaryCount) { secondaryCount.textContent = `${relationCount} ${t('组关系')}`; secondaryCount.hidden = !relationCount; }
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
          this._multiDimensionChart?.destroy();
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
      const relationLabel = (item, leftIsModel = false, rightIsModel = false) => {
        const leftLabel = escapeHtml(item.left || t('未知'));
        const rightLabel = escapeHtml(item.right || t('未知'));
        const leftModel = leftIsModel ? {
          id: item.leftId || '',
          model_id: item.leftId || '',
          name: item.left || '',
          series: item.leftSeries || item.series || '',
          model_series: item.leftSeries || item.series || '',
          upstream_model_id: item.leftUpstreamModelId || '',
          alias: item.leftAlias || '',
          provider_name: item.leftProviderName || '',
          provider_base_url: item.leftProviderBaseUrl || '',
          icon_url: item.leftModelIconUrl || '',
          series_icon_url: item.leftSeriesIconUrl || item.leftIconUrl || item.series_icon_url || ''
        } : null;
        const rightModel = rightIsModel ? {
          id: item.rightId || '',
          model_id: item.rightId || '',
          name: item.right || '',
          series: item.rightSeries || item.series || '',
          model_series: item.rightSeries || item.series || '',
          upstream_model_id: item.rightUpstreamModelId || '',
          alias: item.rightAlias || '',
          provider_name: item.rightProviderName || '',
          provider_base_url: item.rightProviderBaseUrl || '',
          icon_url: item.rightModelIconUrl || '',
          series_icon_url: item.rightSeriesIconUrl || item.rightIconUrl || item.series_icon_url || ''
        } : null;
        const left = leftModel && window.ModelIcon?.modelDisplayHtml?.(leftModel, item.left || t('未知'), { className: 'model-inline-icon', escape: escapeHtml }) || leftLabel;
        const right = rightModel && window.ModelIcon?.modelDisplayHtml?.(rightModel, item.right || t('未知'), { className: 'model-inline-icon', escape: escapeHtml }) || rightLabel;
        return `${left} → ${right} <strong>${Number(item.requests || 0).toLocaleString()}</strong>`;
      };
      const list = (items, empty = t('暂无关联数据'), leftIsModel = false, rightIsModel = false) => items?.length ? `<div class="stats-relation-items">${items.slice(0, 8).map(item => `<div class="stats-relation-item"><span>${relationLabel(item, leftIsModel, rightIsModel)}</span><b>${this._formatBigNumber(Number(item.tokens || 0))} Token</b></div>`).join('')}</div>` : `<p class="stats-insight-empty">${empty}</p>`;
      const renderRelation = (id, items, emptyText = t('暂无关联数据'), leftIsModel = false, rightIsModel = false) => {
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
        setHTML(element, list(values, emptyText, leftIsModel, rightIsModel));
      };
      renderRelation('adminStatsRelationOverview', relation.user_project);
      renderRelation('adminStatsUserModel', relation.user_model, t('暂无关联数据'), false, true);
      renderRelation('adminStatsOrgMember', relation.team_model, t('暂无关联数据'), false, true);
      renderRelation('adminStatsProjectSource', relation.project_source);
      renderRelation('adminStatsModelProvider', relation.model_provider, t('暂无关联数据'), true, false);
      if (document.getElementById('statsTabMulti')?.style.display === 'block') {
        this.renderMultiStatsChart(data.dimensions || {});
      }
      const caveats = document.getElementById('adminStatsMultiCaveats');
      if (caveats) caveats.textContent = (data.caveats || []).join(' ');
      const combinationCount = document.getElementById('multiStatsCombinationCount');
      if (combinationCount) combinationCount.textContent = `${data.combinations?.length || 0} ${t('/ 500 条')}`;
      this.renderMultiStatsTable(data.combinations || []);
    },

    renderMultiStatsChart(dimensions) {
      let canvas = document.getElementById('multiDimensionChart');
      const chartCard = document.querySelector('#statsTabMulti .multi-stats-main-chart');
      const container = canvas?.closest('.chart-container') || chartCard?.querySelector('.chart-container');
      const rows = (dimensions.models || []).slice(0, 20);
      if (!rows.length) {
        if (container?.querySelector('canvas')) {
          this._multiDimensionChart?.destroy();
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
      setHTML(el, `<div class="blora-table-wrap multi-stats-combination-table-wrap"><table class="blora-table multi-stats-combination-table"><colgroup><col class="multi-stats-col-member"><col class="multi-stats-col-team"><col class="multi-stats-col-project"><col class="multi-stats-col-source"><col class="multi-stats-col-model"><col class="multi-stats-col-provider"><col class="multi-stats-col-requests"><col class="multi-stats-col-tokens"><col class="multi-stats-col-cost"><col class="multi-stats-col-latency"></colgroup><thead><tr><th>${t('成员')}</th><th>Team</th><th>${t('项目')}</th><th>${t('客户端')}</th><th>${t('模型')}</th><th>${t('供应商')}</th><th>${t('请求')}</th><th>Token</th><th>${t('积分')}</th><th>${t('平均延迟')}</th></tr></thead><tbody>${rows.map(row => {
        const modelLabel = row.model_name || t('未知模型');
        const modelHtml = window.ModelIcon?.modelDisplayHtml?.({
          id: row.model_id || '',
          model_id: row.model_id || '',
          name: row.model_name || '',
          series_icon_url: row.series_icon_url || '',
          icon_url: row.model_icon_url || '',
          series: row.model_series || '',
          upstream_model_id: row.model_upstream_model_id || '',
          alias: row.model_alias || '',
          provider_name: row.model_provider_name || row.provider_name || '',
          provider_base_url: row.model_provider_base_url || ''
        }, modelLabel, { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(modelLabel);
        return `<tr><td>${escapeHtml(row.user_name || t('未知成员'))}</td><td>${escapeHtml(row.team_name || t('未分配 Team'))}</td><td>${escapeHtml(row.workspace_path === '__unknown__' ? t('未识别项目') : (row.workspace_path || t('未识别项目')))}</td><td>${escapeHtml(sourceLabel(row.request_source))}</td><td>${modelHtml}</td><td>${renderProviderNameTag(row.provider_name) || '<span class="model-provider-missing">' + t('未知供应商') + '</span>'}</td><td>${Number(row.requests || 0).toLocaleString()}</td><td title="${Number(row.tokens || 0).toLocaleString()}">${this._formatBigNumber(Number(row.tokens || 0))}</td><td>${Number(row.cost || 0).toFixed(4)}</td><td>${row.avg_latency == null ? '-' : `${Math.round(Number(row.avg_latency))}ms`}</td></tr>`;
      }).join('')}</tbody></table></div>`);
    },

    async loadStats() {
      const chartReady = window.CrewRouterConsoleBoot?.loadChart();
      // 防止 3s 轮询与手动切换叠加时的乱序覆盖
      const seq = (this._statsLoadSeq = (this._statsLoadSeq || 0) + 1);
      const days = document.getElementById('adminStatsDays')?.value || '30';
      const queryChanged = Boolean(this.stats) && this._statsQuerySignature !== days;
      this._statsQuerySignature = days;
      const hasExistingData = Boolean(this.stats) && !queryChanged;
      this._setStatsLoadingState?.(true, { preserveContent: hasExistingData });
      const details = document.getElementById('detailedStats');
      if (details) {
        details.setAttribute('aria-busy', 'true');
        if (!hasExistingData) setHTML(details, pageLoadingHtml(t('加载统计数据...'), { compact: true }));
      }
      try {
        const [response] = await Promise.all([fetch(`/api/admin/stats?days=${encodeURIComponent(days)}`), chartReady]);
        if (document.getElementById('statsTabMulti')?.style.display === 'block') {
          window.CrewRouterMultiDimension?.load('admin');
        }
        if (!response.ok) {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error || t('加载失败'));
        }
        const data = await response.json();
        if (seq !== this._statsLoadSeq) return; // 过期响应丢弃
        const signature = JSON.stringify(data);
        if (signature === this._statsDataSignature) {
          const mobile = this._isMobileStatsViewport?.() ?? window.innerWidth <= 640;
          const healthHost = document.getElementById('mAdminStatsHealth');
          if (mobile && healthHost && !healthHost.querySelector('.m-health-card') && this._mHealthData) {
            this._renderMobileHealthStats(this._mHealthData);
          }
          details?.removeAttribute('aria-busy');
          return;
        }
        this._statsDataSignature = signature;
        this.stats = data;

        this.renderStatsOverview({ animate: !hasExistingData });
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
        }

        this.renderModelStatsTable();
        this.renderProviderStatsTable();
        this.renderSourceStatsTable();
        this.renderSourceModelStatsTable();
      } catch (error) {
        if (seq !== this._statsLoadSeq) return;
        console.error(t('加载统计数据失败:'), error);
        const msg = error.message || t('加载统计数据失败');
        if (!hasExistingData) {
          const el = document.getElementById('detailedStats');
          if (el) setHTML(el, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(msg)}</p>`);
          const healthHost = document.getElementById('mAdminStatsHealth');
          if (healthHost) setHTML(healthHost, `<div class="m-health-loading-card"><span style="color:var(--destructive);">${escapeHtml(msg)}</span></div>`);
          if (!(this._isMobileStatsViewport?.() ?? window.innerWidth <= 640)) {
            window.CrewRouterStatsBento?.renderError?.('admin', msg);
          }
        }
      } finally {
        if (seq === this._statsLoadSeq) {
          details?.removeAttribute('aria-busy');
          this._setStatsLoadingState?.(false);
        }
      }
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
