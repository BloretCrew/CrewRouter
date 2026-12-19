// public/js/admin/stats-04-chart-tables.js — extracted statistics methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
                <th>${t('模型')}</th>
                <th>${t('请求数')}</th>
                <th>${t('请求占比')}</th>
                <th>${t('Token消耗')}</th>
                <th>${t('缓存命中')}</th>
                <th>${t('积分')}</th>
                <th>${t('积分占比')}</th>
                <th>${t('平均Token/请求')}</th>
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
                    <td>${window.ModelIcon?.modelDisplayHtml?.(m, m.model_name || t('(已删除)'), { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(m.model_name || t('(已删除)'))}</td>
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
                <td>${t('合计')}</td>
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
                <th>${t('供应商')}</th>
                <th>${t('请求数')}</th>
                <th>${t('请求占比')}</th>
                <th>${t('Token消耗')}</th>
                <th>${t('缓存命中')}</th>
                <th>${t('积分')}</th>
                <th>${t('积分占比')}</th>
                <th>${t('平均Token/请求')}</th>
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
                <td>${t('合计')}</td>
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
        setHTML(container, `<div class="blora-table-wrap"><table class="blora-table"><thead><tr><th>${labelKey === 'user_name' ? t('成员') : labelKey === 'team_name' ? 'Team' : t('模型')}</th><th>${t('请求数')}</th><th>${t('占比')}</th><th>Token</th><th>${t('积分')}</th><th>${t('平均延迟')}</th></tr></thead><tbody>${rows.map(row => {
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
                <th>${t('客户端')}</th>
                <th style="text-align:right;">${t('请求数')}</th>
                <th style="text-align:right;">${t('占比')}</th>
                <th style="text-align:right;">Token</th>
                <th style="text-align:right;">Prompt</th>
                <th style="text-align:right;">Completion</th>
                <th style="text-align:right;">${t('缓存')}</th>
                <th style="text-align:right;">${t('积分')}</th>
                <th style="text-align:right;">${t('平均延迟')}</th>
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
                <th>${t('客户端')}</th>
                <th>${t('模型')}</th>
                <th style="text-align:right;">${t('请求数')}</th>
                <th style="text-align:right;">Token</th>
                <th style="text-align:right;">${t('积分')}</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map((r) => {
                const modelLabel = r.model_name || r.model_id || t('(未知)');
                return `<tr>
                  <td>${this._usageRequestSourceBadge(r.request_source)}</td>
                  <td>${window.ModelIcon?.modelDisplayHtml?.(r, String(modelLabel), { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(String(modelLabel))}</td>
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
