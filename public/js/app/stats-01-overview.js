// public/js/app/stats-01-overview.js — extracted console statistics methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadStats() {
      // 概览 tab 不依赖 Chart.js：图表库延迟到首次切换到图表 tab 时再加载并渲染。
      this._ensureStatsFilterBar?.();

      // 并发加载筛选选项（不阻塞主统计请求）
      if (!this._statsFiltersLoaded) {
        this._loadStatsFilters();
      }

      const st = this._statsFilterBar?.getState?.() || { days: '30', model_id: '', provider_id: '', team_id: '', request_source: '', start: '', end: '' };
      const range = st.days || '30';
      const filterParams = [
        st.model_id && `model_id=${encodeURIComponent(st.model_id)}`,
        st.provider_id && `provider_id=${encodeURIComponent(st.provider_id)}`,
        st.team_id && `team_id=${encodeURIComponent(st.team_id)}`,
        st.request_source && `request_source=${encodeURIComponent(st.request_source)}`
      ].filter(Boolean).join('&');

      if (range === 'custom' && (!st.start || !st.end)) return;
      if (range === 'custom') {
        await this._fetchStats(`start=${st.start}&end=${st.end}${filterParams ? '&' + filterParams : ''}`);
      } else {
        await this._fetchStats(`days=${range}${filterParams ? '&' + filterParams : ''}`);
      }
      if (document.getElementById('statsTabMulti')?.style.display === 'block') {
        this._runWhenStatsChartReady(() => window.CrewRouterMultiDimension?.load('user'));
      }
      if (document.getElementById('statsTabLatency')?.style.display === 'block') {
        this._runWhenStatsChartReady(() => this.loadLatencyStats());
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
