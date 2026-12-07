// public/js/app/stats-01-overview.js — extracted console statistics methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
        setHTML(document.getElementById('liveActivityMachines'), machines.slice(0, 8).map(machine => `<div class="live-activity-sess"><span class="live-activity-harness">${escapeHtml(machine.name || t('未命名机器'))}</span><span>${escapeHtml(machine.harness || '-')}</span><span>${escapeHtml(machine.last_session || '-')}</span><span class="live-activity-last">${machine.suspected_offline ? escapeHtml(t('疑似离线')) : escapeHtml(t('在线'))}</span></div>`).join(''));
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

      // 并发加载筛选选项（不阻塞主统计请求）
      if (!this._statsFiltersLoaded) {
        this._loadStatsFilters();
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
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
