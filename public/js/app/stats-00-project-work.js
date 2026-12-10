// public/js/app/stats-00-project-work.js — extracted console statistics methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _ensureProjectWorkFilterBar() {
      if (this._projectWorkFilterBar) return this._projectWorkFilterBar;
      const host = document.getElementById('projectWorkFilterHost');
      if (!host || typeof window.PageFilterBar !== 'function') return null;

      const bar = new window.PageFilterBar({
        container: host,
        t: (k) => t(k),
        sticky: false,
        hashPrefix: '#projectWork',
        searchLabel: '搜索项目',
        searchPlaceholder: '搜索项目名称或工作区路径...',
        defaults: { q: '', days: '30', source: '', sort: 'recent', start: '', end: '' },
        labels: { days: '时间', source: '客户端', start: '开始日期', end: '结束日期' },
        quickChips: [
          { id: 'pw-7', key: 'days', value: '7', label: '最近 7 天', groupLabel: '时间' },
          { id: 'pw-30', key: 'days', value: '30', label: '最近 30 天', groupLabel: '时间' },
          { id: 'pw-90', key: 'days', value: '90', label: '最近 90 天', groupLabel: '时间' },
          { id: 'pw-custom', key: 'days', value: 'custom', label: '自定义', groupLabel: '时间' }
        ],
        sortOptions: [
          { value: 'recent', label: '最近活跃' },
          { value: 'tokens', label: 'Token 最多' },
          { value: 'requests', label: '请求最多' },
          { value: 'days', label: '活跃天数最多' }
        ],
        advancedFields: [
          {
            key: 'source',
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
        primaryExtraHtml: `<button type="button" class="blora-button" data-variant="ghost" data-size="sm" onclick="app.navigateTo('stats')">${t('返回总统计')}</button>`,
        onChange: (state, meta) => {
          if (state.days === 'custom' && meta?.source === 'chip') bar.advancedOpen = true;
          bar.refreshVisibility();
          if (meta?.source === 'search' || meta?.source === 'sort') {
            this._renderProjectWorkCards();
          } else {
            this.loadProjectWorkStats();
          }
        }
      });

      bar.mount();
      this._projectWorkFilterBar = bar;
      return bar;
    },

    _renderProjectWorkCards() {
      const projectsEl = document.getElementById('projectWorkProjects');
      if (!projectsEl || !Array.isArray(this._projectWorkRawProjects)) return;
      const st = this._projectWorkFilterBar?.getState?.() || {};
      const kw = (st.q || '').trim().toLowerCase();
      const sort = st.sort || 'recent';
      const fmt = (value) => Number(value || 0).toLocaleString();
      const fmtTok = (value) => { const n = Number(value || 0); return `<span title="${n.toLocaleString()}">${this._formatBigNumber(n)}</span>`; };
      const money = (value) => Number(value || 0).toFixed(2);
      const date = (value) => value ? CRTime.formatDate(value) : '-';

      let list = this._projectWorkRawProjects.filter(p => {
        if (!kw) return true;
        const name = this.projectDisplayName(p.workspace_path).toLowerCase();
        const path = String(p.workspace_path || '').toLowerCase();
        return name.includes(kw) || path.includes(kw);
      });

      if (sort === 'tokens') list = [...list].sort((a, b) => Number(b.tokens || 0) - Number(a.tokens || 0));
      else if (sort === 'requests') list = [...list].sort((a, b) => Number(b.requests || 0) - Number(a.requests || 0));
      else if (sort === 'days') list = [...list].sort((a, b) => Number(b.active_days || 0) - Number(a.active_days || 0));
      else list = [...list].sort((a, b) => new Date(b.last_activity || 0) - new Date(a.last_activity || 0));

      this._projectWorkFilterBar?.setResultCount(`${list.length} / ${this._projectWorkRawProjects.length} ${t('个项目')}`);
      if (!list.length) {
        setHTML(projectsEl, '<div class="project-work-empty"><strong>' + t('没有匹配的项目') + '</strong></div>');
        return;
      }
      setHTML(projectsEl, list.map((p) => `<article class="project-work-project-card"><div class="project-work-project-top"><div class="project-work-project-icon">${escapeHtml(this.projectProjectMark(p.workspace_path))}</div><div class="project-work-project-title"><h4>${escapeHtml(this.projectDisplayName(p.workspace_path))}</h4><button type="button" onclick="app.copyProjectPath(${JSON.stringify(p.workspace_path)})" title="${t('复制工作区路径')}">${escapeHtml(p.workspace_path)}</button></div></div><div class="project-work-project-metrics"><div><span>${t('请求')}</span><strong>${fmt(p.requests)}</strong></div><div><span>Token</span><strong>${fmtTok(p.tokens)}</strong></div><div><span>${t('活跃')}</span><strong>${fmt(p.active_days)}${t('天')}</strong></div><div><span>${t('最近')}</span><strong>${date(p.last_activity)}</strong></div></div><div class="project-work-project-footer"><span>${Object.keys(p.sources || {}).map(escapeHtml).join(' · ') || t('未标记客户端')}</span><span>${money(p.cost)}${t('积分')}</span></div></article>`).join(''));
    },

    async loadProjectWorkStats() {
      this._ensureProjectWorkFilterBar();
      const st = this._projectWorkFilterBar?.getState?.() || { days: '30', source: '', start: '', end: '' };
      const range = st.days || '30';
      const source = st.source || '';
      const statusEl = document.getElementById('projectWorkStatus');
      const summaryEl = document.getElementById('projectWorkSummary');
      const recentEl = document.getElementById('projectWorkRecent');
      const projectsEl = document.getElementById('projectWorkProjects');
      const seq = this._projectWorkLoadSeq = (this._projectWorkLoadSeq || 0) + 1;
      if (range === 'custom') {
        if (!st.start || !st.end || st.start > st.end) {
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
          params.set('start', st.start);
          params.set('end', st.end);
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
        this._projectWorkRawProjects = projects;
        const fmt = (value) => Number(value || 0).toLocaleString();
        const fmtTok = (value) => { const n = Number(value || 0); return `<span title="${n.toLocaleString()}">${this._formatBigNumber(n)}</span>`; };
        const date = (value) => value ? CRTime.formatDate(value) : '-';
        const status = summary.analysis_status || {};
        if (statusEl) statusEl.textContent = status.pending_requests ? `${t('后台还有')}${fmt(status.pending_requests)}${t('条记录待整理')}` : `${t('已同步 · 最近更新')}${date(status.last_scanned_at)}`;
          if (!projects.length) {
          const empty = '<div class="project-work-empty"><strong>' + t('还没有项目活动') + '</strong><span>' + t('当你的 Harness 请求包含工作区信息后，这里会自动形成项目工作记录。') + '</span></div>';
          [summaryEl, recentEl, projectsEl].forEach((el) => { if (el) setHTML(el, empty); });
          this._projectWorkFilterBar?.setResultCount('');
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
        this._renderProjectWorkCards();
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
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
