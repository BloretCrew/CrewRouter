// public/js/app/model-library.js — 150 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _keyHasAiCapability(key) {
      const permissions = Array.isArray(key?.permissions) ? key.permissions : [];
      return ['gateway.chat', 'gateway.messages', 'gateway.responses', 'gateway.gemini']
        .some(permission => permissions.includes(permission));
    },

    // ==================== CrewRouter 模型库 ====================

    async loadModelLibrary() {
      setBloraState('modelLibraryContent', 'loading');
      try {
        const libraryRes = await fetch('/api/user/model-library');
        if (!libraryRes.ok) throw new Error(t('模型库接口异常'));
        const libraryData = await libraryRes.json();

        let currentModel = null;
        try {
          const currentModelRes = await fetch('/api/user/current-model');
          if (currentModelRes.ok) {
            const currentModelData = await currentModelRes.json();
            currentModel = currentModelData.currentModel;
          }
        } catch (e) {
          console.warn(t('加载当前模型失败:'), e);
        }

        // 存储原始数据用于筛选
        this._libraryData = libraryData;
        this._libraryCurrentModel = currentModel;

        // 加载用户的 API Keys 并渲染 Key 选择器
        await this._loadLibraryKeys();

        // 填充供应商筛选下拉框
        this._populateProviderFilter(libraryData);

        // 加载供应商标签（用于筛选下拉）
        try {
          const tagsRes = await fetch('/api/user/provider-tags');
          if (tagsRes.ok) this._providerTags = await tagsRes.json();
          else this._providerTags = [];
        } catch (_) { this._providerTags = []; }
        this._populateProviderTagFilter();
        this.loadTraceReports().catch(() => {});

        // 显示筛选控件
        const hasModels = libraryData.teams && libraryData.teams.some(t => t.providers && t.providers.length > 0);
        const filtersEl = document.getElementById('modelLibraryFilters');
        if (filtersEl) filtersEl.style.display = hasModels ? 'flex' : 'none';

        this.filterAndRenderModelLibrary();
        setBloraState('modelLibraryContent', 'success');
        this._updateLibraryHiddenButtons();
        this._updateLibraryBindingBar();
        this._initLibraryStickyBar();
        this._syncLibraryStickyControlsFromState();

        // 渲染供应商额度（失败不影响模型库主体）：先展示缓存，后台刷新最新
        await this.loadProviderQuota();
        this._startQuotaBackgroundRefresh();
      } catch (error) {
        console.error(t('加载模型库失败:'), error);
        setBloraState('modelLibraryContent', 'error');
        setHTML(document.getElementById('modelLibraryContent'), `<blora-empty class="model-library-empty" title="${escapeHtml(t('加载失败，请刷新重试'))}"></blora-empty>`);
        this._updateLibraryBindingBar();
        this._syncLibraryStickyVisibility(false);
      }
    },

    async loadTraceReports() {
      const box = document.getElementById('traceReportsBanner');
      if (!box) return;
      const res = await fetch('/api/user/trace-sessions?unviewed=1');
      if (!res.ok) return;
      const reports = await res.json();
      if (!reports.length) { box.style.display = 'none'; box.innerHTML = ''; return; }
      box.style.display = 'block';
      box.innerHTML = `<div class="trace-reports-title">${t('未查看的跟踪报告')}</div><div class="trace-reports-list">${reports.map(r => `<button class="trace-report-chip" onclick="app.openTraceReport('${escapeHtml(r.public_id)}')"><strong>${escapeHtml(r.public_id)}</strong><span>${escapeHtml(r.api_key_name || t('已删除 Key'))}</span><span>${Number(r.summary?.requests || 0)} 项请求</span></button>`).join('')}</div>`;
    },

    async openTraceReport(publicId) {
      const res = await fetch(`/api/user/trace-sessions/${encodeURIComponent(publicId)}`);
      if (!res.ok) return;
      const data = await res.json();
      const session = data.session || {};
      const events = data.events || [];
      const semanticsMeta = {
        primary: { label: '主对话', color: 'var(--muted-foreground)' },
        subagent: { label: '子代理', color: 'var(--primary)' },
        title: { label: '标题', color: 'var(--purple)' },
        compaction: { label: '压缩', color: 'var(--warning)' },
        retry: { label: '重试', color: 'var(--status-warn)' },
        plan: { label: '计划', color: 'var(--status-success)' },
        review: { label: '评审', color: 'var(--status-danger)' },
        heartbeat: { label: '心跳', color: 'var(--muted-foreground)' },
        other_automation: { label: '其他自动', color: 'var(--text-muted-soft)' },
        unknown: { label: '未知', color: 'var(--muted-foreground)' },
      };
      const renderSemantics = semantics => {
        const type = semantics?.type || 'unknown';
        const meta = semanticsMeta[type] || semanticsMeta.unknown;
        const reasonCodes = Array.isArray(semantics?.reason_codes) ? semantics.reason_codes : [];
        const title = reasonCodes.length ? ` title="${escapeHtml(reasonCodes.join(', '))}"` : '';
        return `<span class="badge"${title} style="color:${meta.color};border:1px solid ${meta.color};">${escapeHtml(meta.label)}</span>`;
      };
      const rows = events.map(e => `<tr><td>${escapeHtml(CRTime.formatTime(e.created_at))}</td><td>${escapeHtml(e.request_type || '-')}</td><td>${renderSemantics(e.semantics)}</td><td>${escapeHtml(e.model_id || '-')}</td><td>${e.ok ? t('成功') : t('失败')}</td><td title="${Number(e.tokens_used || 0).toLocaleString()}">${this._formatBigNumber(Number(e.tokens_used || 0))}</td><td>${e.latency_ms == null ? '-' : `${e.latency_ms} ms`}</td></tr>`).join('');
      const detail = document.createElement('div');
      detail.className = 'trace-report-modal lg-scope';
      detail.innerHTML = `${'<div class="trace-report-dialog"><div class="trace-report-dialog-head"><h3>' + t('跟踪报告')}${escapeHtml(session.public_id)}${'</h3><button class="blora-button" onclick="this.closest(\'.trace-report-modal\').remove()" data-variant="secondary" data-size="sm">' + t('关闭')}</button></div><p>请求${Number(session.summary?.requests || events.length)}${t('项 · 成功')}${Number(session.summary?.succeeded || 0)}${t('· 失败')}${Number(session.summary?.failed || 0)} · ${this._formatBigNumber(Number(session.summary?.tokens || 0))} tokens</p><div class="trace-report-actions"><a class="btn btn-secondary btn-sm" href="/api/user/trace-sessions/${encodeURIComponent(publicId)}/export?format=json">${t('下载 JSON')}</a><a class="btn btn-secondary btn-sm" href="/api/user/trace-sessions/${encodeURIComponent(publicId)}/export?format=csv">下载 CSV</a></div><div class="trace-report-table-wrap"><table><thead><tr><th>时间</th><th>类型</th><th>${t('语义')}</th><th>模型</th><th>状态</th><th>Tokens</th><th>延迟</th></tr></thead><tbody>${rows || '<tr><td colspan="7">暂无事件</td></tr>'}</tbody></table></div></div>`;
      document.body.appendChild(detail);
      detail.addEventListener('click', e => { if (e.target === detail) detail.remove(); });
      this.loadTraceReports().catch(() => {});
    },

    _populateProviderFilter(libraryData) {
      const providerSelect = document.getElementById('libraryProviderFilter');
      const stickyProviderSelect = document.getElementById('libraryStickyProviderFilter');
      const seriesSelect = document.getElementById('librarySeriesFilter');
      if (!libraryData.teams) return;

      const providers = new Set();
      const series = new Set(libraryData.available_series || []);

      libraryData.teams.forEach(team => {
        (team.providers || []).forEach(p => {
          // 默认不在筛选下拉中展示已隐藏供应商（显示已隐藏模式下仍包含）
          if (!this.libraryShowHidden && p.is_hidden) return;
          providers.add(p.provider_name);
          (p.models || []).forEach(m => {
            if (!this.libraryShowHidden && m.is_hidden) return;
            if (m.series) series.add(m.series);
          });
        });
      });

      // 填充供应商筛选器（主栏 + 悬浮栏）
      const optionsHtml = '<option value="all">' + t('全部供应商') + '</option>' +
        [...providers].sort().map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
      const keepValue = [...providers].includes(this.libraryProviderFilter) || this.libraryProviderFilter === 'all'
        ? this.libraryProviderFilter
        : 'all';
      this.libraryProviderFilter = keepValue;
      for (const select of [providerSelect, stickyProviderSelect]) {
        if (!select) continue;
        setHTML(select, this._mlOptionsFor(select, optionsHtml));
        select.value = keepValue;
      }

      // 填充系列筛选器（主栏 + 悬浮栏，优先用服务端 available_series）
      this._renderSeriesFilter(seriesSelect, series);
      this._renderSeriesFilter(document.getElementById('libraryStickySeriesFilter'), series);
    },

    // 悬浮栏用 blora-select，主栏仍是原生 select：按目标元素输出对应的选项标签
    _mlOptionsFor(select, html) {
      if (!select || select.tagName !== 'BLORA-SELECT') return html;
      return html.replace(/<option /g, '<blora-option ').replace(/<\/option>/g, '</blora-option>');
    },

    _populateProviderTagFilter() {
      const tags = this._providerTags || [];
      const prev = this.libraryProviderTagFilter;
      const optionsHtml = '<option value="all">' + t('全部标签') + '</option>' +
        tags.map(t => `<option value="tag:${t.id}">${escapeHtml(t.name)}</option>`).join('');
      const values = ['all', ...tags.map(t => `tag:${t.id}`)];
      const keepValue = values.includes(prev) ? prev : 'all';
      this.libraryProviderTagFilter = keepValue;
      for (const id of ['libraryProviderTagFilter', 'libraryStickyProviderTagFilter']) {
        const tagSelect = document.getElementById(id);
        if (!tagSelect) continue;
        setHTML(tagSelect, this._mlOptionsFor(tagSelect, optionsHtml));
        tagSelect.value = keepValue;
      }
    },

    // 根据 seriesSet 重建系列筛选下拉，保留当前选中值
    _renderSeriesFilter(seriesSelect, seriesSet) {
      if (!seriesSelect) return;
      const prev = this.librarySeriesFilter;
      setHTML(seriesSelect, this._mlOptionsFor(seriesSelect, '<option value="all">' + t('全部系列') + '</option>' +
        [...seriesSet].sort().map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')));
      if ([...seriesSet].includes(prev) || prev === 'all') {
        seriesSelect.value = prev;
      } else {
        seriesSelect.value = 'all';
      }
    },

    // 模型明细加载后，合并所有已加载供应商的系列，刷新系列筛选器
    _rebuildSeriesFilter() {
      const series = new Set(this._libraryData?.available_series || []);
      if (this._libraryData) {
        for (const team of this._libraryData.teams || []) {
          for (const p of team.providers || []) {
            if (p.models_loaded) {
              for (const m of p.models || []) {
                if (m.series) series.add(m.series);
              }
            }
          }
        }
      }
      this._renderSeriesFilter(document.getElementById('librarySeriesFilter'), series);
      this._renderSeriesFilter(document.getElementById('libraryStickySeriesFilter'), series);
    },

    _shouldUseLibraryGlobalSearch() {
      return !!(this.librarySearch || '').trim() ||
        this.librarySeriesFilter !== 'all' ||
        this.libraryTestFilter !== 'all';
    },

    _buildLibraryGlobalSearchParams(page = 1) {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('limit', '30');
      const q = (this.librarySearch || '').trim();
      if (q) params.set('q', q);
      if (this.libraryProviderFilter && this.libraryProviderFilter !== 'all') {
        params.set('provider', this.libraryProviderFilter);
      }
      if (this.librarySeriesFilter && this.librarySeriesFilter !== 'all') {
        params.set('series', this.librarySeriesFilter);
      }
      if (this.libraryTestFilter && this.libraryTestFilter !== 'all') {
        params.set('test', this.libraryTestFilter);
      }
      if (this.libraryProviderTagFilter && this.libraryProviderTagFilter !== 'all') {
        params.set('tag', this.libraryProviderTagFilter);
      }
      if (this.librarySort && this.librarySort !== 'default') {
        params.set('sort', this.librarySort);
      }
      if (this.libraryShowHidden) params.set('include_hidden', '1');
      return params;
    },

    async _runLibraryGlobalSearch(page = 1) {
      const seq = ++this._libraryGlobalSearchSeq;
      const container = document.getElementById('modelLibraryContent');
      const countEl = document.getElementById('modelLibraryCount');
      if (container && page === 1) {
        setHTML(container, '<div class="empty-state" style="padding:40px 20px;text-align:center;"><p style="color:var(--muted-foreground);margin:0;">' + t('搜索中...') + '</p></div>');
      }
      try {
        const res = await fetch(`/api/user/model-library/search?${this._buildLibraryGlobalSearchParams(page).toString()}`);
        if (!res.ok) throw new Error(t('搜索失败'));
        const data = await res.json();
        if (seq !== this._libraryGlobalSearchSeq) return; // 过期响应
        if (!this._shouldUseLibraryGlobalSearch()) return;

        this._libraryGlobalSearchMode = true;
        this._libraryGlobalSearchResults = data;
        this._renderLibraryGlobalSearchResults(data);
        if (countEl) {
          countEl.hidden = false;
          countEl.textContent = `${t('找到')}${data.pagination?.total ?? (data.models || []).length}${t('个模型')}`;
        }
      } catch (e) {
        if (seq !== this._libraryGlobalSearchSeq) return;
        console.warn(t('[模型库] 全局搜索失败:'), e);
        if (container) {
          setHTML(container, '<div class="empty-state" style="padding:40px 20px;text-align:center;"><p style="color:var(--destructive);margin:0;">' + t('搜索失败，请重试') + '</p></div>');
        }
      }
    },

    _renderLibraryGlobalSearchResults(data) {
      const container = document.getElementById('modelLibraryContent');
      if (!container) return;
      const models = data.models || [];
      const pagination = data.pagination || {};
      const currentModel = this._libraryCurrentModel;

      if (!models.length) {
        setHTML(container, `
          <div class="empty-state model-library-empty" style="padding:48px 20px;text-align:center;">
            <p style="font-size:15px;color:var(--muted-foreground);margin:0;">没有符合条件的模型</p>
            <p style="font-size:13px;color:var(--muted-foreground);margin:8px 0 0;opacity:0.7;">试试缩短关键词，或清空系列/测试筛选</p>
          </div>`);
        return;
      }

      // 按 Team 分组展示，仍是扁平搜索结果
      const teamMap = new Map();
      for (const model of models) {
        const tid = model.team_id;
        if (!teamMap.has(tid)) {
          teamMap.set(tid, {
            team_id: tid,
            team_name: model.team_name || 'Team',
            is_personal: model.is_personal,
            is_default: model.is_default,
            models: []
          });
        }
        teamMap.get(tid).models.push(model);
      }

      const groupsHtml = [...teamMap.values()].map(team => {
        const items = team.models.map(model => {
          const isDisabled = model.provider_enabled === false;
          return this._renderModelLibraryItem(model, team, currentModel, isDisabled, {
            subtitle: ''
          });
        }).join('');
        return `
          <div class="model-library-team model-search-team">
            <div class="model-library-team-header ml-starred-header">
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="blora-badge" data-variant="neutral">' + t('个人') + '</span>' : ''}
              ${team.is_default ? '<span class="blora-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
              <div style="flex:1;"></div>
              <span class="ml-provider-model-count">${team.models.length} 个结果</span>
            </div>
            <div class="model-library-list ml-model-search-list">${items}</div>
          </div>`;
      }).join('');

      let paginationHtml = '';
      if (pagination.total_pages > 1) {
        const page = pagination.page || 1;
        paginationHtml = `
          <div class="model-library-pagination" style="margin-top:12px;">
            <button class="model-library-page-btn" ${pagination.has_prev ? '' : 'disabled'}
              onclick="app.loadLibraryGlobalSearchPage(${page - 1})">上一页</button>
            <span class="model-library-page-summary">第 ${page} / ${pagination.total_pages} 页 · 共 ${pagination.total} 个</span>
            <button class="model-library-page-btn" ${pagination.has_next ? '' : 'disabled'}
              onclick="app.loadLibraryGlobalSearchPage(${page + 1})">下一页</button>
          </div>`;
      }

      setHTML(container, groupsHtml + paginationHtml);
    },

    loadLibraryGlobalSearchPage(page) {
      if (!this._shouldUseLibraryGlobalSearch()) return;
      this._runLibraryGlobalSearch(Math.max(1, parseInt(page, 10) || 1));
    },

    filterAndRenderModelLibrary() {
      if (!this._libraryData) return;
      if (this.libraryReorderMode && !this._canUseLibraryReorderMode()) {
        this.libraryReorderMode = false;
        this._updateLibraryReorderButtons();
      }

      // 模型级筛选：走服务端全局搜索（不再前端展开全部供应商）
      if (this._shouldUseLibraryGlobalSearch()) {
        this._runLibraryGlobalSearch(1);
        return;
      }

      this._libraryGlobalSearchMode = false;
      this._libraryGlobalSearchResults = null;

      const data = this._libraryData;
      const currentModel = this._libraryCurrentModel;
      const provider = this.libraryProviderFilter;
      const tagFilter = this.libraryProviderTagFilter;
      const sort = this.librarySort;
      const showHidden = this.libraryShowHidden;

      // 供应商筛选：若选定了具体供应商，则自动展开并加载该供应商的模型
      if (provider !== 'all') {
        this._ensureProviderModelsLoadedByName(provider);
      }

      // 过滤每个 team → provider（供应商层级，模型明细按需加载）
      const filtered = {
        ...data,
        starred_models: (data.starred_models || []).filter(m => {
          if (!showHidden && m.is_hidden) return false;
          if (provider !== 'all' && m.provider_name !== provider) return false;
          if (tagFilter !== 'all' && tagFilter.startsWith('tag:')) {
            const filterTagId = parseInt(tagFilter.replace('tag:', ''), 10);
            const tags = m.tags || [];
            if (tags.length && !tags.some(t => t.id === filterTagId)) return false;
          }
          return true;
        }),
        teams: (data.teams || []).map(team => ({
          ...team,
          providers: (team.providers || [])
            .filter(p => {
              if (!showHidden && p.is_hidden) return false;
              if (provider !== 'all' && p.provider_name !== provider) return false;
              if (tagFilter !== 'all' && tagFilter.startsWith('tag:')) {
                const filterTagId = parseInt(tagFilter.replace('tag:', ''));
                if (!(p.tags || []).some(t => t.id === filterTagId)) return false;
              }
              return true;
            })
            .map(p => ({
              ...p,
              models: p.models_loaded
                ? (p.models || []).filter(m => !(!showHidden && m.is_hidden))
                : []
            }))
        })).filter(t => t.providers && t.providers.length > 0)
      };

      // 排序（仅对已加载模型明细的供应商生效）
      if (sort !== 'default') {
        filtered.teams.forEach(team => {
          this._sortProviders(team.providers, sort, team.team_id);
          team.providers.forEach(p => {
            if (!p.models) return;
            if (sort === 'price_asc')
              p.models.sort((a, b) => (a.input_price_per_1k_tokens || 0) - (b.input_price_per_1k_tokens || 0));
            else if (sort === 'price_desc')
              p.models.sort((a, b) => (b.input_price_per_1k_tokens || 0) - (a.input_price_per_1k_tokens || 0));
            else if (sort === 'name_asc')
              p.models.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
            else if (sort === 'name_desc')
              p.models.sort((a, b) => (b.name || '').localeCompare(a.name || ''));
            else if (sort === 'test_latency_asc')
              this._sortTestModels(p.models, 'latency', 'asc');
            else if (sort === 'test_latency_desc')
              this._sortTestModels(p.models, 'latency', 'desc');
            else if (sort === 'test_tps_desc')
              this._sortTestModels(p.models, 'tps');
          });
        });
      }

      const countEl = document.getElementById('modelLibraryCount');
      if (countEl) {
        if (provider !== 'all' || tagFilter !== 'all') {
          let totalModels = 0;
          filtered.teams.forEach(t => t.providers.forEach(p => {
            totalModels += p.model_count ?? p.visible_model_count ?? (p.models?.length || 0);
          }));
          countEl.hidden = false;
          countEl.textContent = `${t('共')}${totalModels}${t('个模型（骨架统计）')}`;
        } else {
          countEl.hidden = true;
        }
      }

      const expandedState = this._captureLibraryExpandedState();
      this.renderModelLibrary(filtered, currentModel);
      this._restoreLibraryExpandedState(expandedState);
    },

    // 按供应商名称找到对应 provider 并触发加载（用于供应商筛选下拉框）
    _ensureProviderModelsLoadedByName(providerName) {
      if (!this._libraryData) return;
      for (const team of this._libraryData.teams || []) {
        for (const p of team.providers || []) {
          if (p.provider_name === providerName && (!p.models_loaded || p.models_query_key !== this._getProviderModelsQueryKey(team, p))) {
            const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(p.provider_id))}"]`);
            if (providerEl) {
              providerEl.classList.remove('collapsed');
              this._loadProviderModels(team, p, providerEl, { page: 1, force: true });
            }
          }
        }
      }
    },

    // 刷新当前已展开供应商的模型列表 DOM（筛选/排序变更后）
    _refreshExpandedProviderLists() {
      const expanded = document.querySelectorAll('.model-library-provider:not(.collapsed)');
      for (const providerEl of expanded) {
        const teamId = providerEl.getAttribute('data-team-id');
        const providerId = providerEl.getAttribute('data-provider-id');
        if (!teamId || !providerId) continue;
        const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
        const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
        if (provider && provider.models_loaded) {
          this._renderProviderModelsInto(providerEl, provider, team);
        }
      }
      // 星标区也要跟着刷新，否则「已绑定」状态停在旧模型上
      const starredEl = document.querySelector('#modelLibraryContent [data-starred-section]');
      if (starredEl && this._libraryData) {
        const wrap = document.createElement('div');
        setHTML(wrap, this._renderStarredModelsSection(this._libraryData.starred_models || [], this._libraryCurrentModel));
        const next = wrap.firstElementChild;
        if (next) starredEl.replaceWith(next);
      }
    },

    _sortTestModels(list, sortField, direction) {
      if (!list || list.length < 2) return;
      const ok = m => m && (m.test_ok === true || m.test_ok === 'true');
      list.sort((a, b) => {
        const aOk = ok(a), bOk = ok(b);
        if (!aOk && !bOk) return 0;
        if (!aOk) return 1;
        if (!bOk) return -1;
        let va, vb;
        if (sortField === 'latency') {
          va = a.test_latency_ms != null ? a.test_latency_ms : Infinity;
          vb = b.test_latency_ms != null ? b.test_latency_ms : Infinity;
          return direction === 'asc' ? va - vb : vb - va;
        }
        if (sortField === 'tps') {
          va = a.test_tokens_per_second != null ? a.test_tokens_per_second : 0;
          vb = b.test_tokens_per_second != null ? b.test_tokens_per_second : 0;
          return vb - va;
        }
        return 0;
      });
    },

    // 按模型维度对供应商排序
    _sortProviders(providers, sort, teamId) {
      if (!providers || providers.length < 2) return;
      if (sort === 'name_asc')
        providers.sort((a, b) => (a.provider_name || '').localeCompare(b.provider_name || ''));
      else if (sort === 'name_desc')
        providers.sort((a, b) => (b.provider_name || '').localeCompare(a.provider_name || ''));
      else if (sort === 'price_asc' || sort === 'price_desc') {
        const getMinPrice = p => {
          const orig = this._getOriginalProvider(p, teamId);
          if (!orig || !orig.models_loaded || !orig.models?.length) return Infinity;
          return Math.min(...orig.models.map(m => m.input_price_per_1k_tokens ?? Infinity));
        };
        providers.sort((a, b) => sort === 'price_asc' ? getMinPrice(a) - getMinPrice(b) : getMinPrice(b) - getMinPrice(a));
      } else if (sort === 'test_latency_asc' || sort === 'test_latency_desc' || sort === 'test_tps_desc') {
        const getMetric = p => {
          const orig = this._getOriginalProvider(p, teamId);
          if (!orig || !orig.models_loaded) return Infinity;
          const ok = orig.models.filter(m => m.test_ok === true);
          if (!ok.length) return Infinity;
          return sort === 'test_tps_desc'
            ? Math.max(...ok.map(m => m.test_tokens_per_second ?? 0))
            : Math.min(...ok.map(m => m.test_latency_ms ?? Infinity));
        };
        providers.sort((a, b) => {
          const aM = getMetric(a), bM = getMetric(b);
          if (aM === Infinity && bM === Infinity) return 0;
          if (aM === Infinity) return 1;
          if (bM === Infinity) return -1;
          return sort === 'test_latency_asc' ? aM - bM : sort === 'test_latency_desc' ? bM - aM : bM - aM;
        });
      }
    },

    _getOriginalProvider(filteredProvider, teamId) {
      if (!this._libraryData || !filteredProvider) return null;
      const team = (this._libraryData.teams || []).find(t => String(t.team_id) === String(teamId));
      return team?.providers?.find(p => String(p.provider_id) === String(filteredProvider.provider_id)) || null;
    },

    _canUseLibraryReorderMode() {
      return !this.librarySearch &&
        this.libraryProviderFilter === 'all' &&
        this.librarySeriesFilter === 'all' &&
        this.libraryTestFilter === 'all' &&
        this.librarySort === 'default';
    },

    _ensureLibraryReorderControls() {
      // 排序/隐藏控件已放入「更多」菜单（console.html），此处仅同步状态
      const sortSelect = document.getElementById('librarySort');
      const defaultOption = sortSelect?.querySelector('blora-option[value="default"]');
      if (defaultOption) defaultOption.textContent = t('默认 / 自定义排序');
      this._updateLibraryHiddenButtons();
      this._updateLibraryReorderButtons();
    },

    toggleLibraryMoreDropdown(event) {
      event?.stopPropagation();
      document.querySelector('#libraryMoreDropdown blora-dropdown')?.toggle?.();
    },

    closeLibraryMoreDropdown() {
      document.querySelector('#libraryMoreDropdown blora-dropdown')?.close?.();
    },

    toggleLibraryMoreFilters() {
      const panel = document.getElementById('libraryAdvancedFilters');
      const stickyPanel = document.getElementById('libraryStickyAdvancedFilters');
      // 以主面板当前状态为准（若缺失则看悬浮栏）
      const currentlyOpen = panel
        ? panel.style.display !== 'none'
        : (stickyPanel?.classList.contains('is-open') || stickyPanel?.style.display === 'flex');
      this._setLibraryMoreFiltersOpen(!currentlyOpen);
    },

    _setLibraryMoreFiltersOpen(open) {
      const shouldOpen = !!open;
      const panel = document.getElementById('libraryAdvancedFilters');
      const stickyPanel = document.getElementById('libraryStickyAdvancedFilters');
      if (panel) panel.style.display = shouldOpen ? 'flex' : 'none';
      if (stickyPanel) {
        stickyPanel.style.display = shouldOpen ? 'flex' : 'none';
        stickyPanel.classList.toggle('is-open', shouldOpen);
        stickyPanel.setAttribute('aria-hidden', shouldOpen ? 'false' : 'true');
      }
      for (const id of ['libraryMoreFiltersBtn', 'libraryStickyMoreFiltersBtn']) {
        const btn = document.getElementById(id);
        if (!btn) continue;
        const highlight = shouldOpen || this._hasLibraryAdvancedFiltersActive();
        btn.setAttribute('aria-pressed', highlight ? 'true' : 'false');

        this._setLibraryMoreFiltersLabel(btn, shouldOpen ? t('收起筛选') : t('更多筛选'));
        btn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
      }
    },

    _hasLibraryAdvancedFiltersActive() {
      return (this.librarySeriesFilter && this.librarySeriesFilter !== 'all')
        || (this.libraryTestFilter && this.libraryTestFilter !== 'all')
        || (this.libraryProviderTagFilter && this.libraryProviderTagFilter !== 'all')
        || (this.librarySort && this.librarySort !== 'default');
    },

    _updateLibraryMoreFiltersButtons() {
      const open = document.getElementById('libraryAdvancedFilters')?.style.display !== 'none'
        || document.getElementById('libraryStickyAdvancedFilters')?.classList.contains('is-open');
      for (const id of ['libraryMoreFiltersBtn', 'libraryStickyMoreFiltersBtn']) {
        const btn = document.getElementById(id);
        if (!btn) continue;
        const highlight = open || this._hasLibraryAdvancedFiltersActive();
        // Blora 按钮没有自定义高亮 class：用 aria-pressed + variant 表达筛选生效态
        btn.setAttribute('aria-pressed', highlight ? 'true' : 'false');

        if (!open) this._setLibraryMoreFiltersLabel(btn, t('更多筛选'));
      }
    },

    _countLibraryHidden() {
      let providers = 0;
      let models = 0;
      for (const team of this._libraryData?.teams || []) {
        for (const p of team.providers || []) {
          if (p.is_hidden) providers++;
          if (p.hidden_model_count != null) models += p.hidden_model_count;
          else if (p.models_loaded) models += (p.models || []).filter(m => m.is_hidden).length;
        }
      }
      return { providers, models, total: providers + models };
    },

    _updateLibraryHiddenButtons() {
      // 「更多」菜单为 blora-dropdown，标签随状态整体重绘
      this._renderLibraryHeaderMoreMenu();
    },

    toggleLibraryShowHidden() {
      this.libraryShowHidden = !this.libraryShowHidden;
      this._updateLibraryHiddenButtons();
      // 切换后已加载供应商的查询键变化，需要强制重载模型列表
      for (const team of this._libraryData?.teams || []) {
        for (const p of team.providers || []) {
          if (p.models_loaded) {
            p.models_loaded = false;
            p.models_query_key = null;
          }
        }
      }
      this.filterAndRenderModelLibrary();
    },

    async clearLibraryHidden() {
      if (!await confirm(t('确定清除全部隐藏偏好吗？已隐藏的供应商和模型将全部恢复显示。'))) return;
      try {
        const res = await fetch('/api/user/model-library/hidden?scope=all', { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('清除失败'));
        this.libraryShowHidden = false;
        await this.loadModelLibrary();
        this.showToast(t('已清除全部隐藏偏好'), 'success');
      } catch (e) {
        this.showToast(e.message || t('清除失败'), 'error');
      }
    },

    async _setLibraryHidden(scope, payload) {
      const res = await fetch('/api/user/model-library/hidden', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, ...payload })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t('操作失败'));
      return data;
    },

    async hideLibraryProvider(teamId, providerId, hidden = true) {
      if (this._librarySavingHidden) return;
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      if (!provider) return;

      const prevHidden = !!provider.is_hidden;
      provider.is_hidden = !!hidden;
      this._librarySavingHidden = true;
      this.filterAndRenderModelLibrary();
      this._updateLibraryHiddenButtons();
      try {
        await this._setLibraryHidden('provider', { teamId, providerId, hidden: !!hidden });
        this.showToast(hidden ? `${t('已隐藏供应商「')}${provider.provider_name}」` : `${t('已显示供应商「')}${provider.provider_name}」`, 'success');
      } catch (e) {
        provider.is_hidden = prevHidden;
        this.filterAndRenderModelLibrary();
        this._updateLibraryHiddenButtons();
        this.showToast(e.message || t('操作失败'), 'error');
      } finally {
        this._librarySavingHidden = false;
      }
    },

    async hideLibraryModel(teamId, providerId, modelId, hidden = true) {
      if (this._librarySavingHidden) return;

      // 全局搜索结果中的模型可能尚未进入树状缓存
      let team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      let provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      let model = provider?.models?.find(m => String(m.model_id || m.id) === String(modelId));
      if (!model && this._libraryGlobalSearchResults?.models) {
        model = this._libraryGlobalSearchResults.models.find(m => String(m.model_id || m.id) === String(modelId));
      }
      // 树状缓存未命中时，直接调接口（搜索结果场景）
      if (!provider || !model) {
        this._librarySavingHidden = true;
        try {
          await this._setLibraryHidden('model', { teamId, providerId, modelId, hidden: !!hidden });
          const name = model?.name || modelId;
          this.showToast(hidden ? `${t('已隐藏模型「')}${name}」` : `${t('已显示模型「')}${name}」`, 'success');
          this.filterAndRenderModelLibrary();
          this._updateLibraryHiddenButtons();
        } catch (e) {
          this.showToast(e.message || t('操作失败'), 'error');
        } finally {
          this._librarySavingHidden = false;
        }
        return;
      }

      const prevHidden = !!model.is_hidden;
      const prevHiddenCount = provider.hidden_model_count || 0;
      const prevVisibleCount = provider.visible_model_count != null
        ? provider.visible_model_count
        : Math.max((provider.model_count || 0) - prevHiddenCount, 0);

      model.is_hidden = !!hidden;
      if (hidden && !prevHidden) {
        provider.hidden_model_count = prevHiddenCount + 1;
        provider.visible_model_count = Math.max(prevVisibleCount - 1, 0);
      } else if (!hidden && prevHidden) {
        provider.hidden_model_count = Math.max(prevHiddenCount - 1, 0);
        provider.visible_model_count = prevVisibleCount + 1;
      }

      this._librarySavingHidden = true;
      this.filterAndRenderModelLibrary();
      this._updateLibraryHiddenButtons();
      try {
        await this._setLibraryHidden('model', { teamId, providerId, modelId, hidden: !!hidden });
        this.showToast(hidden ? `${t('已隐藏模型「')}${model.name}」` : `${t('已显示模型「')}${model.name}」`, 'success');
      } catch (e) {
        model.is_hidden = prevHidden;
        provider.hidden_model_count = prevHiddenCount;
        provider.visible_model_count = prevVisibleCount;
        this.filterAndRenderModelLibrary();
        this._updateLibraryHiddenButtons();
        this.showToast(e.message || t('操作失败'), 'error');
      } finally {
        this._librarySavingHidden = false;
      }
    },

    _starredModelKey(teamId, providerId, modelId) {
      return `${teamId}::${providerId}::${modelId}`;
    },

    _applyLibraryStarState(teamId, providerId, modelId, starred, snapshot = null) {
      const match = (m) => String(m.model_id || m.id) === String(modelId)
        && String(m.provider_id || m.provider || providerId) === String(providerId)
        && String(m.team_id || teamId) === String(teamId);

      for (const team of this._libraryData?.teams || []) {
        if (String(team.team_id) !== String(teamId)) continue;
        for (const provider of team.providers || []) {
          if (String(provider.provider_id) !== String(providerId)) continue;
          for (const m of provider.models || []) {
            if (String(m.model_id || m.id) === String(modelId)) m.is_starred = !!starred;
          }
        }
      }

      if (this._libraryGlobalSearchResults?.models) {
        for (const m of this._libraryGlobalSearchResults.models) {
          if (match(m) || String(m.model_id || m.id) === String(modelId)) {
            if (String(m.team_id || teamId) === String(teamId)) m.is_starred = !!starred;
          }
        }
      }

      if (!this._libraryData) return;
      const list = Array.isArray(this._libraryData.starred_models) ? this._libraryData.starred_models : [];
      const key = this._starredModelKey(teamId, providerId, modelId);
      const next = list.filter(m => this._starredModelKey(m.team_id, m.provider_id || m.provider, m.model_id || m.id) !== key);
      if (starred) {
        const src = snapshot || list.find(m => this._starredModelKey(m.team_id, m.provider_id || m.provider, m.model_id || m.id) === key) || {};
        next.unshift({
          ...src,
          model_id: src.model_id || modelId,
          team_id: src.team_id || teamId,
          provider_id: src.provider_id || src.provider || providerId,
          is_starred: true
        });
      }
      this._libraryData.starred_models = next;
    },

    async toggleLibraryStar(teamId, providerId, modelId, starred) {
      if (this._librarySavingStar) return;
      const wantStar = !!starred;

      let snapshot = null;
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      const cached = provider?.models?.find(m => String(m.model_id || m.id) === String(modelId));
      const searched = this._libraryGlobalSearchResults?.models?.find(m =>
        String(m.model_id || m.id) === String(modelId)
        && String(m.team_id || teamId) === String(teamId)
      );
      const existingStar = (this._libraryData?.starred_models || []).find(m =>
        this._starredModelKey(m.team_id, m.provider_id || m.provider, m.model_id || m.id)
        === this._starredModelKey(teamId, providerId, modelId)
      );
      snapshot = cached || searched || existingStar || null;

      this._applyLibraryStarState(teamId, providerId, modelId, wantStar, snapshot ? {
        ...snapshot,
        team_id: teamId,
        team_name: snapshot.team_name || team?.team_name,
        provider_id: providerId,
        provider_name: snapshot.provider_name || provider?.provider_name
      } : {
        model_id: modelId,
        name: modelId,
        team_id: teamId,
        team_name: team?.team_name,
        provider_id: providerId,
        provider_name: provider?.provider_name
      });

      this._librarySavingStar = true;
      this.filterAndRenderModelLibrary();
      try {
        const res = await fetch('/api/user/model-library/star', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ teamId, providerId, modelId, starred: wantStar })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('操作失败'));
        const name = snapshot?.name || modelId;
        this.showToast(wantStar ? `${t('已星标「')}${name}」` : `${t('已取消星标「')}${name}」`, 'success');
      } catch (e) {
        this._applyLibraryStarState(teamId, providerId, modelId, !wantStar, snapshot);
        this.filterAndRenderModelLibrary();
        this.showToast(e.message || t('操作失败'), 'error');
      } finally {
        this._librarySavingStar = false;
      }
    },

    _renderStarredModelsSection(starredModels, currentModel) {
      if (!starredModels || !starredModels.length) return '';
      const items = starredModels.map(model => {
        const team = {
          team_id: model.team_id,
          team_name: model.team_name,
          is_personal: model.is_personal
        };
        const isDisabled = model.provider_enabled === false;
        const subtitle = model.team_name ? `<span>${escapeHtml(model.team_name)}</span>` : '';
        return this._renderModelLibraryItem(model, team, currentModel, isDisabled, { subtitle });
      }).join('');

      return `
        <div class="model-library-team model-library-starred" data-starred-section="1">
          <div class="model-library-team-header ml-starred-header" onclick="this.parentElement.classList.toggle('collapsed')">
            <span class="ml-collapse-icon" data-icon="chevron-down" aria-hidden="true"></span>
            <span class="ml-model-star-heading-icon" data-icon="star" aria-hidden="true"></span>
            <h3>${t('已收藏')}</h3>
            <span class="blora-badge" data-variant="neutral">${starredModels.length}</span>
            <span class="ml-header-spacer"></span>
            <span class="ml-provider-model-count">${starredModels.length} 个模型</span>
          </div>
          <div class="model-library-list ml-model-search-list">${items}</div>
        </div>`;
    },

    _updateLibraryReorderButtons() {
      this._renderLibraryHeaderMoreMenu();
      const toolbar = document.getElementById('libraryReorderToolbar');
      if (toolbar) toolbar.style.display = this.libraryReorderMode ? 'flex' : 'none';
      this._setLibraryReorderToolbarBusy(!!this._librarySavingOrder || !!this._libraryApplyingTestOrder);
    },

    _setLibraryReorderToolbarBusy(busy) {
      const toolbar = document.getElementById('libraryReorderToolbar');
      if (!toolbar) return;
      toolbar.querySelectorAll('button').forEach(btn => {
        btn.disabled = !!busy;
      });
    },

    toggleLibraryReorderMode() {
      if (!this.libraryReorderMode && !this._canUseLibraryReorderMode()) {
        this.showToast(t('请先清空搜索和筛选，并选择“默认 / 自定义排序”后再调整排序'), 'error');
        return;
      }
      this.libraryReorderMode = !this.libraryReorderMode;
      this._updateLibraryReorderButtons();
      this.filterAndRenderModelLibrary();
    },

    async applyLibraryOrderByTest(sort = 'test_latency_asc') {
      if (!this.libraryReorderMode) {
        this.showToast(t('请先进入排序模式'), 'error');
        return;
      }
      if (!this._canUseLibraryReorderMode()) {
        this.showToast(t('请先清空搜索和筛选，并选择“默认 / 自定义排序”'), 'error');
        return;
      }
      if (this._librarySavingOrder || this._libraryApplyingTestOrder) return;

      const sortLabels = {
        test_latency_asc: t('测试延迟（快→慢）'),
        test_latency_desc: t('测试延迟（慢→快）'),
        test_tps_desc: t('测试吞吐（高→低）')
      };
      if (!sortLabels[sort]) {
        this.showToast(t('无效的排序方式'), 'error');
        return;
      }

      const confirmed = await confirm(
        `${t('将按「')}${sortLabels[sort]}${t('」重写当前账号的模型库自定义排序：\\n')}` +
        `${t('• 各 Team 内供应商顺序\\n')}` +
        `${t('• 各供应商内模型顺序\\n\\n')}` +
        `${t('通过测试的优先，未测试/失败靠后。是否继续？')}`
      );
      if (!confirmed) return;

      this._libraryApplyingTestOrder = true;
      this._librarySavingOrder = true;
      this._setLibraryReorderToolbarBusy(true);
      try {
        const res = await fetch('/api/user/model-library/order/by-test', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sort })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('按测试结果排序失败'));

        const expandedState = this._captureLibraryExpandedState();
        await this.loadModelLibrary();
        // loadModelLibrary 会重绘，需保持排序模式并恢复展开状态
        this.libraryReorderMode = true;
        this._updateLibraryReorderButtons();
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(expandedState);

        const modelN = data.models ?? 0;
        const providerN = data.providers ?? 0;
        this.showToast(`${t('已按')}${sortLabels[sort]}${t('排序（')}${providerN}${t('个供应商，')}${modelN}${t('个模型）')}`, 'success');
      } catch (e) {
        this.showToast(e.message || t('按测试结果排序失败'), 'error');
      } finally {
        this._libraryApplyingTestOrder = false;
        this._librarySavingOrder = false;
        this._setLibraryReorderToolbarBusy(false);
      }
    },

    _captureLibraryExpandedState() {
      return {
        collapsedTeams: new Set([...document.querySelectorAll('.model-library-team.collapsed')].map(el => String(el.getAttribute('data-team-id')))),
        expandedProviders: new Set([...document.querySelectorAll('.model-library-provider:not(.collapsed)')].map(el => `${el.getAttribute('data-team-id')}::${el.getAttribute('data-provider-id')}`))
      };
    },

    _restoreLibraryExpandedState(state) {
      if (!state) return;
      document.querySelectorAll('.model-library-team').forEach(el => {
        if (state.collapsedTeams?.has(String(el.getAttribute('data-team-id')))) el.classList.add('collapsed');
      });
      document.querySelectorAll('.model-library-provider').forEach(el => {
        const key = `${el.getAttribute('data-team-id')}::${el.getAttribute('data-provider-id')}`;
        if (!state.expandedProviders?.has(key)) return;
        el.classList.remove('collapsed');
        const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(el.getAttribute('data-team-id')));
        const provider = team?.providers?.find(p => String(p.provider_id) === String(el.getAttribute('data-provider-id')));
        // 未加载（或加载中/上次失败）也要走渲染函数：它会对未加载供应商触发按需加载，
        // 否则重建后卡片停留在「点击展开以加载模型」，必须折叠再展开才能出内容
        if (team && provider) this._renderProviderModelsInto(el, provider, team);
      });
    },

    _renderLibraryMoveControls(type, id1, id2) {
      if (!this.libraryReorderMode) return '';
      const draggableAttr = `draggable="true" data-drag-type="${type}"`;
      const handle = this._libIcon('line.3.horizontal', 14);
      const label = escapeHtml(t('拖拽调整顺序'));
      if (type === 'team') {
        return `<span class="library-drag-handle" ${draggableAttr} data-team-id="${escapeHtml(String(id1))}" title="${label}" onclick="event.stopPropagation()">${handle}</span>`;
      }
      if (type === 'provider') {
        return `<span class="library-drag-handle" ${draggableAttr} data-team-id="${escapeHtml(String(id1))}" data-provider-id="${escapeHtml(String(id2))}" title="${label}" onclick="event.stopPropagation()">${handle}</span>`;
      }
      if (type === 'model') {
        return `<span class="library-drag-handle" ${draggableAttr} data-team-id="${escapeHtml(String(id1))}" data-provider-id="${escapeHtml(String(id2))}" title="${label}" onclick="event.stopPropagation()">${handle}</span>`;
      }
      return '';
    },

    _moveArrayItem(list, index, direction) {
      const targetIndex = index + direction;
      if (!Array.isArray(list) || index < 0 || targetIndex < 0 || targetIndex >= list.length) return false;
      const [item] = list.splice(index, 1);
      list.splice(targetIndex, 0, item);
      return true;
    },

    async _saveLibraryOrder(scope, payload) {
      const res = await fetch('/api/user/model-library/order', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, ...payload })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t('保存排序失败'));
      return data;
    },

    async moveLibraryTeam(teamId, direction) {
      if (!this._canUseLibraryReorderMode() || this._librarySavingOrder) return;
      const teams = this._libraryData?.teams || [];
      const index = teams.findIndex(t => String(t.team_id) === String(teamId));
      const state = this._captureLibraryExpandedState();
      if (!this._moveArrayItem(teams, index, direction)) return;
      this._librarySavingOrder = true;
      this.filterAndRenderModelLibrary();
      this._restoreLibraryExpandedState(state);
      try {
        await this._saveLibraryOrder('team', { orderedIds: teams.map(t => t.team_id) });
      } catch (e) {
        this._moveArrayItem(teams, index + direction, -direction);
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(state);
        this.showToast(e.message || t('保存排序失败'), 'error');
      } finally {
        this._librarySavingOrder = false;
      }
    },

    async moveLibraryProvider(teamId, providerId, direction) {
      if (!this._canUseLibraryReorderMode() || this._librarySavingOrder) return;
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const providers = team?.providers || [];
      const index = providers.findIndex(p => String(p.provider_id) === String(providerId));
      const state = this._captureLibraryExpandedState();
      if (!this._moveArrayItem(providers, index, direction)) return;
      this._librarySavingOrder = true;
      this.filterAndRenderModelLibrary();
      this._restoreLibraryExpandedState(state);
      try {
        await this._saveLibraryOrder('provider', { teamId, orderedIds: providers.map(p => p.provider_id) });
      } catch (e) {
        this._moveArrayItem(providers, index + direction, -direction);
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(state);
        this.showToast(e.message || t('保存排序失败'), 'error');
      } finally {
        this._librarySavingOrder = false;
      }
    },

    async moveLibraryModel(teamId, providerId, modelId, direction) {
      if (!this._canUseLibraryReorderMode() || this._librarySavingOrder) return;
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      const models = provider?.models || [];
      if (provider?.pagination && provider.pagination.total > models.length) {
        this.showToast(t('分页加载时暂不支持调整模型顺序'), 'error');
        return;
      }
      const index = models.findIndex(m => String(m.model_id) === String(modelId));
      const state = this._captureLibraryExpandedState();
      if (!this._moveArrayItem(models, index, direction)) return;
      this._librarySavingOrder = true;
      this.filterAndRenderModelLibrary();
      this._restoreLibraryExpandedState(state);
      try {
        await this._saveLibraryOrder('model', { teamId, providerId, orderedIds: models.map(m => m.model_id) });
      } catch (e) {
        this._moveArrayItem(models, index + direction, -direction);
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(state);
        this.showToast(e.message || t('保存排序失败'), 'error');
      } finally {
        this._librarySavingOrder = false;
      }
    },

    _initLibraryDragDrop() {
      if (this._libraryDragInited) return;
      this._libraryDragInited = true;
      const container = document.getElementById('modelLibraryContent');
      if (!container) return;

      container.addEventListener('dragstart', (e) => {
        const handle = e.target.closest('.library-drag-handle');
        if (!handle || !this.libraryReorderMode) { e.preventDefault(); return; }
        const type = handle.getAttribute('data-drag-type');
        const teamId = handle.getAttribute('data-team-id');
        const providerId = handle.getAttribute('data-provider-id');
        this._dragData = { type, teamId, providerId };

        // 让被拖动项高亮
        const item = type === 'team'
          ? handle.closest('.model-library-team')
          : type === 'provider'
            ? handle.closest('.model-library-provider')
            : handle.closest('.model-library-item');
        if (item) item.classList.add('library-dragging');
        e.dataTransfer.effectAllowed = 'move';
      });

      container.addEventListener('dragover', (e) => {
        if (!this._dragData || this._librarySavingOrder) return;
        const target = e.target.closest('.model-library-team, .model-library-provider, .model-library-item');
        if (!target || target.classList.contains('library-dragging')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        // 清除其他高亮
        container.querySelectorAll('.library-drag-over').forEach(el => el.classList.remove('library-drag-over'));
        target.classList.add('library-drag-over');
      });

      container.addEventListener('drop', (e) => {
        e.preventDefault();
        if (!this._dragData || !this._canUseLibraryReorderMode() || this._librarySavingOrder) return;
        container.querySelectorAll('.library-drag-over').forEach(el => el.classList.remove('library-drag-over'));

        const target = e.target.closest('.model-library-team, .model-library-provider, .model-library-item');
        const src = document.querySelector('.library-dragging');
        if (!target || !src || target === src) return;

        const type = this._dragData.type;
        const { teamId, providerId } = this._dragData;
        const state = this._captureLibraryExpandedState();

        let list;
        let getKey;
        let scope;
        let payload;

        if (type === 'team') {
          list = this._libraryData?.teams;
          getKey = item => String(item.team_id);
          scope = 'team';
          payload = { orderedIds: null };
        } else if (type === 'provider') {
          const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
          list = team?.providers;
          getKey = item => String(item.provider_id);
          scope = 'provider';
          payload = { teamId };
        } else if (type === 'model') {
          const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
          const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
          list = provider?.models;
          if (provider?.pagination && provider.pagination.total > (provider.models || []).length) {
            this.showToast(t('分页加载时暂不支持调整模型顺序'), 'error');
            this._cleanupDragDrop();
            return;
          }
          getKey = item => String(item.model_id);
          scope = 'model';
          payload = { teamId, providerId };
        } else {
          this._cleanupDragDrop();
          return;
        }

        if (!Array.isArray(list)) { this._cleanupDragDrop(); return; }

        // 确定源索引和目标索引
        const srcKey = src.getAttribute('data-' + (type === 'team' ? 'team-id' : type === 'provider' ? 'provider-id' : type === 'model' ? 'model-id' : ''));
        const tgtKey = type === 'team' ? target.getAttribute('data-team-id')
          : type === 'provider' ? target.getAttribute('data-provider-id')
          : target.getAttribute('data-model-id');

        const fromIdx = list.findIndex(item => getKey(item) === srcKey);
        let toIdx = list.findIndex(item => getKey(item) === tgtKey);
        if (fromIdx < 0 || toIdx < 0) { this._cleanupDragDrop(); return; }

        // 判断 drop 到目标的上方还是下方
        const rect = target.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (e.clientY > mid) toIdx++;

        if (fromIdx === toIdx || fromIdx === toIdx - 1) { this._cleanupDragDrop(); return; }

        // 执行移动
        const [item] = list.splice(fromIdx, 1);
        const insertAt = fromIdx < toIdx ? toIdx - 1 : toIdx;
        list.splice(insertAt, 0, item);
        payload.orderedIds = list.map(getKey);

        this._librarySavingOrder = true;
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(state);

        this._saveLibraryOrder(scope, payload)
          .then(() => { /* 成功，不弹 toast */ })
          .catch(e => {
            // 回滚
            const [lost] = list.splice(insertAt, 1);
            const rollbackIdx = list.findIndex(item => getKey(item) === srcKey);
            list.splice(rollbackIdx >= 0 ? rollbackIdx : fromIdx, 0, lost);
            this.filterAndRenderModelLibrary();
            this._restoreLibraryExpandedState(state);
            this.showToast(e.message || t('保存排序失败'), 'error');
          })
          .finally(() => { this._librarySavingOrder = false; });
      });

      container.addEventListener('dragend', () => this._cleanupDragDrop());
    },

    _cleanupDragDrop() {
      this._dragData = null;
      document.querySelectorAll('.library-dragging, .library-drag-over').forEach(el => {
        el.classList.remove('library-dragging', 'library-drag-over');
      });
    },

    async resetLibraryOrder() {
      if (!await confirm(t('确定恢复模型库默认排序吗？这会清除当前账号的 Team、供应商和模型自定义排序。'))) return;
      try {
        const res = await fetch('/api/user/model-library/order?scope=all', { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('重置排序失败'));
        this.libraryReorderMode = false;
        this._updateLibraryReorderButtons();
        await this.loadModelLibrary();
        this.showToast(t('已恢复默认排序'), 'success');
      } catch (e) {
        this.showToast(e.message || t('重置排序失败'), 'error');
      }
    },

    async loadProviderQuota() {
      setBloraState('providerQuotaGrid', 'loading');
      const grid = document.getElementById('providerQuotaGrid');
      if (grid && !(this._providerQuotaLoadedOnce)) {
        setHTML(grid, '<div class="model-quota-loading library-inline-loading" role="status"><span class="blora-spinner" data-size="sm" aria-hidden="true"></span><span>' + t('正在加载供应商额度缓存...') + '</span></div>');
      }
      const section = document.getElementById('providerQuotaSection');
      if (section && !(this._providerQuotaLoadedOnce)) section.style.display = 'block';
      try {
        const quotaRes = await fetch('/api/user/providers/quota');
        if (!quotaRes.ok) throw new Error(`${t('额度接口异常 (')}${quotaRes.status})`);
        const quotaData = await quotaRes.json();
        this._providerQuotaLoadedOnce = true;
        this.renderProviderQuota(quotaData.providers || []);
        setBloraState('providerQuotaGrid', (quotaData.providers || []).length ? 'success' : 'empty');
      } catch (e) {
        setBloraState('providerQuotaGrid', 'error');
        console.warn(t('加载供应商额度失败:'), e);
      }
    },

    _setQuotaRefreshLoading(loading) {
      const button = document.getElementById('providerQuotaRefreshBtn');
      if (!button) return;
      button.classList.toggle('is-loading', loading);
      if (loading) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
      button.disabled = loading;
      const label = loading ? t('正在刷新供应商额度，请稍候...') : t('刷新额度');
      button.setAttribute('aria-label', label);
      button.title = label;
    },

    async refreshProviderQuota() {
      if (this._quotaRefreshPromise) return this._quotaRefreshPromise;
      this._setQuotaRefreshLoading(true);
      const section = document.getElementById('providerQuotaSection');
      if (section) section.style.display = 'block';
      try {
        const quotaRes = await fetch('/api/user/providers/quota/refresh', { method: 'POST' });
        if (!quotaRes.ok) throw new Error(`${t('额度接口异常 (')}${quotaRes.status})`);
        const quotaData = await quotaRes.json();
        this._providerQuotaLoadedOnce = true;
        this.renderProviderQuota(quotaData.providers || []);
        setBloraState('providerQuotaGrid', (quotaData.providers || []).length ? 'success' : 'empty');
      } catch (e) {
        console.warn(t('刷新供应商额度失败:'), e);
      } finally {
        this._setQuotaRefreshLoading(false);
      }
    },

    _startQuotaBackgroundRefresh() {
      if (this._quotaRefreshPromise) return this._quotaRefreshPromise;
      if (!document.getElementById('providerQuotaGrid')) return null;
      this._setQuotaRefreshLoading(true);
      this._quotaRefreshPromise = fetch('/api/user/providers/quota/refresh', { method: 'POST' })
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status));
          const data = await res.json();
          this._providerQuotaLoadedOnce = true;
          this.renderProviderQuota(data.providers || []);
        })
        .catch((e) => { console.warn(t('后台刷新供应商额度失败:'), e); })
        .finally(() => {
          this._setQuotaRefreshLoading(false);
          this._quotaRefreshPromise = null;
        });
      return this._quotaRefreshPromise;
    },

    formatQuotaResetTime(resetAt) {
      if (!resetAt) return '';
      const target = new Date(resetAt);
      if (Number.isNaN(target.getTime())) return `${t('重置于')}${resetAt}`;
      const diff = target.getTime() - Date.now();
      if (diff <= 0) return t('即将重置');
      const minutes = Math.floor(diff / 60000);
      const days = Math.floor(minutes / 1440);
      const hours = Math.floor((minutes % 1440) / 60);
      const restMinutes = minutes % 60;
      if (days > 0) return `${days}${t('天')}${hours}${t('小时后重置')}`;
      if (hours > 0) return `${hours}${t('小时')}${restMinutes}${t('分钟后重置')}`;
      return `${Math.max(1, restMinutes)}${t('分钟后重置')}`;
    },

    renderProviderQuota(providers) {
      const section = document.getElementById('providerQuotaSection');
      const grid = document.getElementById('providerQuotaGrid');
      if (!section || !grid) return;

      if (!providers.length) {
        section.style.display = 'none';
        return;
      }

      const usageBadge = (pct) => {
        const variant = pct >= 90 ? 'danger' : pct >= 70 ? 'warning' : 'success';
        return `<span>${t('已用')} ${pct}%</span>`;
      };
      const progressBar = (pct, label) => `<progress class="model-quota-progress" max="100" value="${Math.max(0, Math.min(100, Number(pct) || 0))}" aria-label="${escapeHtml(label)}"></progress>`;

      section.style.display = 'block';
      setHTML(grid, providers.map(p => {
        const providerId = escapeHtml(String(p.id ?? p.provider_id ?? ''));
        const historyLink = `<button type="button" class="ml-model-quota-name quota-history-title" data-quota-provider="${providerId}" aria-label="${escapeHtml(t('查看额度历史：{name}', { name: p.name }))}">${escapeHtml(p.name)}</button>`;
        const latest = p.latest_valid_quota || p.last_valid_quota || p.latest_valid?.quota;
        const lastValidAt = p.last_valid_at || p.latest_valid?.observed_at || p.observed_at;
        const quota = latest || p.quota;
        const failed = !!p.error || ['failed', 'error'].includes(p.status);
        const stateHtml = `<div class="ml-model-quota-updated">${failed ? t('最近查询失败，保留上次有效值') : p.status === 'stale' ? t('已过期') : p.status === 'partial' ? t('部分成功') : ''}${lastValidAt ? ' · ' + t('最后有效观测') + ' ' + escapeHtml(this._formatQuotaCheckedAt(lastValidAt)) : ''}</div>`;
        if (failed && !quota) {
          return `
            <article class="ml-model-quota-card error">
              <div class="ml-model-quota-header">
                ${historyLink}
                <span>${t('查询失败')}</span>
              </div>
              ${historyLink}
            </article>`;
        }

        const q = quota || {};
        const keyEntries = Array.isArray(p.keys) ? p.keys.filter(k => k && (k.ok || k.error || k.quota)) : [];
        const agg = p.aggregated || q.aggregated || null;
        const total = parseFloat(q.total) || 0;
        const used = parseFloat(q.used) || 0;
        const periods = Array.isArray(q.periods) ? q.periods : [];
        const rawPercent = q.currentPercent ?? periods.find(period => period.key === 'current_period')?.percent;
        const currentPercent = rawPercent == null || rawPercent === '' ? NaN : Number(rawPercent);
        const pct = Number.isFinite(currentPercent)
          ? Math.round(currentPercent)
          : (total > 0 && q.used != null ? Math.round(used / total * 100) : null);

        const credits = q.credits || {};
        const resetCredits = q.rateLimitResetCredits?.available_count;
        const creditsHtml = (credits.hasCredits || credits.unlimited || credits.balance !== undefined || resetCredits !== undefined) ? `
          <div class="model-quota-credits">
            <span>Credits：${escapeHtml(credits.unlimited ? t('无限') : String(credits.balance ?? '0'))}</span>
            ${resetCredits !== undefined ? `${'<span>' + t('可手动重置：')}${escapeHtml(String(resetCredits))}${t('次')}</span>` : ''}
          </div>` : '';

        const periodHtml = periods.length ? `
          <div class="model-quota-periods">
            ${periods.map(period => {
              const periodPct = period.percent == null || period.percent === '' ? null : Math.max(0, Math.min(100, Number(period.percent)));
              const periodLabel = period.label || period.key || t('额度');
              const resetTitle = period.resetsAt ? CRTime.formatTime(period.resetsAt) : '';
              const periodRange = period.startsAt || period.resetsAt
                ? `${period.startsAt ? this.formatQuotaResetTime(period.startsAt) : ''}${period.startsAt && period.resetsAt ? t(' 至 ') : ''}${period.resetsAt ? this.formatQuotaResetTime(period.resetsAt) : t('未知')}`
                : '';
              return `
                <div class="model-quota-period">
                  <div class="ml-model-quota-period-header">
                    <span>${escapeHtml(periodLabel)}</span>
                    ${periodPct == null ? t('未知') : usageBadge(periodPct)}
                  </div>
                  ${periodPct == null ? '' : progressBar(periodPct, periodLabel)}
                  ${periodRange ? `<div class="model-quota-period-reset" title="${escapeHtml(resetTitle)}">${t('周期：')}${escapeHtml(periodRange)}</div>` : ''}
                </div>`;
            }).join('')}
          </div>` : `
          <div class="model-quota-period">
            <div class="ml-model-quota-period-header">
              <span>${t('额度')}</span>
              ${pct == null ? `<span>${t('未知')}</span>` : usageBadge(Math.min(pct, 100))}
            </div>
            ${pct == null ? '' : progressBar(pct, t('额度'))}
          </div>`;

        // 多 Key 供应商：逐 Key 分块展示；balance 单位优先用服务端聚合值
        const keysHtml = keyEntries.length > 1 ? `
          <div class="model-quota-keys">
            ${keyEntries.map(key => {
              const kq = key.quota || {};
              const kTotal = parseFloat(kq.total) || 0;
              const kUsed = parseFloat(kq.used) || 0;
              const kPct = kTotal > 0 && kq.used != null ? Math.min(100, Math.round(kUsed / kTotal * 100)) : null;
              const keyLabel = key.label || key.masked_key || `${t('Key')} ${key.index + 1}`;
              if (!key.ok && !key.quota) {
                return `
                  <div class="model-quota-key" style="opacity:0.75;">
                    <div class="ml-model-quota-period-header">
                      <span><code style="font-size:11px;">${escapeHtml(keyLabel)}</code></span>
                      <span>${t('查询失败')}</span>
                    </div>
                    ${key.error ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;" title="${escapeHtml(key.error)}">${escapeHtml(key.error.length > 60 ? key.error.slice(0, 60) + '…' : key.error)}</div>` : ''}
                  </div>`;
              }
              const kRaw = kq.currentPercent ?? kPct;
              const kCurrent = kRaw == null || kRaw === '' ? null : Number(kRaw);
              return `
                <div class="model-quota-key">
                  <div class="ml-model-quota-period-header">
                    <span><code style="font-size:11px;">${escapeHtml(keyLabel)}</code></span>
                    ${!key.ok ? `<span>${t('最近查询失败，保留上次有效值')}</span>` : ''}${kCurrent == null ? t('未知') : usageBadge(Math.max(0, Math.min(100, kCurrent)))}
                  </div>
                  ${kCurrent == null ? '' : progressBar(Math.max(0, Math.min(100, kCurrent)), keyLabel)}
                  ${kTotal > 0 ? `<div style="font-size:11px;color:var(--muted-foreground);">${escapeHtml(String(kq.remaining ?? t('未知')))} / ${escapeHtml(String(kTotal))}</div>` : ''}
                </div>`;
            }).join('')}
          </div>` : '';

        return `
          <article class="ml-model-quota-card">
            <div class="ml-model-quota-header">
              ${historyLink}
              ${q.planName ? `<span class="ml-model-quota-plan">${escapeHtml(q.planName)}</span>` : ''}
              ${keyEntries.length > 1 ? `<span class="ml-model-quota-plan">${t('共')} ${keyEntries.length} ${t('个 Key')}</span>` : ''}
            </div>
            ${periods.length ? periodHtml : `
            <div class="ml-model-quota-numbers">
              <span class="ml-model-quota-remaining">${escapeHtml(String((agg || q).remaining ?? t('未知')))}</span>
              <span class="ml-model-quota-total">/ ${escapeHtml(String((agg || q).total ?? t('未知')))}</span>
            </div>
            ${periodHtml}`}
            ${keysHtml}
            ${creditsHtml}
            ${stateHtml}

          </article>`;
      }).join(''));
      grid.querySelectorAll('[data-quota-provider]').forEach(button => button.addEventListener('click', () => {
        window.CrewRouterQuotaStats?.open('user', button.dataset.quotaProvider);
      }));
      window.CrewRouterQuotaStats?.refresh('user');
    },

    _formatQuotaCheckedAt(value) {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return String(value);
      return d.toLocaleString('zh-CN', { hour12: false });
    },

    renderModelLibrary(libraryData, currentModel) {
      const container = document.getElementById('modelLibraryContent');

      // 无 API Key 时优先引导创建（仍展示模型列表时在绑定栏提示）
      const noKeys = !this._libraryKeys || this._libraryKeys.length === 0;
      // Key 全部被关闭时，引导动作是去启用而不是去创建
      const keyCtaHtml = noKeys
        ? `<button type="button" onclick="app.navigateTo('apiKeys')">${this._libraryNoAiKeys ? t('去配置 AI 权限') : this._libraryAllKeysClosed ? t('去启用 API Key') : t('创建 API Key')}</button>`
        : '';

      const starredModels = libraryData.starred_models || [];
      const starredHtml = this._renderStarredModelsSection(starredModels, currentModel);

      // 检查是否有 Team
      if ((!libraryData.teams || libraryData.teams.length === 0) && !starredModels.length) {
        setHTML(container, `
          <div class="model-library-empty">
            <blora-empty title="${escapeHtml(t('暂无可用模型'))}" description="${escapeHtml(t('请联系管理员添加模型或加入 Team，也可添加自己的供应商'))}"></blora-empty>
            <div class="model-library-empty-actions">
              ${keyCtaHtml}
              <button type="button" onclick="app.showAddProviderModal()">${t('添加供应商')}</button>
              <button type="button" onclick="app.navigateTo('myUpstream')">${t('管理我的上游')}</button>
            </div>
          </div>
        `);
        return;
      }

      // 检查是否有模型
      const hasModels = (libraryData.teams || []).some(t => t.providers && t.providers.length > 0);
      if (!hasModels && !starredModels.length) {
        setHTML(container, `
          <div class="model-library-empty">
            <blora-empty title="${escapeHtml(t('暂无可用模型'))}" description="${escapeHtml(t('可调整筛选，或添加自己的上游供应商导入模型'))}"></blora-empty>
            <div class="model-library-empty-actions">
              ${keyCtaHtml}
              <button type="button" onclick="app.showAddProviderModal()">${t('添加供应商')}</button>
            </div>
          </div>
        `);
        return;
      }

      // 渲染 Team/Provider/Model 层级结构
      // 默认折叠所有供应商，模型明细在展开供应商时按需加载
      setHTML(container, starredHtml + (libraryData.teams || []).map((team, teamIndex) => {
        if (!team.providers || team.providers.length === 0) {
          return '';
        }

        return `
          <div class="model-library-team" data-team-index="${teamIndex}" data-team-id="${escapeHtml(String(team.team_id))}">
            <div class="model-library-team-header" onclick="app.toggleTeam(${teamIndex})">
              <span class="ml-collapse-icon" data-icon="chevron-down" aria-hidden="true"></span>
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="blora-badge" data-variant="neutral">' + t('个人') + '</span>' : ''}
              ${team.is_default ? '<span class="blora-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
              ${this._renderLibraryMoveControls('team', team.team_id)}
              <span class="ml-header-spacer"></span>
              ${this._renderLibraryMoreMenu([
                {
                  label: t('测试全部'),
                  icon: 'test',
                  onClick: `app.testTeamModels('${this._jsString(team.team_id)}')`
                }
              ], { variant: 'secondary' })}
            </div>

            <div class="model-library-team-content">
            ${team.providers.map((provider, providerIndex) => {
              const isProviderDisabled = provider.provider_enabled === false;
              const isProviderHidden = !!provider.is_hidden;
              const providerKey = `${team.team_id}::${provider.provider_id}`;
              const hasModels = provider.models_loaded && provider.models && provider.models.length > 0;
              const displayCount = this.libraryShowHidden
                ? (provider.model_count != null ? provider.model_count : (provider.models ? provider.models.length : 0))
                : (provider.visible_model_count != null ? provider.visible_model_count
                  : (provider.model_count != null
                    ? Math.max((provider.model_count || 0) - (provider.hidden_model_count || 0), 0)
                    : (provider.models ? provider.models.length : 0)));
              const providerMoreItems = [
                {
                  label: t('测试'),
                  icon: 'test',
                  onClick: `app.testProviderModels('${this._jsString(team.team_id)}', '${this._jsString(provider.provider_id)}')`
                },
                {
                  label: isProviderHidden ? t('取消隐藏') : t('隐藏此供应商'),
                  icon: isProviderHidden ? 'eye' : 'eye-off',
                  onClick: `app.hideLibraryProvider('${this._jsString(team.team_id)}', '${this._jsString(provider.provider_id)}', ${isProviderHidden ? 'false' : 'true'})`
                }
              ];
              return `
              <div class="model-library-provider ${isProviderDisabled ? 'provider-disabled' : ''} ${isProviderHidden ? 'provider-hidden' : ''}" data-provider-index="${teamIndex}-${providerIndex}" data-team-id="${escapeHtml(String(team.team_id))}" data-provider-id="${escapeHtml(String(provider.provider_id))}" style="${isProviderDisabled ? 'position:relative;' : ''}">
                ${isProviderDisabled ? '<div class="provider-disabled-overlay"></div>' : ''}
                <div class="model-library-provider-header" onclick="app.toggleProvider(${teamIndex}, ${providerIndex})">
                  <div class="model-library-provider-title">
                    <span class="ml-collapse-icon" data-icon="chevron-down" aria-hidden="true"></span>
                    ${this._mlClass(renderProviderNameTag(provider.provider_name, { tag: false }))}
                    ${this._renderLibraryTestSummaryTag(provider)}
                    ${(provider.tags || []).map(t =>
                      `<span class="blora-tag" data-variant="info">${escapeHtml(t.name)}</span>`
                    ).join('')}
                    ${this._renderLibraryMoveControls('provider', team.team_id, provider.provider_id)}
                    ${isProviderDisabled ? '<span class="blora-tag" data-variant="danger">' + t('已禁用') + '</span>' : ''}
                    ${isProviderHidden ? '<span class="blora-tag" data-variant="neutral">' + t('已隐藏') + '</span>' : ''}
                  </div>
                  <div class="model-library-provider-actions">
                    ${this._providerHasFailures(provider) ? `<span class="ml-provider-fail-text">${t('失败')}</span>` : ''}
                    <span class="lib-ping" data-provider-id="${escapeHtml(String(provider.provider_id))}"></span>
                    <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" data-icon="radio-tower" title="${t('检测连通性')}" aria-label="${t('检测连通性')}" onclick="event.stopPropagation();app.pingLibraryProvider('${this._jsString(provider.provider_id)}')"></button>
                    ${this._renderLibraryMoreMenu(providerMoreItems)}
                    <span class="ml-provider-model-count">${displayCount} 个模型</span>
                  </div>
                </div>
                <div class="model-library-list">
                    ${hasModels
                      ? `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">
                          <span class="placeholder-text">${provider.models.length} 个模型</span>
                        </div>`
                      : `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">
                          <span class="placeholder-text">${provider.models_loaded ? t('该供应商下暂无模型') : t('加载中…')}</span>
                        </div>`}
                </div>
              </div>
            `;}).join('')}
            </div>
          </div>
        `;
      }).join(''));
      // data-icon 按钮（测速等）在动态渲染后补上 Blora 图标
      window.bloraHydrateIcons?.(container);
      // page2-step2b：供应商默认展开，进页即加载模型卡片
      this._expandLibraryProvidersInitial(container);
    },

    async _expandLibraryProvidersInitial(container) {
      if (!container) return;
      const providerEls = Array.from(container.querySelectorAll('.model-library-provider:not(.collapsed)'));
      await Promise.all(providerEls.map(async (providerEl) => {
        const teamId = providerEl.getAttribute('data-team-id');
        const providerId = providerEl.getAttribute('data-provider-id');
        const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
        if (!team || !provider) return;
        if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
          await this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        } else {
          this._renderProviderModelsInto(providerEl, provider, team);
        }
      }));
    },

    // 渲染单个模型库条目（供 renderModelLibrary 与按需加载复用）
    // Key 选择器沿用原 Blora 样式；控制台模型库走下面的原生版本
    _renderKeyPickerModelItem(model, team, currentModel, isProviderDisabled, options = {}) {
      if (!model) return '';
      const isOwner = !!(team?.is_personal && this.user && model.created_by === this.user.id);
      const modelId = model.model_id || model.id;
      if (modelId == null || modelId === '') return '';
      const isKeyPicker = options.mode === 'keyPicker';
      let queueIndex = -1;
      let inQueue = false;
      if (isKeyPicker && this._keyModelPicker) {
        const assigned = this._keyModelPicker.assignedModelIds;
        if (assigned && typeof assigned.has === 'function') {
          inQueue = assigned.has(String(modelId));
        }
        if (Array.isArray(this._keyModelPicker.queue)) {
          queueIndex = this._keyModelPicker.queue.findIndex(m => String(m?.id) === String(modelId));
          if (queueIndex >= 0) inQueue = true;
        }
      }
      const isCurrent = (currentModel && String(currentModel.id) === String(modelId)) || inQueue;
      const modelMult = parseFloat(model.model_multiplier || 1.0);
      const isModelHidden = !!model.is_hidden;
      const isStarred = !!model.is_starred;
      const providerId = model.provider_id || model.provider || '';
      const teamId = team?.team_id || model.team_id || '';
      const onClick = options.onClick || `app.selectModel('${this._jsString(modelId)}')`;
      const providerTagHtml = options.showProvider === false
        ? ''
        : renderProviderNameTag(model.provider_name || model.provider, { tag: true });
      const subtitleHtml = options.subtitle || '';

      const testOk = model.test_ok;
      const testLatency = model.test_latency_ms;
      const testTps = model.test_tokens_per_second;
      const testTestedAt = model.test_tested_at;

      const testTpsText = this._formatTestTps(testTps);

      let testBadgeHtml = '';
      if (testOk === true) {
        const tpsText = testTpsText ? ` · ${testTpsText} t/s` : '';
        testBadgeHtml = `<span class="blora-badge model-test-badge pass" data-variant="success" data-tested-at="${escapeHtml(testTestedAt || '')}">${testLatency}ms${tpsText}</span>`;
      } else if (testOk === false) {
        testBadgeHtml = `<span class="blora-badge model-test-badge fail" data-variant="danger" data-tested-at="${escapeHtml(testTestedAt || '')}">${t('失败')}</span>`;
      }

      const modelMoreItems = isKeyPicker ? [] : [
        { label: t('模型归因'), icon: 'test', onClick: `app.openModelTrace('${this._jsString(modelId)}')` },
        {
          label: t('测试'),
          icon: 'test',
          onClick: `app.testModel('${this._jsString(modelId)}')`
        },
        {
          label: isStarred ? t('取消星标') : t('星标此模型'),
          icon: isStarred ? 'star' : 'star-off',
          onClick: `app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})`
        },
        {
          label: isModelHidden ? t('取消隐藏') : t('隐藏此模型'),
          icon: isModelHidden ? 'eye' : 'eye-off',
          onClick: `app.hideLibraryModel('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isModelHidden ? 'false' : 'true'})`
        },
        ...(isOwner ? [
          { type: 'divider' },
          {
            label: t('编辑'),
            onClick: `app.showEditModelModal('${this._jsString(modelId)}')`
          },
          {
            label: t('发布'),
            onClick: `app.publishModel('${this._jsString(modelId)}')`
          },
          {
            label: t('删除'),
            className: 'danger',
            onClick: `app.deleteUserModel('${this._jsString(modelId)}')`
          }
        ] : [])
      ];

      return `
      <div class="model-library-item ${isCurrent ? 'selected' : ''} ${isProviderDisabled ? 'model-disabled' : ''} ${isModelHidden ? 'model-hidden' : ''} ${isStarred ? 'model-starred' : ''}" data-variant="hover" data-model-id="${escapeHtml(modelId)}" data-team-id="${escapeHtml(teamId)}" data-provider-id="${escapeHtml(providerId)}" ${isProviderDisabled ? '' : `onclick="${onClick}"`}>
        <div class="model-library-item-info">
          <div class="model-library-item-name">
            ${isKeyPicker ? '' : `<button type="button" class="blora-button model-star-btn ${isStarred ? 'starred' : ''}" data-variant="ghost" data-size="icon" title="${isStarred ? t('取消星标') : t('星标此模型')}" aria-label="${isStarred ? t('取消星标') : t('星标此模型')}" aria-pressed="${isStarred ? 'true' : 'false'}" onclick="event.stopPropagation();app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})">${this._libIcon(isStarred ? 'star.fill' : 'star', 14)}</button>`}
            ${safeHttpUrl(model.series_icon_url) ? `<img class="ml-model-series-icon" src="${escapeHtml(safeHttpUrl(model.series_icon_url))}" alt="" onerror="this.remove()">` : ''}
            <span>${escapeHtml(model.name)}</span>
            <div class="model-item-badges">
              ${testBadgeHtml}
              ${providerTagHtml}
              ${subtitleHtml}
              ${model.series ? `<span class="blora-badge" data-variant="neutral">${escapeHtml(model.series)}</span>` : ''}
              ${isOwner ? '<span class="blora-badge" data-variant="info">' + t('我的') + '</span>' : ''}
              ${isModelHidden ? '<span class="blora-badge" data-variant="neutral">' + t('已隐藏') + '</span>' : ''}
            </div>
          </div>
          ${model.description ? `<div class="model-library-item-desc">${escapeHtml(model.description)}</div>` : ''}
          <div class="model-library-item-price">
            <span class="model-price-item">
              <span class="model-price-label">倍率</span>
              <span class="model-price-value">×${modelMult.toFixed(2)}</span>
            </span>
          </div>
          ${isKeyPicker ? '' : `<div class="trace-latest" data-trace-latest="${escapeHtml(modelId)}"></div>`}
          ${this._renderModelUptimeSlot(modelId, model.name)}
        </div>
        <div class="model-library-item-actions">
          ${isKeyPicker ? '' : this._renderLibraryMoveControls('model', team.team_id, providerId)}
          ${isProviderDisabled
            ? '<button type="button" class="blora-button model-action-disabled" data-variant="secondary" data-size="sm" disabled>' + t('供应商已禁用') + '</button>'
            : isKeyPicker
              ? (queueIndex >= 0
                ? `<span class="blora-tag model-action-bound" data-variant="primary" title="${t('再次点击可移出队列')}">${t('队列 #')}${queueIndex + 1}</span>`
                : '<button type="button" class="blora-button model-action-primary" data-variant="secondary" data-size="sm">' + t('加入队列') + '</button>')
            : `
              ${isOwner
                ? ''
                : isCurrent
                  ? '<button type="button" class="blora-button model-action-bound" data-variant="secondary" data-size="sm" disabled>' + t('已绑定') + '</button>'
                  : '<button type="button" class="blora-button model-action-primary" data-variant="primary" data-size="sm">' + t('绑定') + '</button>'}
            `}
          ${isKeyPicker ? '' : this._renderLibraryMoreMenu(modelMoreItems)}
        </div>
      </div>
      `;
    },

    _renderModelLibraryItem(model, team, currentModel, isProviderDisabled, options = {}) {
      if (options.mode === 'keyPicker') return this._renderKeyPickerModelItem(model, team, currentModel, isProviderDisabled, options);
      if (!model) return '';
      const isOwner = !!(team?.is_personal && this.user && model.created_by === this.user.id);
      const modelId = model.model_id || model.id;
      if (modelId == null || modelId === '') return '';
      const isKeyPicker = options.mode === 'keyPicker';
      let queueIndex = -1;
      let inQueue = false;
      if (isKeyPicker && this._keyModelPicker) {
        const assigned = this._keyModelPicker.assignedModelIds;
        if (assigned && typeof assigned.has === 'function') {
          inQueue = assigned.has(String(modelId));
        }
        if (Array.isArray(this._keyModelPicker.queue)) {
          queueIndex = this._keyModelPicker.queue.findIndex(m => String(m?.id) === String(modelId));
          if (queueIndex >= 0) inQueue = true;
        }
      }
      const isCurrent = (currentModel && String(currentModel.id) === String(modelId)) || inQueue;
      const modelMult = parseFloat(model.model_multiplier || 1.0);
      const isModelHidden = !!model.is_hidden;
      const isStarred = !!model.is_starred;
      const providerId = model.provider_id || model.provider || '';
      const teamId = team?.team_id || model.team_id || '';
      const onClick = options.onClick || `app.selectModel('${this._jsString(modelId)}')`;
      const providerTagHtml = options.showProvider === false
        ? ''
        : this._mlClass(renderProviderNameTag(model.provider_name || model.provider, { tag: true }));
      const subtitleHtml = options.subtitle || '';

      const testOk = model.test_ok;
      const testLatency = model.test_latency_ms;
      const testTps = model.test_tokens_per_second;
      const testTestedAt = model.test_tested_at;

      const testTpsText = this._formatTestTps(testTps);

      let testBadgeHtml = '';
      if (testOk === true) {
        const tpsText = testTpsText ? ` · ${testTpsText} t/s` : '';
        testBadgeHtml = `<span class="blora-tag ml-model-test-badge pass" data-variant="neutral" data-tested-at="${escapeHtml(testTestedAt || '')}">${testLatency}ms${tpsText}</span>`;
      } else if (testOk === false) {
        testBadgeHtml = `<span class="blora-tag ml-model-test-badge fail" data-variant="danger" data-tested-at="${escapeHtml(testTestedAt || '')}">${t('失败')}</span>`;
      }

      const modelMoreItems = isKeyPicker ? [] : [
        ...(isProviderDisabled ? [] : [isCurrent ? { label: t('已绑定'), disabled: true } : { label: t('绑定到当前 Key'), onClick }]),
        { label: t('模型归因'), icon: 'test', onClick: `app.openModelTrace('${this._jsString(modelId)}')` },
        {
          label: t('测试'),
          icon: 'test',
          onClick: `app.testModel('${this._jsString(modelId)}')`
        },
        {
          label: isStarred ? t('取消星标') : t('星标此模型'),
          icon: isStarred ? 'star' : 'star-off',
          onClick: `app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})`
        },
        {
          label: isModelHidden ? t('取消隐藏') : t('隐藏此模型'),
          icon: isModelHidden ? 'eye' : 'eye-off',
          onClick: `app.hideLibraryModel('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isModelHidden ? 'false' : 'true'})`
        },
        ...(isOwner ? [
          { type: 'divider' },
          {
            label: t('编辑'),
            onClick: `app.showEditModelModal('${this._jsString(modelId)}')`
          },
          {
            label: t('发布'),
            onClick: `app.publishModel('${this._jsString(modelId)}')`
          },
          {
            label: t('删除'),
            className: 'danger',
            onClick: `app.deleteUserModel('${this._jsString(modelId)}')`
          }
        ] : [])
      ];

      return `
      <div class="model-library-item ${isCurrent ? 'selected' : ''} ${isProviderDisabled ? 'model-disabled' : ''} ${isModelHidden ? 'model-hidden' : ''} ${isStarred ? 'model-starred' : ''}" data-model-id="${escapeHtml(modelId)}" data-team-id="${escapeHtml(teamId)}" data-provider-id="${escapeHtml(providerId)}" data-variant="hover" ${isProviderDisabled ? '' : `onclick="${onClick}"`}>
        <div class="model-library-item-info">
          <div class="model-library-item-name">
            ${isKeyPicker ? '' : `<button type="button" class="blora-button ml-model-star-btn ${isStarred ? 'starred' : ''}" data-variant="ghost" data-size="icon" title="${isStarred ? t('取消星标') : t('星标此模型')}" aria-label="${isStarred ? t('取消星标') : t('星标此模型')}" aria-pressed="${isStarred ? 'true' : 'false'}" onclick="event.stopPropagation();app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})" data-icon="star"></button>`}
            ${safeHttpUrl(model.series_icon_url) ? `<img class="ml-model-series-icon" src="${escapeHtml(safeHttpUrl(model.series_icon_url))}" alt="" onerror="this.remove()">` : ''}
            <span class="ml-model-name">${escapeHtml(model.name || model.id || '')}</span>
          </div>
          <div class="ml-model-item-badges">
            ${testBadgeHtml}
            ${providerTagHtml ? `<span class="blora-tag" data-variant="neutral">${providerTagHtml}</span>` : ''}
            ${subtitleHtml ? `<span class="blora-tag" data-variant="neutral">${subtitleHtml}</span>` : ''}
            ${model.series && model.series !== (model.provider_name || model.provider) ? `<span class="blora-tag" data-variant="neutral">${escapeHtml(model.series)}</span>` : ''}
            ${isOwner ? '<span class="blora-tag" data-variant="neutral">' + t('我的') + '</span>' : ''}
            ${isModelHidden ? '<span class="blora-tag" data-variant="warning">' + t('已隐藏') + '</span>' : ''}
          </div>
          ${model.description ? `<div class="model-library-item-desc">${escapeHtml(model.description)}</div>` : ''}
          <div class="model-library-item-price">
            <span class="ml-model-price-item">
              <span class="ml-model-price-label">倍率</span>
              <span class="ml-model-price-value">×${modelMult.toFixed(2)}</span>
            </span>
          </div>
          ${isKeyPicker ? '' : `<div class="ml-trace-latest" data-trace-latest="${escapeHtml(modelId)}"></div>`}
          ${this._renderLibraryUptime(modelId, model.name, null, { compact: true })}
        </div>
        <div class="model-library-item-actions">
          ${isKeyPicker ? '' : this._renderLibraryMoveControls('model', team.team_id, providerId)}
          ${isProviderDisabled
            ? '<button type="button" class="blora-button model-action-disabled" data-variant="ghost" data-size="sm" disabled>' + t('供应商已禁用') + '</button>'
            : isKeyPicker
              ? (queueIndex >= 0
                ? `<button type="button" class="model-action-bound" title="${t('再次点击可移出队列')}">${t('队列 #')}${queueIndex + 1}</button>`
                : '<button type="button" class="model-action-primary">' + t('加入队列') + '</button>')
            : ''}
          ${isKeyPicker ? '' : this._renderLibraryMoreMenu(modelMoreItems)}
        </div>
      </div>
      `;
    },

    _formatUptimeSlotLabel(dateStr, granularity) {
      if (!dateStr) return '';
      try {
        const d = new Date(dateStr);
        if (Number.isNaN(d.getTime())) return String(dateStr);
        if (granularity === '15m' || granularity === 'hour') {
          return CRTime.formatTime(d);
        }
        return CRTime.formatDate(d);
      } catch (_) {
        return String(dateStr);
      }
    },

    _isUptimeTimeGranularity(granularity, slotLen) {
      return granularity === '15m' || granularity === 'hour' || (slotLen != null && slotLen > 31);
    },

    _purgeStaleUptimeCache() {
      if (!this._uptimeCacheFetchedAt) return;
      if (Date.now() - this._uptimeCacheFetchedAt > this._uptimeCacheTtlMs) {
        this._uptimeCache = {};
        this._uptimeCacheFetchedAt = 0;
      }
    },

    _renderModelUptimeSlot(modelId, modelName) {
      this._purgeStaleUptimeCache();
      const cached = this._uptimeCache && this._uptimeCache[modelId];
      const nameAttr = escapeHtml(modelName || modelId || '');
      const idAttr = escapeHtml(modelId || '');
      if (cached) {
        return this._renderModelUptimeCompact(modelId, modelName, cached);
      }
      const n = this._uptimeSlotCount || 96;
      return `<div class="model-uptime" data-uptime-model="${idAttr}" data-uptime-name="${nameAttr}" title="${t('加载调用状态...')}" onclick="event.stopPropagation();app.showModelUptimeDetailFromEl(this)">
        <div class="model-uptime-spark">${Array(n).fill('<span class="model-uptime-bar none"></span>').join('')}</div>
        <span class="model-uptime-pct">—</span>
      </div>`;
    },

    // 在线率 → fill 变体；Outage / &lt;99% 破例用 ml-uptime-danger 覆盖（不用 Blora danger 变体）
    _libraryUptimeFillState(summary) {
      const label = summary?.label || '';
      if (label === 'Normal') return { variant: 'success', danger: false };
      if (label === 'Degraded') return { variant: 'info', danger: false };
      if (label === 'Outage') return { variant: '', danger: true };
      if (label === 'No data' || !summary || summary.uptime_pct == null) return { variant: 'neutral', danger: false };
      const pct = Number(summary.uptime_pct);
      if (!Number.isFinite(pct)) return { variant: 'neutral', danger: false };
      if (pct >= 99.5) return { variant: 'success', danger: false };
      if (pct >= 99.0) return { variant: 'info', danger: false };
      return { variant: '', danger: true };
    },

    // 控制台模型库：细进度条 + 右侧数值
    _renderLibraryUptime(modelId, modelName, summary, opts = {}) {
      // page2-step2b：在线率是 24h 时间线（每 15 分钟一格），不是单条进度条
      const pctNum = summary?.uptime_pct == null ? null : Number(summary.uptime_pct);
      const pct = pctNum == null ? '—' : `${pctNum.toFixed(2)}%`;
      const n = this._uptimeSlotCount || 96;
      const spark = Array.isArray(summary?.spark) ? summary.spark.slice(-n) : [];
      let slots = spark.length < n ? Array(n - spark.length).fill('none').concat(spark) : spark;
      // 模型卡宽度有限：每 4 格（1 小时）合并成一格，取最差状态
      const group = opts.compact ? 4 : 1;
      if (group > 1) {
        const rank = { none: 0, ok: 1, degraded: 2, outage: 3 };
        const merged = [];
        for (let i = 0; i < slots.length; i += group) {
          const chunk = slots.slice(i, i + group);
          const real = chunk.filter(x => x && x !== 'none');
          merged.push(real.length ? real.reduce((a, b) => ((rank[b] || 0) > (rank[a] || 0) ? b : a)) : 'none');
        }
        slots = merged;
      }
      const allowed = new Set(['ok', 'degraded', 'outage', 'none']);
      const slotMs = 15 * 60 * 1000;
      const end = Math.floor(Date.now() / slotMs) * slotMs;
      const label = { ok: t('正常'), degraded: t('降级'), outage: t('故障'), none: t('无数据') };
      const hhmm = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const segs = slots.map((st, i) => {
        const k = allowed.has(st) ? st : 'none';
        const span = slotMs * group;
        const from = new Date(end + slotMs - (slots.length - i) * span);
        const to = new Date(from.getTime() + span);
        return `<span class="blora-tooltip ml-uptime-seg-wrap" tabindex="-1"><span class="ml-uptime-seg" data-status="${k}"></span><span class="blora-tooltip__bubble" role="tooltip">${hhmm(from)}–${hhmm(to)} · ${escapeHtml(label[k])}</span></span>`;
      }).join('');
      const { danger } = this._libraryUptimeFillState(summary);
      return `<div class="ml-model-uptime ml-uptime-timeline${danger ? ' is-danger' : ''}" data-uptime-model="${escapeHtml(modelId)}" data-uptime-name="${escapeHtml(modelName || modelId || '')}" title="${t('近 24 小时调用可用率（每 15 分钟）· 点击查看详情')}" onclick="event.stopPropagation();app.showModelUptimeDetailFromEl(this)">
        <div class="ml-uptime-track" role="img" aria-label="${escapeHtml(t('近 24 小时调用状态'))} ${escapeHtml(pct)}">${segs}</div>
        <div class="ml-uptime-axis"><span>${escapeHtml(t('24 小时前'))}</span><span class="ml-uptime-axis-end">${!opts.compact && this._libraryIsDemo ? `<span class="blora-tag ml-demo-tag" data-variant="neutral">${t('示例数据')}</span>` : ''}<span>${escapeHtml(t('现在'))}</span></span></div>
        <span class="ml-uptime-meta"><span class="ml-model-uptime-pct">${escapeHtml(pct)}</span></span>
      </div>`;
    },

    _renderModelUptimeCompact(modelId, modelName, summary) {
      const spark = Array.isArray(summary?.spark) ? summary.spark : [];
      const n = this._uptimeSlotCount || 96;
      const bars = spark.length ? spark.slice(-n) : Array(n).fill('none');
      const barHtml = bars
        .map(s => `<span class="model-uptime-bar ${escapeHtml(s || 'none')}"></span>`)
        .join('');
      const pct = summary?.uptime_pct == null ? '—' : `${Number(summary.uptime_pct).toFixed(2)}%`;
      const label = summary?.label || 'No data';
      let checkClass = 'muted';
      if (label === 'Normal') checkClass = '';
      else if (label === 'Degraded') checkClass = 'warn';
      else if (label === 'Outage') checkClass = 'bad';
      const checkSvg = label === 'No data'
        ? ''
        : `<span class="model-uptime-check ${checkClass}" title="${escapeHtml(label)}">${this._libIcon('checkmark', 10)}</span>`;
      return `<div class="model-uptime" data-uptime-model="${escapeHtml(modelId)}" data-uptime-name="${escapeHtml(modelName || modelId || '')}" title="${t('近 24 小时调用可用率（每 15 分钟）· 点击查看详情')}" onclick="event.stopPropagation();app.showModelUptimeDetailFromEl(this)">
        <div class="model-uptime-spark">${barHtml}</div>
        <span class="model-uptime-pct">${escapeHtml(pct)}</span>
        ${checkSvg}
      </div>`;
    },

    showModelUptimeDetailFromEl(el) {
      if (!el) return;
      const modelId = el.getAttribute('data-uptime-model') || '';
      const modelName = el.getAttribute('data-uptime-name') || modelId;
      return this.showModelUptimeDetail(modelId, modelName);
    },

    async _loadModelUptimeForIds(modelIds) {
      const ids = [...new Set((modelIds || []).filter(Boolean).map(String))];
      if (!ids.length) return;
      this._purgeStaleUptimeCache();
      if (!this._uptimeCache) this._uptimeCache = {};
      const missing = ids.filter(id => !this._uptimeCache[id]);
      if (!missing.length) {
        this._applyUptimeCacheToDom(ids);
        return;
      }
      const batchSize = 50;
      for (let i = 0; i < missing.length; i += batchSize) {
        const batch = missing.slice(i, i + batchSize);
        try {
          const res = await fetch(`/api/user/models/uptime?ids=${encodeURIComponent(batch.join(','))}&days=${this._uptimeDays}`);
          if (!res.ok) continue;
          const data = await res.json();
          const items = data.items || {};
          for (const id of batch) {
            this._uptimeCache[id] = items[id] || {
              uptime_pct: null, label: 'No data', total_success: 0, total_fail: 0, spark: []
            };
          }
          this._uptimeCacheFetchedAt = Date.now();
        } catch (e) {
          console.warn(t('[uptime] 批量加载失败'), e);
        }
      }
      this._applyUptimeCacheToDom(ids);
    },

    _applyUptimeCacheToDom(modelIds) {
      if (!this._uptimeCache) return;
      const ids = modelIds || Object.keys(this._uptimeCache);
      for (const id of ids) {
        const summary = this._uptimeCache[id];
        if (!summary) continue;
        document.querySelectorAll(`.model-uptime[data-uptime-model="${CSS.escape(String(id))}"], .ml-model-uptime[data-uptime-model="${CSS.escape(String(id))}"]`).forEach(el => {
          const name = el.getAttribute('data-uptime-name') || id;
          const wrap = document.createElement('div');
          const html = this._renderModelUptimeCompact(id, name, summary);
          // 控制台模型库用 ml- 前缀类名，避开共享 CSS
          setHTML(wrap, el.closest('#modelLibraryPage') ? this._renderLibraryUptime(id, name, summary, { compact: !el.closest('.binding-uptime') }) : html);
          const next = wrap.firstElementChild;
          if (next) el.replaceWith(next);
        });
      }
    },

    async showModelUptimeDetail(modelId, modelName) {
      const title = document.getElementById('modelUptimeModalTitle');
      const body = document.getElementById('modelUptimeModalBody');
      if (!body) return;
      if (title) title.textContent = `${modelName || modelId}${t('· 调用状态（近 24 小时）')}`;
      setHTML(body, pageLoadingHtml(t('加载中...'), { compact: true }));
      this.showModal('modelUptimeModal');
      try {
        const res = await fetch(`/api/user/models/${encodeURIComponent(modelId)}/uptime?days=${this._uptimeDays}`);
        if (!res.ok) throw new Error(t('加载失败'));
        const data = await res.json();
        if (!this._uptimeCache) this._uptimeCache = {};
        this._uptimeCache[modelId] = {
          uptime_pct: data.uptime_pct,
          label: data.label,
          total_success: data.total_success,
          total_fail: data.total_fail,
          spark: (data.days || []).map(d => d.status)
        };
        this._uptimeCacheFetchedAt = Date.now();
        this._applyUptimeCacheToDom([modelId]);
        setHTML(body, this._renderModelUptimeDetailHtml(data, modelName || modelId));
      } catch (e) {
        setHTML(body, `${'<div class="empty-state"><p style="color:var(--destructive);">' + t('加载失败：')}${escapeHtml(e.message || e)}</p></div>`);
      }
    },

    _renderModelUptimeDetailHtml(data, modelName) {
      const days = data.days || [];
      const granularity = data.granularity || (days.length > 31 ? '15m' : (days.length <= 24 ? 'hour' : 'day'));
      const timeMode = this._isUptimeTimeGranularity(granularity, days.length);
      const bars = days.map(d => {
        const label = this._formatUptimeSlotLabel(d.date, granularity);
        const tip = `${label}${t('· 成功')}${d.success || 0}${t('/ 失败')}${d.fail || 0}`;
        return `<span class="model-uptime-bar ${escapeHtml(d.status || 'none')}" title="${escapeHtml(tip)}"></span>`;
      }).join('');
      const pct = data.uptime_pct == null ? '—' : `${Number(data.uptime_pct).toFixed(2)}% uptime`;
      const label = data.label || 'No data';
      let checkClass = 'muted';
      if (label === 'Normal') checkClass = '';
      else if (label === 'Degraded') checkClass = 'warn';
      else if (label === 'Outage') checkClass = 'bad';
      const check = label === 'No data'
        ? ''
        : `<span class="model-uptime-check ${checkClass}">${this._libIcon('checkmark', 10)}</span>`;
      const rangeLeft = timeMode ? t('24 小时前') : t('开始');
      const rangeRight = timeMode ? t('现在') : t('今天');
      return `
        <div class="model-uptime-detail">
          <div class="model-uptime-detail-header">
            <div class="model-uptime-detail-title">
              <span>${escapeHtml(modelName || data.model_id || t('模型'))}</span>
              <span class="model-uptime-detail-help" title="${t('基于近 24 小时真实代理调用成功/失败统计（每 15 分钟聚合）。鉴权失败、本端限流与参数错误不计入。数据约每 15 分钟刷新。')}">?</span>
            </div>
            ${check}
          </div>
          <div class="model-uptime-detail-spark">${bars || '<span class="model-uptime-bar none"></span>'}</div>
          <div class="model-uptime-detail-meta">
            <span>${rangeLeft}</span>
            <span class="uptime-center">${escapeHtml(pct)}</span>
            <span>${rangeRight}</span>
          </div>
          <div class="model-uptime-detail-label">${escapeHtml(label === 'No data' ? t('暂无调用数据') : label)}</div>
          <div class="model-uptime-detail-legend">
            <span><i class="ok"></i>正常 (&lt;1% 失败)</span>
            <span><i class="degraded"></i>降级 (1–5%)</span>
            <span><i class="outage"></i>异常 (≥5%)</span>
            <span><i class="none"></i>无流量</span>
          </div>
        </div>`;
    },

    // 渲染模型库「更多」菜单（blora-dropdown）；动作通过 blora-select 事件统一分发，避免自定义菜单项重渲染后丢失事件。
    // 控制台模型库的类名统一加 ml- 前缀，共享 CSS 匹配不到；用于共享模板（测试摘要、调用状态）的输出
    _mlClass(html) {
      const names = _ML_CLASS_NAMES;
      return String(html || '').replace(/class="([^"]*)"/g, (m, list) => `class="${list.split(/\s+/).map(c => names.has(c) ? `ml-${c}` : c).join(' ')}"`);
    },

    _renderLibraryMoreMenu(items = [], options = {}) {
      if (!items || !items.length) return '';
      let separator = false;
      const menuItems = items.map((item) => {
        if (item.type === 'divider') {
          separator = true;
          return '';
        }
        const dangerAttr = item.className === 'danger' ? ' data-variant="danger"' : '';
        const separatorAttr = separator ? ' separator' : '';
        const disabledAttr = item.disabled ? ' disabled' : '';
        separator = false;
        const action = encodeURIComponent(String(item.onClick || ''));
        return `<blora-dropdown-item value="library-action:${action}"${separatorAttr}${dangerAttr}${disabledAttr}>${escapeHtml(item.label)}</blora-dropdown-item>`;
      }).join('');

      const triggerLabel = options.label || t('更多操作');
      const extraClass = options.className ? ` ${options.className}` : '';
      // 选中项由 #modelLibraryPage 上的 blora-select 监听统一分发
      return `
        <blora-dropdown class="ml-library-more-menu${extraClass}" align="end" onclick="event.stopPropagation()">
          ${options.iconOnly
            ? `<button slot="trigger" type="button" class="blora-button ml-library-more-trigger" data-variant="ghost" data-size="sm" data-icon-only aria-label="${escapeHtml(triggerLabel)}" title="${escapeHtml(triggerLabel)}"><span data-icon="more-horizontal" aria-hidden="true"></span></button>`
            : `<button slot="trigger" type="button" class="blora-button ml-library-more-trigger" data-variant="${options.variant || 'secondary'}" data-size="sm" data-icon="chevron-down" data-icon-position="end" aria-label="${escapeHtml(triggerLabel)}">
            <span>${escapeHtml(triggerLabel)}</span>
          </button>`}
          ${menuItems}
        </blora-dropdown>`;
    },

    // 顶部操作栏「更多」菜单：标签随显示已隐藏 / 排序模式 / 连通性检测状态整体重绘
    _renderLibraryHeaderMoreMenu() {
      const host = document.getElementById('libraryMoreDropdown');
      if (!host) return;
      const hiddenCount = this._libraryData ? this._countLibraryHidden().total : 0;
      const items = [
        { label: t('展开全部 Team'), onClick: 'app.expandAllTeams()' },
        { label: t('折叠全部 Team'), onClick: 'app.collapseAllTeams()' },
        { label: t('展开全部 供应商'), onClick: 'app.expandAllProviders()' },
        { label: t('折叠全部 供应商'), onClick: 'app.collapseAllProviders()' },
        { type: 'divider' },
        { label: t('测试全部模型'), onClick: 'app.testAllModels()' },
        { label: t('测试当前 Team'), onClick: 'app.testAllCurrentTeamModels()' },
        { label: t('测试当前供应商'), onClick: 'app.testAllCurrentProviderModels()' },
        { type: 'divider' },
        { label: this._libraryPingingAll ? t('检测中...') : t('一键检测连通性'), onClick: 'app.pingAllLibraryProviders()', disabled: !!this._libraryPingingAll },
        { type: 'divider' },
        { label: this.libraryShowHidden ? t('隐藏已隐藏项') : t('显示已隐藏'), onClick: 'app.toggleLibraryShowHidden()' },
        ...(this.libraryShowHidden && hiddenCount > 0 ? [{ label: t('清除隐藏'), onClick: 'app.clearLibraryHidden()' }] : []),
        { label: this.libraryReorderMode ? t('退出排序') : t('排序模式'), onClick: 'app.toggleLibraryReorderMode()' },
        ...(this.libraryReorderMode ? [{ label: t('重置排序'), onClick: 'app.resetLibraryOrder()' }] : []),
      ];
      setHTML(host, this._renderLibraryMoreMenu(items, { label: t('更多'), iconOnly: true, className: 'library-header-more' }));
    },

    // 只改文字 span，保留按钮里的图标
    _setLibraryMoreFiltersLabel(btn, label) {
      let span = btn.querySelector('.ml-more-filters-label') || btn.querySelector('span[data-i18n]');
      if (!span) {
        span = document.createElement('span');
        btn.appendChild(span);
      }
      span.classList.add('ml-more-filters-label');
      span.removeAttribute('data-i18n');
      span.textContent = label;
      if (!btn.querySelector('[data-icon="sliders-horizontal"], svg')) {
        const icon = document.createElement('span');
        icon.dataset.icon = 'sliders-horizontal';
        icon.setAttribute('aria-hidden', 'true');
        btn.insertBefore(icon, span);
      }
    },

    _handleLibraryMoreMenuSelect(event) {
      const value = event.detail?.value;
      if (!value || !String(value).startsWith('library-action:')) return;
      const action = decodeURIComponent(String(value).slice('library-action:'.length));
      if (!/^app\.[A-Za-z_$][\w$]*\(.*\)$/.test(action)) return;
      try {
        Function(`"use strict"; ${action}`).call(window);
      } catch (error) {
        console.error(t('模型库菜单操作失败:'), error);
      }
    },

    closeLibraryMoreMenus() {
      document.querySelectorAll('.ml-library-more-menu').forEach(menu => {
        menu.close?.();
      });
    },

    toggleLibraryMoreMenu(event, btn) {
      event.stopPropagation();
      btn?.closest('.ml-library-more-menu')?.toggle?.();
    },

    toggleTeam(teamIndex) {
      const teamEl = document.querySelector(`[data-team-index="${teamIndex}"]`);
      if (teamEl) {
        teamEl.classList.toggle('collapsed');
      }
    },

    _findLibraryTeamProvider(teamId, providerId) {
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      return { team, provider };
    },

    async toggleProvider(teamIndex, providerIndex) {
      const providerEl = document.querySelector(`[data-provider-index="${teamIndex}-${providerIndex}"]`);
      if (!providerEl) return;

      // 折叠状态：仅切换 class，不加载
      if (!providerEl.classList.contains('collapsed')) {
        providerEl.classList.add('collapsed');
        return;
      }

      // 展开状态：若尚未加载模型明细，则按需加载
      const teamId = providerEl.getAttribute('data-team-id');
      const providerId = providerEl.getAttribute('data-provider-id');
      const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
      if (!team || !provider) return;

      providerEl.classList.remove('collapsed');

      if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
        await this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
      } else {
        this._renderProviderModelsInto(providerEl, provider, team);
      }
    },

    _getProviderModelsQuery(team, provider, page = 1) {
      const rawSearch = (this.librarySearch || '').trim();
      const normalizedSearch = rawSearch.toLowerCase();
      const teamMatch = normalizedSearch && (team.team_name || '').toLowerCase().includes(normalizedSearch);
      const providerMatch = normalizedSearch && (provider.provider_name || '').toLowerCase().includes(normalizedSearch);

      return {
        page: Math.max(parseInt(page, 10) || 1, 1),
        limit: this._libraryProviderPageSize,
        search: teamMatch || providerMatch ? '' : rawSearch,
        series: this.librarySeriesFilter || 'all',
        test: this.libraryTestFilter || 'all',
        sort: this.librarySort || 'default',
        includeHidden: !!this.libraryShowHidden
      };
    },

    _getProviderModelsQueryKey(team, provider) {
      const query = this._getProviderModelsQuery(team, provider, 1);
      return JSON.stringify({
        search: query.search,
        series: query.series,
        test: query.test,
        sort: query.sort,
        includeHidden: query.includeHidden
      });
    },

    _buildProviderModelsUrl(team, provider, page) {
      const query = this._getProviderModelsQuery(team, provider, page);
      const params = new URLSearchParams();
      params.set('page', query.page);
      params.set('limit', query.limit);
      if (query.search) params.set('search', query.search);
      if (query.series && query.series !== 'all') params.set('series', query.series);
      if (query.test && query.test !== 'all') params.set('test', query.test);
      if (query.sort && query.sort !== 'default') params.set('sort', query.sort);
      if (query.includeHidden) params.set('include_hidden', '1');
      return `/api/user/team/${encodeURIComponent(team.team_id)}/provider/${encodeURIComponent(provider.provider_id)}/models?${params.toString()}`;
    },

    _findProviderEl(teamId, providerId, preferredEl = null) {
      try {
        const sel = `.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`;
        const found = document.querySelector(sel);
        if (found) return found;
      } catch (_) { /* CSS.escape 异常时回退 */ }
      if (preferredEl && preferredEl.isConnected) return preferredEl;
      return null;
    },

    // 按需加载指定供应商下的模型明细
    async _loadProviderModels(team, provider, providerEl, options = {}) {
      if (!team || !provider || provider.provider_id == null || provider.provider_id === '') {
        console.warn(t('[模型库] 加载跳过：缺少 team/provider'), { team, provider });
        return;
      }
      let providerKey = options.providerKey;
      if (!providerKey) providerKey = `${team.team_id}::${provider.provider_id}`;
      const page = Math.max(parseInt(options.page || provider.models_page || 1, 10) || 1, 1);
      const queryKey = this._getProviderModelsQueryKey(team, provider);
      if (!options.force && provider.models_loaded && provider.models_page === page && provider.models_query_key === queryKey) return;
      const existingLoad = this._libraryLoadingProviderPromises.get(providerKey);
      if (existingLoad) {
        await existingLoad.catch(() => {});
        if (provider.models_loaded && provider.models_page === page && provider.models_query_key === queryKey) {
          const freshEl = this._findProviderEl(team.team_id, provider.provider_id, providerEl);
          if (freshEl) {
            freshEl.classList.remove('collapsed');
            try { this._renderProviderModelsInto(freshEl, provider, team); } catch (renderErr) {
              console.warn(t('[模型库] 渲染已加载模型失败:'), renderErr);
            }
          }
          return;
        }
        if (this._libraryLoadingProviders.has(providerKey)) return;
      }
      this._libraryLoadingProviders.add(providerKey);
      let resolveLoad;
      const loadPromise = new Promise(resolve => { resolveLoad = resolve; });
      this._libraryLoadingProviderPromises.set(providerKey, loadPromise);

      // 仅在 DOM 元素存在时显示加载状态
      const loadingEl = this._findProviderEl(team.team_id, provider.provider_id, providerEl);
      if (loadingEl) {
        const list = loadingEl.querySelector('.model-library-list');
        if (list) setHTML(list, `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">${inlineLoadingHtml(t('正在加载模型...'), 'sm')}</div>`);
      }

      try {
        const url = this._buildProviderModelsUrl(team, provider, page);
        const res = await fetch(url);
        if (!res.ok) {
          let detail = '';
          try {
            const errBody = await res.json();
            detail = errBody?.error || errBody?.message || '';
          } catch (_) {
            try { detail = (await res.text()).slice(0, 200); } catch (__) { /* ignore */ }
          }
          throw new Error(`HTTP ${res.status}${detail ? ': ' + detail : ''}`);
        }
        let data;
        try {
          data = await res.json();
        } catch (parseErr) {
          throw new Error(t('响应不是合法 JSON: ') + (parseErr?.message || parseErr));
        }

        provider.models = Array.isArray(data.models) ? data.models : [];
        provider.models_loaded = true;
        provider.models_page = data.pagination?.page || page;
        provider.models_query_key = queryKey;
        provider.pagination = data.pagination || {
          page,
          limit: this._libraryProviderPageSize,
          total: provider.models.length,
          total_pages: 1,
          has_prev: false,
          has_next: false
        };
        if (!this.librarySearch && this.librarySeriesFilter === 'all' && this.libraryTestFilter === 'all') {
          const pageTotal = data.pagination?.total ?? provider.models.length;
          if (this.libraryShowHidden) {
            provider.model_count = pageTotal;
          } else {
            // 未包含隐藏项时，接口 total 仅为可见模型数
            provider.visible_model_count = pageTotal;
            if (provider.model_count == null) {
              provider.model_count = pageTotal + (provider.hidden_model_count || 0);
            }
          }
        }

        // fetch 完成后 DOM 可能已被 renderModelLibrary 重建，重新查询当前元素
        // 注意：不要要求原始 providerEl 仍有效，否则成功加载后不渲染
        const freshEl = this._findProviderEl(team.team_id, provider.provider_id, providerEl);
        if (freshEl) {
          freshEl.classList.remove('collapsed');
          try {
            this._renderProviderModelsInto(freshEl, provider, team);
          } catch (renderErr) {
            console.warn(t('[模型库] 渲染供应商模型失败:'), {
              teamId: team.team_id,
              providerId: provider.provider_id,
              error: renderErr?.message || String(renderErr),
              stack: renderErr?.stack
            });
            const listEl = freshEl.querySelector('.model-library-list');
            if (listEl) {
              setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">渲染失败，<a href="#" onclick="event.preventDefault();app._retryLoadProviderModels('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}\')">${t('重试')}</a></span></div>`);
            }
          }
        }
        try { this._refreshProviderTestSummary(team, provider); } catch (_) { /* ignore */ }
        try { this._rebuildSeriesFilter(); } catch (_) { /* ignore */ }
      } catch (e) {
        // 导航/刷新导致的中断不作为失败提示
        const msg = e?.message || String(e);
        const aborted = e?.name === 'AbortError' || /abort|failed to fetch|networkerror|load failed/i.test(msg);
        console.warn(t('[模型库] 加载供应商模型失败:'), {
          teamId: team?.team_id,
          providerId: provider?.provider_id,
          page,
          error: msg
        });
        const failEl = this._findProviderEl(team.team_id, provider.provider_id, providerEl);
        if (failEl && !aborted) {
          const listEl = failEl.querySelector('.model-library-list');
          if (listEl) setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">加载失败，<a href="#" onclick="event.preventDefault();app._retryLoadProviderModels('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}\')">${t('重试')}</a></span></div>`);
        }
      } finally {
        this._libraryLoadingProviders.delete(providerKey);
        if (this._libraryLoadingProviderPromises.get(providerKey) === loadPromise) {
          this._libraryLoadingProviderPromises.delete(providerKey);
        }
        resolveLoad();
        // 搜索后台加载完成后，用 rAF 合并多个加载完成事件，一次性重新筛选
        if (this.librarySearch && !this._librarySearchRafPending) {
          this._librarySearchRafPending = true;
          requestAnimationFrame(() => {
            this._librarySearchRafPending = false;
            if (this.librarySearch) this.filterAndRenderModelLibrary();
          });
        }
      }
    },

    // 重试加载某个供应商的模型（按 teamId/providerId 查找 DOM 与数据）
    async _retryLoadProviderModels(teamId, providerId) {
      const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(teamId)}"][data-provider-id="${CSS.escape(providerId)}"]`);
      if (!providerEl) return;
      const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
      if (!team || !provider) return;
      provider.models_loaded = false;
      await this._loadProviderModels(team, provider, providerEl);
    },

    // 将已加载的模型渲染进指定供应商的 .model-library-list
    _renderProviderModelsInto(providerEl, provider, team) {
      const listEl = providerEl.querySelector('.model-library-list');
      if (!listEl) return;
      const isProviderDisabled = provider.provider_enabled === false;
      const currentModel = this._libraryCurrentModel;
      const queryKey = this._getProviderModelsQueryKey(team, provider);

      // 取消之前的渐进渲染任务
      if (this._pendingProviderRenderRaf) {
        cancelAnimationFrame(this._pendingProviderRenderRaf);
        this._pendingProviderRenderRaf = null;
      }

      if (!provider.models_loaded || provider.models_query_key !== queryKey) {
        this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        return;
      }

      if (!provider.models || provider.models.length === 0) {
        const hasActiveFilter = this.librarySearch || this.librarySeriesFilter !== 'all' || this.libraryTestFilter !== 'all';
        setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text">${hasActiveFilter ? t('没有符合筛选条件的模型') : t('该供应商下暂无模型')}</span></div>`);
        return;
      }

      const _buildItem = (m) => this._renderModelLibraryItem(m, team, currentModel, isProviderDisabled, { showProvider: false });
      setHTML(listEl, provider.models.map(m => _buildItem(m)).join('') + this._renderProviderPagination(team, provider));
      this._loadModelUptimeForIds(provider.models.map(m => m.model_id || m.id));

      // 更新计数显示
      const countEl = providerEl.querySelector('.ml-provider-model-count');
      if (countEl) {
        const displayCount = this.libraryShowHidden
          ? (provider.model_count ?? provider.pagination?.total ?? provider.models.length)
          : (provider.visible_model_count != null
            ? provider.visible_model_count
            : (provider.pagination?.total ?? provider.models.length));
        countEl.textContent = `${displayCount}${t('个模型')}`;
      }
    },

    _renderProviderPagination(team, provider) {
      const pagination = provider.pagination;
      if (!pagination || pagination.total <= pagination.limit) return '';

      const current = pagination.page || 1;
      const totalPages = pagination.total_pages || 1;
      const pages = [];
      const addPage = (p) => {
        if (p >= 1 && p <= totalPages && !pages.includes(p)) pages.push(p);
      };

      addPage(1);
      addPage(current - 1);
      addPage(current);
      addPage(current + 1);
      addPage(totalPages);
      pages.sort((a, b) => a - b);

      let lastPage = 0;
      const pageButtons = pages.map(p => {
        const gap = p - lastPage > 1 ? '<span class="model-library-page-ellipsis">...</span>' : '';
        lastPage = p;
        return `${gap}<button class="blora-button model-library-page-btn ${p === current ? 'active' : ''}" ${p === current ? 'disabled' : ''} onclick="event.stopPropagation();app.loadProviderModelsPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${p})">${p}</button>`;
      }).join('');

      return `
        <div class="model-library-pagination">
          <button class="model-library-page-btn" ${pagination.has_prev ? '' : 'disabled'} onclick="event.stopPropagation();app.loadProviderModelsPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current - 1})">上一页</button>
          ${pageButtons}
          <button class="model-library-page-btn" ${pagination.has_next ? '' : 'disabled'} onclick="event.stopPropagation();app.loadProviderModelsPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current + 1})">下一页</button>
          <span class="model-library-page-summary">共 ${pagination.total} 个</span>
        </div>
      `;
    },

    async loadProviderModelsPage(teamId, providerId, page) {
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      if (!team || !provider) return;
      const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`);
      if (!providerEl) return;
      providerEl.classList.remove('collapsed');
      await this._loadProviderModels(team, provider, providerEl, { page, force: true });
    },

    // 加载所有供应商的模型明细（用于"测试全部模型"前置加载）
    async _ensureAllProviderModelsLoaded() {
      if (!this._libraryData) return;
      const tasks = [];
      for (const team of this._libraryData.teams || []) {
        for (const p of team.providers || []) {
          if (!p.models_loaded) {
            const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(p.provider_id))}"]`);
            if (providerEl) tasks.push(this._loadProviderModels(team, p, providerEl));
          }
        }
      }
      if (tasks.length) await Promise.all(tasks);
    },

    // 加载指定 Team 下所有供应商的模型明细
    async _ensureTeamProviderModelsLoaded(team) {
      if (!team) return;
      const tasks = [];
      for (const p of team.providers || []) {
        if (!p.models_loaded) {
          const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(p.provider_id))}"]`);
          if (providerEl) tasks.push(this._loadProviderModels(team, p, providerEl));
        }
      }
      if (tasks.length) await Promise.all(tasks);
    },

    // 对单个供应商下的模型应用搜索/系列/测试状态/排序筛选（与 filterAndRenderModelLibrary 同口径）
    _filterProviderModels(provider) {
      const search = this.librarySearch.toLowerCase();
      const series = this.librarySeriesFilter;
      const testFilter = this.libraryTestFilter;
      const sort = this.librarySort;
      const providerName = (provider.provider_name || '').toLowerCase();

      // 搜索若匹配供应商名称，则显示该供应商全部模型
      const providerMatch = search && providerName.includes(search);

      let list = (provider.models || []).filter(m => {
        if (testFilter !== 'all') {
          if (testFilter === 'pass' && m.test_ok !== true) return false;
          if (testFilter === 'fail' && m.test_ok !== false) return false;
          if (testFilter === 'untested' && (m.test_ok === true || m.test_ok === false)) return false;
        }
        if (series !== 'all' && m.series !== series) return false;
        if (!search || providerMatch) return true;
        return m.name.toLowerCase().includes(search) ||
          (m.description || '').toLowerCase().includes(search) ||
          (m.alias || '').toLowerCase().includes(search) ||
          (m.series || '').toLowerCase().includes(search);
      });

      if (sort !== 'default') {
        list = [...list];
        if (sort === 'price_asc')
          list.sort((a, b) => (a.input_price_per_1k_tokens || 0) - (b.input_price_per_1k_tokens || 0));
        else if (sort === 'price_desc')
          list.sort((a, b) => (b.input_price_per_1k_tokens || 0) - (a.input_price_per_1k_tokens || 0));
        else if (sort === 'name_asc')
          list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        else if (sort === 'name_desc')
          list.sort((a, b) => (b.name || '').localeCompare(a.name || ''));
        else if (sort === 'test_latency_asc')
          this._sortTestModels(list, 'latency', 'asc');
        else if (sort === 'test_latency_desc')
          this._sortTestModels(list, 'latency', 'desc');
        else if (sort === 'test_tps_desc')
          this._sortTestModels(list, 'tps');
      }
      return list;
    },

    // ==================== 展开/折叠全部 ====================

    toggleExpandDropdown(event) {
      event.stopPropagation();
      const menu = document.getElementById('expandDropdownMenu');
      if (!menu) return;
      const isVisible = menu.style.display === 'block';
      menu.style.display = isVisible ? 'none' : 'block';
      if (!isVisible) {
        // 点击其他地方关闭
        const close = (e) => {
          const dropdown = document.getElementById('expandDropdown');
          if (dropdown && !dropdown.contains(e.target)) {
            menu.style.display = 'none';
            document.removeEventListener('click', close);
          }
        };
        setTimeout(() => document.addEventListener('click', close), 0);
      }
    },

    expandAllTeams() {
      document.querySelectorAll('.model-library-team').forEach(el => el.classList.remove('collapsed'));
      this.closeLibraryMoreDropdown();
    },

    collapseAllTeams() {
      document.querySelectorAll('.model-library-team').forEach(el => el.classList.add('collapsed'));
      this.closeLibraryMoreDropdown();
    },

    async expandAllProviders() {
      this.closeLibraryMoreDropdown();
      // 展开全部供应商，并按需加载未加载明细的供应商
      const tasks = [];
      document.querySelectorAll('.model-library-provider').forEach(el => {
        el.classList.remove('collapsed');
        if (el.classList.contains('provider-disabled')) return;
        const teamId = el.getAttribute('data-team-id');
        const providerId = el.getAttribute('data-provider-id');
        const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
        const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
        if (provider && !provider.models_loaded) {
          tasks.push(this._loadProviderModels(team, provider, el));
        }
      });
      if (tasks.length) await Promise.all(tasks);
    },

    collapseAllProviders() {
      document.querySelectorAll('.model-library-provider').forEach(el => el.classList.add('collapsed'));
      this.closeLibraryMoreDropdown();
    },

    // ===== 模型库 Key 选择器 =====

    async _loadLibraryKeys() {
      const prevSelected = this._librarySelectedKeyId;
      this._libraryKeys = [];
      this._libraryKeysExpanded = false;
      this._libraryAllKeysClosed = false;
      this._libraryNoAiKeys = false;
      try {
        const res = await fetch('/api/user/api-keys');
        if (!res.ok) {
          this._librarySelectedKeyId = null;
          this._renderLibraryKeySelector();
          this._updateLibraryBindingBar();
          return;
        }
        const allKeys = await res.json();
        if (!Array.isArray(allKeys) || allKeys.length === 0) {
          this._librarySelectedKeyId = null;
          this._renderLibraryKeySelector();
          this._updateLibraryBindingBar();
          return;
        }
        // 已关闭（已禁用）的 Key 不进入模型库顶部的切换与绑定区域
        const aiKeys = allKeys.filter(k => this._keyHasAiCapability(k));
        const keys = aiKeys.filter(k => k.enabled !== false);
        this._libraryNoAiKeys = aiKeys.length === 0;
        this._libraryAllKeysClosed = aiKeys.length > 0 && keys.length === 0;
        this._libraryKeys = keys;

        // 优先保留用户已选 Key；否则选绑定了当前模型的 Key；否则选第一个
        const prevStillValid = prevSelected && keys.some(k => k.id === prevSelected);
        let selectedId;
        if (prevStillValid) {
          selectedId = prevSelected;
        } else if (this._libraryCurrentModel) {
          const activeKey = keys.find(k => String(k.current_model_id) === String(this._libraryCurrentModel.id));
          selectedId = activeKey ? activeKey.id : keys[0]?.id;
        } else {
          selectedId = keys[0]?.id;
        }
        this._librarySelectedKeyId = selectedId || null;

        // 选中的 Key 被关闭等原因导致切换时，以新选中 Key 的绑定为准，避免顶部信息与列表高亮不一致
        if (prevSelected && selectedId !== prevSelected) {
          const selectedKey = keys.find(k => k.id === selectedId);
          if (selectedKey) this._applyLibraryKeyCurrentModel(selectedKey);
        }

        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
      } catch (e) {
        console.warn(t('[模型库] 加载 API Keys 失败:'), e);
        this._updateLibraryBindingBar();
      }
    },

    _applyLibraryKeyCurrentModel(key) {
      if (key?.current_model_id) {
        this._libraryCurrentModel = {
          id: key.current_model_id,
          name: key.current_model_name || key.current_model_id,
          provider_name: key.current_model_provider_name || ''
        };
      } else {
        this._libraryCurrentModel = null;
      }
    },

    _getSelectedLibraryKey() {
      if (!this._librarySelectedKeyId) return null;
      return (this._libraryKeys || []).find(k => k.id === this._librarySelectedKeyId) || null;
    },

    _updateLibraryBindingBar() {
      if (this._libraryIsDemo === undefined && !this._libraryDemoProbe) {
        this._libraryDemoProbe = fetch('/api/config', { credentials: 'same-origin' })
          .then(r => (r.ok ? r.json() : {}))
          .then(cfg => { this._libraryIsDemo = !!cfg.demo; if (this._libraryIsDemo) this._updateLibraryBindingBar(); })
          .catch(() => { this._libraryIsDemo = false; });
      }
      const summary = document.getElementById('modelLibraryBindingSummary');
      if (!summary) return;

      const keys = this._libraryKeys || [];
      if (!keys.length) {
        // 区分为「一个 Key 都没有」与「Key 都被关闭」两种空态，引导动作才准确
        const allClosed = !!this._libraryAllKeysClosed;
        setHTML(summary, `
          <div class="binding-empty">
            <span class="binding-empty-icon" data-icon="key-round" aria-hidden="true"></span>
            <div class="binding-empty-title">${this._libraryNoAiKeys ? t('暂无具备 AI 功能的 API Key') : allClosed ? t('API Key 都已关闭') : t('还没有 API Key')}</div>
            <div class="binding-empty-desc">${this._libraryNoAiKeys ? t('请为密钥开放至少一个 AI 接口权限') : t('绑定模型前需要一个可用的 Key')}</div>
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.navigateTo('apiKeys')">${this._libraryNoAiKeys ? t('去配置 AI 权限') : allClosed ? t('去启用 API Key') : t('去创建 API Key')}</button>
          </div>`);
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const key = this._getSelectedLibraryKey() || keys[0];
      const keyName = escapeHtml(key.name || 'API Key');
      // 绑定信息区：每项上为小标签、下为值，空值显示「未选择」
      const item = (label, valueHtml) => `<div class="ml-binding-item"><span class="ml-binding-item-label">${escapeHtml(label)}</span><span class="ml-binding-item-value">${valueHtml || `<span class="ml-binding-unset">${t('未选择')}</span>`}</span></div>`;
      const keyBtn = `<button type="button" class="blora-button binding-key-button" data-variant="secondary" data-size="sm"
                data-key-id="${key.id}"
                onclick="app.selectLibraryKey(${key.id}, event)"
                title="${t('再次点击打开菜单')}">${keyName}</button>`;
      // 当前 Key 按钮与下方完整的 Key 切换列表分开，列表放在状态时间线后。
      const keyValueHtml = `<span class="ml-binding-key-value">${keyBtn}</span>`;
      const keySwitchRow = `<div class="ml-binding-key-switch-row"><span id="libraryKeyChips" class="ml-key-switch"></span></div>`;
      const bindTarget = this._libraryBindTarget || 'default';
      const isHarnessMode = bindTarget !== 'default';
      const harnessMeta = isHarnessMode ? this._usageRequestSourceMeta(bindTarget) : null;
      const harnessBinding = isHarnessMode ? this._getKeyHarnessBinding(key, bindTarget) : null;

      // Harness 绑定模式：引导用户点选模型，同时保留独立的请求名映射管理。
      if (isHarnessMode) {
        const boundName = harnessBinding?.name || '';
        const iconHtml = this._harnessIconHtml(bindTarget, 16);
        setHTML(summary, `
          <div class="binding-active binding-harness-mode">
            <div class="binding-mode-banner">
              ${iconHtml}
              <span>正在为 <strong>${escapeHtml(harnessMeta.label)}</strong> 选择模型</span>
              <button type="button" class="blora-button binding-mode-exit" data-variant="ghost" data-size="sm" onclick="app.exitLibraryHarnessBindMode()">退出</button>
            </div>
            <div class="binding-key-row">
              ${item(t('Key'), `<span class="binding-key-name">${keyName}</span>`)}
              <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
              ${item(t('Harness'), `<span class="blora-tag binding-harness-tag" data-variant="neutral">${this._harnessIconHtml(bindTarget, 12)}${escapeHtml(harnessMeta.label)}</span>`)}
              <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
              ${item(t('模型'), boundName ? `<span class="binding-model-name">${escapeHtml(boundName)}</span>` : `<span class="binding-model-unset">${t('跟随默认 · 点击下方模型单独绑定')}</span>`)}
            </div>
            <div class="binding-hint">点击列表中的模型，仅影响 ${escapeHtml(harnessMeta.label)}；请求名映射可在当前 Key 菜单中管理。</div>
          </div>`);
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const currentMatchesKey = this._libraryCurrentModel
        && String(this._libraryCurrentModel.id) === String(key.current_model_id || this._libraryCurrentModel.id);
      const modelName = key.current_model_name
        || (currentMatchesKey ? this._libraryCurrentModel.name : '')
        || '';

      const harnessList = Array.isArray(key.harness_models) ? key.harness_models : [];
      const harnessChips = harnessList.length
        ? `<div class="binding-harness-chips">${harnessList.map(h => {
            const meta = this._usageRequestSourceMeta(h.harness);
            return `<button type="button" class="binding-harness-chip" style="--h-color:${meta.color};"
              title="${escapeHtml(meta.label)} → ${escapeHtml(h.name || h.model_id || '')}"
              onclick="event.stopPropagation();app.enterLibraryHarnessBindMode('${this._jsString(h.harness)}')">
              ${this._harnessIconHtml(h.harness, 12)}
              <span class="binding-harness-chip-label">${escapeHtml(meta.label)}</span>
              <span class="binding-harness-chip-model">${escapeHtml(h.name || h.model_id || '')}</span>
            </button>`;
          }).join('')}</div>`
        : '';

      // 无绑定模型时显示简洁提示
      if (!modelName) {
        setHTML(summary, `
          <div class="binding-active">
            <div class="binding-key-row">
              ${item(t('Key'), keyValueHtml)}
              <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
              ${item(t('供应商'), '')}
              <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
              ${item(t('模型'), '')}
            </div>
            ${keySwitchRow}
            ${harnessChips}
            <div class="binding-hint">在下方列表中点击一个模型即可绑定 · 再次点击 Key 可打开工具菜单</div>
          </div>`);
        this._renderLibraryKeySelector();
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const providerName = key.current_model_provider_name
        || (currentMatchesKey ? (this._libraryCurrentModel.provider_name || '') : '')
        || '';
      const speedMeta = this._renderBindingSpeedMeta(key);
      const modelId = key.current_model_id || '';
      const uptimeHtml = modelId
        ? `<div class="binding-uptime">${this._renderLibraryUptime(String(modelId), modelName, null)}</div>`
        : '';

      setHTML(summary, `
        <div class="binding-active">
          <div class="binding-key-row">
            ${item(t('Key'), keyValueHtml)}
            <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
            ${item(t('供应商'), providerName ? renderProviderNameTag(providerName) : '')}
            <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
            ${item(t('模型'), `<span class="ml-binding-model-line"><span class="binding-model-name">${escapeHtml(modelName)}</span>${speedMeta}</span>`)}
          </div>
          ${uptimeHtml}
          ${keySwitchRow}
          ${harnessChips}
        </div>`);

      this._renderLibraryKeySelector();
      if (modelId) {
        this._loadModelUptimeForIds([String(modelId)]);
      }
      this._renderLibraryStickyKeyBtn();
    },

    _renderLibraryKeySelector() {
      const container = document.getElementById('modelLibraryKeySelector');
      // 优先取绑定卡内的切换控件宿主（侧栏已不再放 #libraryKeyChips）
      const chipsContainer = document.querySelector('#modelLibraryBindingSummary #libraryKeyChips')
        || document.getElementById('libraryKeyChips');
      // page2-step2b：侧栏「切换 Key」列废弃，控件并入绑定卡 Key 值
      if (container) container.style.display = 'none';
      if (!chipsContainer) return;

      if (this._libraryKeys.length === 0) {
        // Key 被全部关闭等场景下要清掉旧芯片，避免残留已不可用的 Key
        this._libraryKeysExpanded = false;
        setHTML(chipsContainer, '');
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const keys = [...this._libraryKeys].sort((a, b) => {
        const aTime = a.last_used_at ? new Date(a.last_used_at).getTime() : 0;
        const bTime = b.last_used_at ? new Date(b.last_used_at).getTime() : 0;
        return bTime - aTime;
      });
      const selectedId = String(this._librarySelectedKeyId ?? keys[0]?.id ?? '');
      // 每次重新加载 Key 后恢复为收起状态，用户可通过展开按钮查看完整列表。
      const visibleKeys = this._libraryKeysExpanded ? keys : keys.slice(0, 5);
      const remainingCount = keys.length - visibleKeys.length;
      const groups = new Map();
      for (const key of visibleKeys) {
        const groupName = key.is_co_key ? t('Co-Key') : (String(key.key_group || '').trim() || t('未分组'));
        if (!groups.has(groupName)) groups.set(groupName, []);
        groups.get(groupName).push(key);
      }
      const expandButton = remainingCount > 0
        ? `<button type="button" class="ml-key-choice ml-key-expand" aria-expanded="false" onclick="app.toggleLibraryKeysExpand()">${escapeHtml(t('展开余下的 {count} 个 Key', { count: remainingCount }))}</button>`
        : this._libraryKeysExpanded && keys.length > 5
          ? `<button type="button" class="ml-key-choice ml-key-expand" aria-expanded="true" onclick="app.toggleLibraryKeysExpand()">${escapeHtml(t('收起'))}</button>`
          : '';
      const groupEntries = [...groups.entries()];
      const html = `<div class="ml-key-choices" role="group" aria-label="${escapeHtml(t('切换 Key'))}">
        ${groupEntries.map(([groupName, groupKeys], index) => `<div class="ml-key-choice-group"><span class="ml-key-choice-group-title">${escapeHtml(groupName)}</span>${groupKeys.map(key => {
          const keyName = key.name || 'API Key';
          const modelName = key.current_model_name || key.current_model_id || t('未绑定');
          const accessedAt = key.last_used_at ? new Date(key.last_used_at).getTime() : 0;
          const isRecentlyActive = accessedAt > 0 && Date.now() - accessedAt <= 5 * 60 * 1000;
          return `<button type="button" class="ml-key-choice${String(key.id) === selectedId ? ' is-selected' : ''}" aria-pressed="${String(key.id) === selectedId}" title="${escapeHtml(`${keyName} → ${modelName}`)}" onclick="app.selectLibraryKey('${escapeHtml(String(key.id))}', event)">${isRecentlyActive ? '<span class="ml-key-choice-activity" role="img" aria-label="最近 5 分钟内有请求"></span>' : ''}<span class="ml-key-choice-name">${escapeHtml(keyName)}</span><span class="ml-key-choice-model${!key.current_model_id && !key.current_model_name ? ' is-unbound' : ''}">${escapeHtml(String(modelName))}</span></button>`;
        }).join('')}${index === groupEntries.length - 1 ? expandButton : ''}</div>`).join('')}
      </div>`;
      setHTML(chipsContainer, html);
      this._renderLibraryStickyKeyBtn();
    },

    toggleLibraryKeysExpand() {
      this._libraryKeysExpanded = !this._libraryKeysExpanded;
      this._renderLibraryKeySelector();
    },

    selectLibraryKey(keyId, event, options = {}) {
      event?.stopPropagation?.();
      const id = Number(keyId);
      const forceSelect = options.forceSelect === true;
      const isReselect = this._librarySelectedKeyId === id;

      // 再次点击同一 Key：切换气泡菜单（除非强制仅选中）
      if (isReselect && !forceSelect) {
        if (this._isLibraryKeyBubbleOpen()) {
          this.closeLibraryKeyBubble();
        } else {
          this._openLibraryKeyBubble(id, event?.currentTarget || event?.target);
        }
        return;
      }

      // 首次点击 / 切换 Key：选中并退出 harness 绑定模式
      this.closeLibraryKeyBubble();
      this._librarySelectedKeyId = id;
      this._libraryBindTarget = 'default';
      this._renderLibraryKeySelector();
      this._updateLibraryBindingBar();
      this.closeLibraryStickyKeyMenu();

      // 同步高亮：用该 Key 默认绑定的模型作为「当前模型」展示
      const key = this._getSelectedLibraryKey();
      if (key?.current_model_id) {
        this._libraryCurrentModel = {
          id: key.current_model_id,
          name: key.current_model_name || key.current_model_id,
          provider_name: key.current_model_provider_name || ''
        };
        this._refreshExpandedProviderLists();
      } else {
        this._libraryCurrentModel = null;
        this._refreshExpandedProviderLists();
      }
    },

    _ensureLibraryKeyBubbleEl() {
      let menu = document.getElementById('libraryKeyBubbleMenu');
      if (menu) return menu;
      menu = document.createElement('div');
      menu.id = 'libraryKeyBubbleMenu';
      menu.className = 'library-key-bubble-menu lg-scope';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-hidden', 'true');
      menu.hidden = true;
      menu.style.position = 'fixed';
      menu.style.zIndex = '1200';
      document.body.appendChild(menu);
      return menu;
    },

    _isLibraryKeyBubbleOpen() {
      const menu = document.getElementById('libraryKeyBubbleMenu');
      return !!(menu && menu.classList.contains('is-open') && !menu.classList.contains('is-closing'));
    },

    _openLibraryKeyBubble(keyId, anchorEl, submenu = false) {
      const key = (this._libraryKeys || []).find(k => k.id === keyId);
      if (!key) return;

      // 取消进行中的关闭动画
      if (this._libraryKeyBubbleCloseTimer) {
        clearTimeout(this._libraryKeyBubbleCloseTimer);
        this._libraryKeyBubbleCloseTimer = null;
      }

      const menu = this._ensureLibraryKeyBubbleEl();
      const defaultModel = key.current_model_name || key.current_model_id || t('未绑定');
      this._libraryKeyBubbleAnchor = anchorEl || this._libraryKeyBubbleAnchor;
      const requestMappingCount = Array.isArray(key.request_model_bindings) ? key.request_model_bindings.length : 0;
      const harnessItems = this._libraryHarnessList().map(h => {
        const bound = this._getKeyHarnessBinding(key, h.id);
        const modelText = bound?.name || t('跟随默认');
        const hasOverride = !!bound;
        return `
          <button type="button" class="library-key-bubble-item" role="menuitem"
                  onclick="app.onLibraryKeyBubbleHarness('${h.id}')">
            <span class="library-key-bubble-item-main">
              ${this._harnessIconHtml(h.id, 14)}
              <span>${escapeHtml(h.label)}</span>
            </span>
            <span class="library-key-bubble-item-meta ${hasOverride ? 'is-override' : ''}">${escapeHtml(modelText)}</span>
          </button>`;
      }).join('');

      const managementItems = [
        ['models', '模型队列'], ['options', '密钥选项'],
        ...(key.is_owner !== false ? [['permissions', '权限管理'], ['group', '设置分组']] : []),
        ['usage', '用量详情'], ['manage', '管理此 Key']
      ].map(([action, label]) => `<button type="button" class="library-key-bubble-item" role="menuitem" onclick="app.onLibraryKeyBubbleManage('${action}')"><span class="library-key-bubble-item-main">${escapeHtml(t(label))}</span></button>`).join('');
      const bindTarget = this._libraryBindTarget || 'default';
      const hasBinding = bindTarget === 'default'
        ? !!(key.current_model_id || key.current_model_name)
        : !!this._getKeyHarnessBinding(key, bindTarget);
      setHTML(menu, submenu ? `
        <button type="button" class="library-key-bubble-item" role="menuitem" onclick="app.toggleLibraryKeyHarnessSubmenu(false)">
          <span class="library-key-bubble-item-main">← ${escapeHtml(t('返回 Key 菜单'))}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <div class="library-key-bubble-section-label">${escapeHtml(t('按 Harness 工具绑定'))}</div>
        ${harnessItems}
      ` : `
        <button type="button" class="library-key-bubble-item" role="menuitem"
                onclick="app.onLibraryKeyBubbleLocate()">
          <span class="library-key-bubble-item-main">跳转到绑定模型</span>
          <span class="library-key-bubble-item-meta">${escapeHtml(defaultModel)}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <button type="button" class="library-key-bubble-item ${this._libraryBindTarget === 'default' ? 'active' : ''}" role="menuitem"
                onclick="app.onLibraryKeyBubbleDefault()">
          <span class="library-key-bubble-item-main">默认绑定</span>
          <span class="library-key-bubble-item-meta">${escapeHtml(defaultModel)}</span>
        </button>
        <div class="library-key-bubble-section-label">按请求名映射</div>
        <button type="button" class="library-key-bubble-item" role="menuitem"
                onclick="app.onLibraryKeyBubbleRequestModelBindings()">
          <span class="library-key-bubble-item-main">${escapeHtml(t('配置请求模型名'))}</span>
          <span class="library-key-bubble-item-meta">${escapeHtml(t('{count} 条规则', { count: requestMappingCount }))}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <button type="button" class="library-key-bubble-item" role="menuitem" aria-haspopup="menu" aria-expanded="false"
                onclick="app.toggleLibraryKeyHarnessSubmenu(true)">
          <span class="library-key-bubble-item-main">${escapeHtml(t('按 Harness 工具绑定'))}</span>
          <span aria-hidden="true">›</span>
        </button>
        <button type="button" class="library-key-bubble-item is-danger" role="menuitem" ${hasBinding ? '' : 'disabled'} onclick="app.removeLibraryKeyBinding()">
          <span class="library-key-bubble-item-main">${escapeHtml(bindTarget === 'default' ? t('移除默认绑定') : t('移除当前 Harness 绑定'))}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <div class="library-key-bubble-section-label">${escapeHtml(t('Key 管理'))}</div>
        ${managementItems}
        <div class="expand-dropdown-divider"></div>
        <button type="button" class="library-key-bubble-item" role="menuitem"
                onclick="app.onLibraryKeyBubbleExportConfig()">
          <span class="library-key-bubble-item-main">导出客户端配置</span>
        </button>
      `);

      const anchor = anchorEl?.closest?.('.model-library-key-item, .binding-key-button, .model-library-sticky-key')
        || anchorEl
        || document.querySelector(`.model-library-key-item[data-key-id="${keyId}"]`)
        || document.querySelector('.binding-key-button');

      // 先以收起态显示，测量尺寸后再定位并播放打开动画
      menu.hidden = false;
      menu.scrollTop = 0;
      menu.classList.remove('is-open', 'is-closing', 'origin-top-right');
      menu.style.visibility = 'hidden';
      menu.style.left = '0px';
      menu.style.top = '0px';

      const rect = anchor?.getBoundingClientRect?.();
      const menuW = Math.max(menu.offsetWidth || 200, 200);
      const menuH = Math.max(menu.offsetHeight || 200, 120);
      let left = 16;
      let top = 80;
      let originRight = false;
      if (rect) {
        left = rect.left;
        top = rect.bottom + 4;
        if (left + menuW > window.innerWidth - 8) {
          left = Math.max(8, rect.right - menuW);
          originRight = true;
        }
        if (top + menuH > window.innerHeight - 8) {
          top = Math.max(8, rect.top - 4 - menuH);
        }
      }
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
      menu.classList.toggle('origin-top-right', originRight);
      menu.style.visibility = '';
      menu.setAttribute('aria-hidden', 'false');

      // 强制 reflow，确保从收起态过渡到打开态
      void menu.offsetWidth;
      menu.classList.add('is-open');

      if (this._libraryKeyBubbleCloser) {
        document.removeEventListener('click', this._libraryKeyBubbleCloser);
        this._libraryKeyBubbleCloser = null;
      }
      const closer = (e) => {
        if (menu.contains(e.target)) return;
        if (anchor && anchor.contains?.(e.target)) return;
        this.closeLibraryKeyBubble();
      };
      this._libraryKeyBubbleCloser = closer;
      setTimeout(() => document.addEventListener('click', closer), 0);
    },

    closeLibraryKeyBubble() {
      const menu = document.getElementById('libraryKeyBubbleMenu');
      if (this._libraryKeyBubbleCloser) {
        document.removeEventListener('click', this._libraryKeyBubbleCloser);
        this._libraryKeyBubbleCloser = null;
      }
      if (!menu || menu.hidden) return;

      // 已在关闭中则不重复
      if (menu.classList.contains('is-closing')) return;

      menu.classList.remove('is-open');
      menu.classList.add('is-closing');
      menu.setAttribute('aria-hidden', 'true');

      if (this._libraryKeyBubbleCloseTimer) {
        clearTimeout(this._libraryKeyBubbleCloseTimer);
      }
      this._libraryKeyBubbleCloseTimer = setTimeout(() => {
        this._libraryKeyBubbleCloseTimer = null;
        menu.classList.remove('is-closing', 'is-open', 'origin-top-right');
        menu.hidden = true;
      }, 160);
    },

    toggleLibraryKeyHarnessSubmenu(open) {
      this._openLibraryKeyBubble(this._librarySelectedKeyId, this._libraryKeyBubbleAnchor, open);
      document.querySelector('#libraryKeyBubbleMenu button')?.focus({ preventScroll: true });
    },

    async onLibraryKeyBubbleManage(action) {
      const keyId = this._librarySelectedKeyId;
      if (!keyId) return;
      this.closeLibraryKeyBubble();
      if (action === 'usage') {
        window.location.href = `/usage?keyId=${encodeURIComponent(String(keyId))}`;
        return;
      }
      await this.navigateTo('apiKeys');
      const handlers = {
        models: () => this.showKeyModels(keyId),
        options: () => this.showKeyOptions(keyId),
        permissions: () => this.showKeyPermissions(keyId),
        group: () => this.editApiKeyGroup(keyId)
      };
      if (handlers[action]) await handlers[action]();
      else document.querySelector(`.api-key-card[data-key-id="${Number(keyId)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    },

    async removeLibraryKeyBinding() {
      const key = this._getSelectedLibraryKey();
      if (!key) return;
      const target = this._libraryBindTarget || 'default';
      this.closeLibraryKeyBubble();
      const message = target === 'default'
        ? t('将清空此 Key 的默认模型队列；Harness 单独绑定和请求名映射会保留。')
        : t('移除此 Harness 的单独绑定后，将跟随默认模型。');
      if (!await Dialog.confirm(t('移除模型绑定'), message, { danger: true, size: 'sm', confirmText: t('移除绑定') })) return;
      if (this._librarySelectedKeyId !== key.id) return;
      if (target !== 'default') return this.clearLibraryHarnessBinding(target);
      try {
        const res = await fetch(`/api/user/api-keys/${key.id}/models`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds: [] })
        });
        if (!res.ok) {
          const error = await res.json().catch(() => ({}));
          throw new Error(error.error || t('移除绑定失败'));
        }
        key.current_model_id = null;
        key.current_model_name = null;
        key.current_model_provider_name = null;
        if (this._librarySelectedKeyId === key.id) this._libraryCurrentModel = null;
        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
        this._refreshExpandedProviderLists();
        this.showToast(t('已移除默认模型绑定'), 'success');
      } catch (error) {
        this.showToast(error.message || t('移除绑定失败'), 'error');
      }
    },

    onLibraryKeyBubbleLocate() {
      this.closeLibraryKeyBubble();
      const keyId = this._librarySelectedKeyId;
      if (keyId) this._expandProviderForSelectedKey(keyId);
    },

    onLibraryKeyBubbleDefault() {
      this.closeLibraryKeyBubble();
      this._libraryBindTarget = 'default';
      this._updateLibraryBindingBar();
      this.showToast(t('已切换为默认绑定：点击模型将绑定到全部工具'), 'info');
    },

    onLibraryKeyBubbleHarness(harnessId) {
      this.closeLibraryKeyBubble();
      this.enterLibraryHarnessBindMode(harnessId);
    },

    onLibraryKeyBubbleRequestModelBindings() {
      this.closeLibraryKeyBubble();
      this.openLibraryRequestModelBindingDialog();
    },

    onLibraryKeyBubbleExportConfig() {
      this.closeLibraryKeyBubble();
      const keyId = this._librarySelectedKeyId;
      if (keyId) this.generateClaudeConfig(keyId);
    },

    enterLibraryHarnessBindMode(harnessId) {
      if (!harnessId || harnessId === 'default') {
        this._libraryBindTarget = 'default';
      } else {
        this._libraryBindTarget = harnessId;
      }
      this._updateLibraryBindingBar();
      const label = this._harnessLabel(this._libraryBindTarget);
      if (this._libraryBindTarget !== 'default') {
        this.showToast(`${t('请选择模型，将单独绑定到')}${label}`, 'info');
      }
    },

    exitLibraryHarnessBindMode() {
      this._libraryBindTarget = 'default';
      this._updateLibraryBindingBar();
    },

    async clearLibraryHarnessBinding(harnessId) {
      const keyId = this._librarySelectedKeyId;
      if (!keyId || !harnessId) return;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/harness-models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ harness: harnessId, modelId: null })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          this.showToast(err.error || t('清除失败'), 'error');
          return;
        }
        const keyObj = this._libraryKeys.find(k => k.id === keyId);
        if (keyObj && Array.isArray(keyObj.harness_models)) {
          keyObj.harness_models = keyObj.harness_models.filter(h => h.harness !== harnessId);
        }
        this.showToast(`${t('已清除')}${this._harnessLabel(harnessId)}${t('的单独绑定，将跟随默认')}`, 'success');
        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
      } catch (e) {
        this.showToast(t('清除失败'), 'error');
      }
    },

    // ===== 模型库悬浮顶栏 =====

    _onLibrarySearchInput(value, source) {
      this.librarySearch = value;
      // 在悬浮栏里搜索时，结果变少页面变短也要让悬浮栏留着，才能在里面清空
      this._libraryStickySearchActive = source === 'sticky' && !!value;
      const mainInput = document.getElementById('librarySearchInput');
      const stickyInput = document.getElementById('libraryStickySearchInput');
      if (source !== 'main' && mainInput && mainInput.value !== value) mainInput.value = value;
      if (source !== 'sticky' && stickyInput && stickyInput.value !== value) stickyInput.value = value;
      if (this._libraryGlobalSearchTimer) clearTimeout(this._libraryGlobalSearchTimer);
      this._libraryGlobalSearchTimer = setTimeout(() => this.filterAndRenderModelLibrary(), 280);
    },

    _onLibraryProviderFilterChange(value, source) {
      this.libraryProviderFilter = value;
      const mainSelect = document.getElementById('libraryProviderFilter');
      const stickySelect = document.getElementById('libraryStickyProviderFilter');
      if (source !== 'main' && mainSelect && mainSelect.value !== value) mainSelect.value = value;
      if (source !== 'sticky' && stickySelect && stickySelect.value !== value) stickySelect.value = value;
      this.filterAndRenderModelLibrary();
    },

    _syncPairedSelects(mainId, stickyId, value, source) {
      const mainSelect = document.getElementById(mainId);
      const stickySelect = document.getElementById(stickyId);
      if (source !== 'main' && mainSelect && mainSelect.value !== value) mainSelect.value = value;
      if (source !== 'sticky' && stickySelect && stickySelect.value !== value) stickySelect.value = value;
    },

    _onLibrarySeriesFilterChange(value, source) {
      this.librarySeriesFilter = value;
      this._syncPairedSelects('librarySeriesFilter', 'libraryStickySeriesFilter', value, source);
      this._updateLibraryMoreFiltersButtons();
      this.filterAndRenderModelLibrary();
    },

    _onLibraryTestFilterChange(value, source) {
      this.libraryTestFilter = value;
      this._syncPairedSelects('libraryTestFilter', 'libraryStickyTestFilter', value, source);
      this._updateLibraryMoreFiltersButtons();
      this.filterAndRenderModelLibrary();
    },

    _onLibraryProviderTagFilterChange(value, source) {
      this.libraryProviderTagFilter = value;
      this._syncPairedSelects('libraryProviderTagFilter', 'libraryStickyProviderTagFilter', value, source);
      this._updateLibraryMoreFiltersButtons();
      this.filterAndRenderModelLibrary();
    },

    _onLibrarySortChange(value, source) {
      this.librarySort = value;
      this._syncPairedSelects('librarySort', 'libraryStickySort', value, source);
      if (this.librarySort !== 'default' && this.libraryReorderMode) {
        this.libraryReorderMode = false;
        this._updateLibraryReorderButtons();
      }
      this._updateLibraryMoreFiltersButtons();
      this.filterAndRenderModelLibrary();
    },

    _initLibraryStickyBar() {
      const sentinel = document.getElementById('modelLibraryStickySentinel');
      if (!sentinel) return;

      if (!this._libraryStickyEventsBound) {
        this._libraryStickyEventsBound = true;
        // 焦点离开悬浮栏且搜索为空时，回到按滚动位置判断显隐
        document.getElementById('modelLibraryStickyBar')?.addEventListener('focusout', () => {
          setTimeout(() => this._resyncLibraryStickyByScroll(), 0);
        });
        window.addEventListener('scroll', () => {
          if (!this._libraryStickySearchActive) return;
          const bar = document.getElementById('modelLibraryStickyBar');
          if (bar && !bar.contains(document.activeElement) && !this.librarySearch) this._resyncLibraryStickyByScroll();
        }, { passive: true });
        document.getElementById('libraryStickySearchInput')?.addEventListener('input', (e) => {
          this._onLibrarySearchInput(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickyProviderFilter')?.addEventListener('change', (e) => {
          this._onLibraryProviderFilterChange(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickySeriesFilter')?.addEventListener('change', (e) => {
          this._onLibrarySeriesFilterChange(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickyTestFilter')?.addEventListener('change', (e) => {
          this._onLibraryTestFilterChange(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickyProviderTagFilter')?.addEventListener('change', (e) => {
          this._onLibraryProviderTagFilterChange(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickySort')?.addEventListener('change', (e) => {
          this._onLibrarySortChange(e.target.value, 'sticky');
        });
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            this.closeLibraryStickyKeyMenu();
            this.closeLibraryKeyBubble();
          }
        });
      }

      if (this._libraryStickyObserver) {
        this._libraryStickyObserver.disconnect();
        this._libraryStickyObserver = null;
      }

      this._libraryStickyObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        // 仅当筛选哨兵滚过视口顶部才显示（下方未进入视口时不显示）
        const show = this._isStickySentinelPastTop(entry) && this.currentPage === 'modelLibrary';
        this._syncLibraryStickyVisibility(show);
      }, { root: null, threshold: [0, 0.01, 1], rootMargin: '0px' });

      this._libraryStickyObserver.observe(sentinel);
      // 初始化时根据当前滚动位置同步一次
      this._syncLibraryStickyVisibility(
        this._isStickySentinelPastTop(sentinel) && this.currentPage === 'modelLibrary'
      );
      this._renderLibraryStickyKeyBtn();
    },

    _syncLibraryStickyVisibility(visible) {
      const bar = document.getElementById('modelLibraryStickyBar');
      if (!bar) return;
      const onLibrary = this.currentPage === 'modelLibrary';
      const keep = bar.contains(document.activeElement) || this._libraryStickySearchActive;
      const shouldShow = onLibrary && (!!visible || (keep && !bar.hidden));
      if (shouldShow) this._positionLibraryStickyBar(bar);
      const wasVisible = bar.classList.contains('is-visible');
      if (shouldShow === wasVisible) return;
      bar.classList.toggle('is-visible', shouldShow);
      bar.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
      bar.hidden = !shouldShow;
      if (!shouldShow) this.closeLibraryStickyKeyMenu();
    },

    _resyncLibraryStickyByScroll() {
      const bar = document.getElementById('modelLibraryStickyBar');
      const sentinel = document.getElementById('modelLibraryStickySentinel');
      if (!bar || !sentinel || bar.contains(document.activeElement)) return;
      if (!this.librarySearch) this._libraryStickySearchActive = false;
      this._syncLibraryStickyVisibility(this._isStickySentinelPastTop(sentinel));
    },

    // 悬浮栏对齐内容区（侧栏宽度会随折叠/响应式变化，不写死）
    _positionLibraryStickyBar(bar) {
      const page = document.getElementById('modelLibraryPage');
      if (!page) return;
      const r = page.getBoundingClientRect();
      bar.style.setProperty('--ml-sticky-left', `${r.left}px`);
      bar.style.setProperty('--ml-sticky-width', `${r.width}px`);
    },

    _syncLibraryStickyControlsFromState() {
      const stickySearch = document.getElementById('libraryStickySearchInput');
      const mainSearch = document.getElementById('librarySearchInput');
      const value = this.librarySearch || '';
      if (stickySearch && stickySearch.value !== value) stickySearch.value = value;
      if (mainSearch && mainSearch.value !== value) mainSearch.value = value;

      const pairs = [
        ['libraryProviderFilter', 'libraryStickyProviderFilter', this.libraryProviderFilter || 'all'],
        ['librarySeriesFilter', 'libraryStickySeriesFilter', this.librarySeriesFilter || 'all'],
        ['libraryProviderTagFilter', 'libraryStickyProviderTagFilter', this.libraryProviderTagFilter || 'all'],
        ['libraryTestFilter', 'libraryStickyTestFilter', this.libraryTestFilter || 'all'],
        ['librarySort', 'libraryStickySort', this.librarySort || 'default'],
      ];
      for (const [mainId, stickyId, val] of pairs) {
        const mainEl = document.getElementById(mainId);
        const stickyEl = document.getElementById(stickyId);
        if (mainEl) mainEl.value = val;
        if (stickyEl) stickyEl.value = val;
      }

      // 保持「更多筛选」展开态与按钮高亮一致
      const mainOpen = document.getElementById('libraryAdvancedFilters')?.style.display !== 'none';
      if (mainOpen) this._setLibraryMoreFiltersOpen(true);
      else this._updateLibraryMoreFiltersButtons();

      this._renderLibraryStickyKeyBtn();
    },

    _renderLibraryStickyKeyBtn() {
      const wrap = document.getElementById('libraryStickyKeyWrap');
      const btn = document.getElementById('libraryStickyKeyBtn');
      if (!wrap || !btn) return;

      const keys = this._libraryKeys || [];
      if (!keys.length) {
        wrap.style.display = 'none';
        this.closeLibraryStickyKeyMenu();
        return;
      }

      wrap.style.display = '';
      const key = this._getSelectedLibraryKey() || keys[0];
      const keyName = escapeHtml(key.name || 'API Key');
      const bindTarget = this._libraryBindTarget || 'default';
      const harnessBinding = bindTarget !== 'default' ? this._getKeyHarnessBinding(key, bindTarget) : null;
      const modelName = bindTarget !== 'default'
        ? (harnessBinding?.name || t('跟随默认'))
        : (key.current_model_name
          || (this._libraryCurrentModel && String(this._libraryCurrentModel.id) === String(key.current_model_id)
            ? this._libraryCurrentModel.name
            : '')
          || '');
      // 始终可点：打开 Key 工具气泡（含切换/定位/harness）
      const tip = bindTarget !== 'default'
        ? `${key.name || 'API Key'} · ${this._harnessLabel(bindTarget)}${modelName ? ' → ' + modelName : ''}${t('（点击打开菜单）')}`
        : `${key.name || 'API Key'}${modelName ? ' → ' + modelName : ''}${t('（点击打开菜单）')}`;

      btn.disabled = false;
      btn.setAttribute('aria-haspopup', 'menu');
      btn.title = tip;
      btn.onclick = (e) => this.toggleLibraryStickyKeyOrBubble(e);
      setHTML(btn, `
        <span class="ml-sticky-key-name">${keyName}</span>
        ${bindTarget !== 'default'
          ? `<span class="blora-tag" data-variant="info">${this._harnessIconHtml(bindTarget, 12)} ${escapeHtml(this._harnessLabel(bindTarget))}</span>`
          : ''}
        ${modelName
          ? `<span class="blora-tag" data-variant="neutral">${escapeHtml(modelName)}</span>`
          : `<span class="blora-tag" data-variant="danger">${t('未绑定')}</span>`}
        <span class="ml-sticky-key-chevron" data-icon="chevron-down" aria-hidden="true"></span>
      `);
    },

    toggleLibraryStickyKeyOrBubble(event) {
      event?.stopPropagation();
      event?.preventDefault();
      // 多 Key 时仍可用原切换菜单；优先打开工具气泡（含 harness）
      const keyId = this._librarySelectedKeyId || this._libraryKeys?.[0]?.id;
      if (!keyId) return;
      this.closeLibraryStickyKeyMenu();
      this._openLibraryKeyBubble(keyId, event?.currentTarget || document.getElementById('libraryStickyKeyBtn'));
    },

    closeLibraryStickyKeyMenu() {
      const menu = document.getElementById('libraryStickyKeyMenu');
      const wrap = document.getElementById('libraryStickyKeyWrap');
      const btn = document.getElementById('libraryStickyKeyBtn');
      if (menu) menu.style.display = 'none';
      if (wrap) wrap.classList.remove('open');
      if (btn) btn.setAttribute('aria-expanded', 'false');
      if (this._libraryStickyKeyMenuCloser) {
        document.removeEventListener('click', this._libraryStickyKeyMenuCloser);
        this._libraryStickyKeyMenuCloser = null;
      }
    },

    async _expandProviderForSelectedKey(keyId) {
      const key = this._libraryKeys.find(k => k.id === keyId);
      if (!key || !key.current_model_id || !this._libraryData?.teams) return;
      if (this._libraryLocatingModel) return;

      const modelId = key.current_model_id;
      this._libraryLocatingModel = true;
      try {
        // 1) 已加载明细的供应商：直接定位，绝不批量加载
        for (const team of this._libraryData.teams) {
          for (const provider of team.providers || []) {
            if (!provider.models_loaded) continue;
            const found = (provider.models || []).find(m => String(m.model_id || m.id) === String(modelId));
            if (found) {
              await this._revealModelInProvider(team, provider, modelId);
              return;
            }
          }
        }

        // 2) 通过模型信息拿到 provider_id，只展开对应的那一个供应商
        let providerId = null;
        try {
          const res = await fetch(`/api/user/models/${encodeURIComponent(modelId)}/info`);
          if (res.ok) {
            const info = await res.json();
            providerId = info.provider_id || info.provider || null;
          }
        } catch (_) { /* ignore */ }

        if (!providerId) {
          this.showToast(t('无法定位该 Key 绑定的模型'), 'error');
          return;
        }

        // 优先个人 Team / 默认 Team，再找第一个包含该供应商的 Team
        const candidates = [];
        for (const team of this._libraryData.teams) {
          const provider = (team.providers || []).find(p => String(p.provider_id) === String(providerId));
          if (provider) candidates.push({ team, provider });
        }
        if (!candidates.length) {
          this.showToast(t('绑定模型所在供应商当前不可见（可能已隐藏）'), 'info');
          return;
        }
        candidates.sort((a, b) => {
          const score = (t) => (t.is_personal ? 2 : 0) + (t.is_default ? 1 : 0);
          return score(b.team) - score(a.team);
        });

        const { team, provider } = candidates[0];
        await this._revealModelInProvider(team, provider, modelId);
      } finally {
        this._libraryLocatingModel = false;
      }
    },

    async _revealModelInProvider(team, provider, modelId) {
      const teamId = team.team_id;
      const providerId = provider.provider_id;
      const selector = `.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`;

      let providerEl = document.querySelector(selector);
      if (!providerEl) return;

      // 展开所属 Team
      const teamEl = providerEl.closest('.model-library-team');
      if (teamEl) teamEl.classList.remove('collapsed');

      providerEl.classList.remove('collapsed');

      // 按需加载该供应商（仅此一个）
      if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
        await this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        providerEl = document.querySelector(selector) || providerEl;
        providerEl.classList.remove('collapsed');
      }

      // 当前页找不到时，用模型名搜索该供应商分页
      let found = (provider.models || []).find(m => String(m.model_id || m.id) === String(modelId));
      if (!found) {
        const prevSearch = this.librarySearch;
        // 临时带 search 拉该供应商（不影响全局搜索模式：直接用 provider models API）
        try {
          const params = new URLSearchParams({
            page: '1',
            limit: String(this._libraryProviderPageSize || 50),
            search: String(modelId)
          });
          const res = await fetch(
            `/api/user/team/${encodeURIComponent(teamId)}/provider/${encodeURIComponent(providerId)}/models?${params}`
          );
          if (res.ok) {
            const data = await res.json();
            const hit = (data.models || []).find(m => String(m.model_id || m.id) === String(modelId));
            if (hit) {
              // 合并进当前列表以便渲染
              provider.models = data.models || [];
              provider.models_loaded = true;
              provider.models_page = data.pagination?.page || 1;
              provider.pagination = data.pagination;
              provider.models_query_key = null; // 标记为定位临时结果，避免污染默认缓存键
              this._renderProviderModelsInto(providerEl, provider, team);
              found = hit;
            }
          }
        } catch (_) { /* ignore */ }
        this.librarySearch = prevSearch;
      } else {
        this._renderProviderModelsInto(providerEl, provider, team);
      }

      // 滚动到模型
      requestAnimationFrame(() => {
        setTimeout(() => {
          const modelEl = document.querySelector(
            `.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"] .model-library-item[data-model-id="${CSS.escape(String(modelId))}"]`
          ) || document.querySelector(`.model-library-item[data-model-id="${CSS.escape(String(modelId))}"]`);
          if (modelEl) modelEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 120);
      });
    },

    async selectModel(modelId) {
      // 确保有可用 Key；优先使用顶部当前 Key，避免二次弹窗
      if (!this._libraryKeys?.length) {
        await this._loadLibraryKeys();
      }

      if (!this._libraryKeys?.length) {
        // Key 被全部关闭与从未创建 Key 的引导文案不同
        this.showToast(this._libraryNoAiKeys ? t('请先为 API Key 开放 AI 接口权限') : this._libraryAllKeysClosed ? t('API Key 已全部关闭，请先启用') : t('请先创建 API Key'), 'error');
        this.navigateTo('apiKeys');
        return;
      }

      let keyId = this._librarySelectedKeyId;
      if (!keyId || !this._libraryKeys.some(k => k.id === keyId)) {
        keyId = this._libraryKeys[0].id;
        this._librarySelectedKeyId = keyId;
        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
      }

      await this.applyModelToKey(keyId, modelId);
    },

    async applyModelToKey(keyId, modelId) {
      const bindTarget = this._libraryBindTarget || 'default';
      if (bindTarget !== 'default') {
        return this.applyHarnessModelToKey(keyId, bindTarget, modelId);
      }

      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId })
        });
        if (res.ok) {
          await this._setCurrentModelLocally(modelId, { toastLabel: null });

          // 更新本地 Key 数据的当前模型/供应商，让顶部信息卡片与芯片同步更新
          const current = this._libraryCurrentModel || {};
          const modelName = current.name || '';
          const keyObj = this._libraryKeys.find(k => k.id === keyId);
          if (keyObj) {
            keyObj.current_model_name = modelName;
            keyObj.current_model_id = modelId;
            keyObj.current_model_provider_name = current.provider_name || '';
            keyObj.current_model_test_ok = current.test_ok ?? null;
            keyObj.current_model_test_latency_ms = current.test_latency_ms ?? null;
            keyObj.current_model_test_tokens_per_second = current.test_tokens_per_second ?? null;
            keyObj.current_model_test_tested_at = current.test_tested_at ?? null;
          }
          // 绑定后保持该 Key 为当前选中
          this._librarySelectedKeyId = keyId;
          this._renderLibraryKeySelector();
          this._updateLibraryBindingBar();
          this.showToast(`${t('已绑定：')}${modelName || modelId}`, 'success');
        } else {
          const err = await res.json().catch(() => ({}));
          console.error(t('[模型库] 应用模型失败:'), err);
          this.showToast(err.error || t('设置失败'), 'error');
        }
      } catch (error) {
        console.error(t('[模型库] 设置模型异常:'), error);
        this.showToast(t('设置失败'), 'error');
      }
    },

    async openLibraryRequestModelBindingDialog(editRequestModelName = '', editHarness = '') {
      const keyId = this._librarySelectedKeyId;
      if (!keyId) return;
      try {
        const response = await fetch(`/api/user/api-keys/${keyId}/request-model-bindings`, { credentials: 'same-origin' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('加载失败'));
        const key = this._libraryKeys.find(item => String(item.id) === String(keyId));
        const models = Array.isArray(data.models) ? data.models : [];
        const harnesses = Array.isArray(data.available_harnesses) ? data.available_harnesses : [];
        const modelLabel = id => models.find(item => String(item.id) === String(id))?.name || String(id || '');
        const harnessLabel = id => harnesses.find(item => item.id === id)?.label || String(id || '');
        const draft = (Array.isArray(data.bindings) ? data.bindings : [])
          .map(item => ({ request_model_name: String(item.request_model_name || ''), harness: item.harness || null, model_id: String(item.model_id || '') }));
        let editIndex = editRequestModelName
          ? draft.findIndex(item => item.request_model_name.toLowerCase() === editRequestModelName.toLowerCase() && (item.harness || '') === (editHarness || ''))
          : -1;
        const nameSuggestions = [...new Set(models.flatMap(item => [item.id, item.name, item.alias, item.upstream_model_id]).filter(Boolean))];
        const harnessOptions = harnesses.map(item => `<blora-option value="${escapeHtml(item.id)}">${escapeHtml(item.label)}</blora-option>`).join('');
        const modelOptions = models.map(item => `<blora-option value="${escapeHtml(item.id)}">${escapeHtml(item.name || item.id)} · ${escapeHtml(item.id)}</blora-option>`).join('');

        const dialog = Dialog.showModal({
          title: t('请求模型名映射'),
          width: 'min(620px, 96vw)',
          content: `<div class="ml-request-bindings lg-scope">
            <p class="ml-request-bindings-hint">${escapeHtml(t('客户端请求的 model 名称命中规则时改走指定模型；Harness 专属规则优先于「所有 Harness」规则。'))}</p>
            <div class="ml-request-bindings-list" id="mlRequestBindingRows" role="list"></div>
            <div class="ml-request-binding-form" id="mlRequestBindingForm">
              <div class="ml-request-binding-form-heading" id="mlRequestBindingFormHeading">${escapeHtml(t('新增规则'))}</div>
              <label>${escapeHtml(t('作用范围'))}<blora-select id="mlRequestBindingHarness" aria-label="${escapeHtml(t('作用范围'))}"><blora-option value="">${escapeHtml(t('所有 Harness'))}</blora-option>${harnessOptions}</blora-select></label>
              <label>${escapeHtml(t('请求 model 名称'))}<input class="blora-input" type="text" id="mlRequestBindingName" list="mlRequestBindingNames" maxlength="255" placeholder="例如 fast-chat" autocomplete="off"><datalist id="mlRequestBindingNames">${nameSuggestions.map(value => `<option value="${escapeHtml(value)}"></option>`).join('')}</datalist></label>
              <label>${escapeHtml(t('映射目标模型'))}<blora-select id="mlRequestBindingTarget" aria-label="${escapeHtml(t('映射目标模型'))}"><blora-option value="">${escapeHtml(t('选择目标模型'))}</blora-option>${modelOptions}</blora-select></label>
              <p class="ml-request-binding-error" id="mlRequestBindingError" role="alert" hidden></p>
              <div class="ml-request-binding-form-actions">
                <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="mlRequestBindingApply">${escapeHtml(t('添加到列表'))}</button>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" id="mlRequestBindingReset" hidden>${escapeHtml(t('取消编辑'))}</button>
              </div>
            </div>
          </div>`,
          footer: `
            <button type="button" class="blora-button" data-variant="outline" id="mlRequestBindingCancel">${escapeHtml(t('取消'))}</button>
            <button type="button" class="blora-button" data-variant="primary" id="mlRequestBindingSave">${escapeHtml(t('保存映射'))}</button>
          `,
        });
        const root = dialog.element;
        root.classList.add('lg-scope');
        const rowsEl = root.querySelector('#mlRequestBindingRows');
        const formHeading = root.querySelector('#mlRequestBindingFormHeading');
        const harnessSelect = root.querySelector('#mlRequestBindingHarness');
        const nameInput = root.querySelector('#mlRequestBindingName');
        const targetSelect = root.querySelector('#mlRequestBindingTarget');
        const errorEl = root.querySelector('#mlRequestBindingError');
        const applyBtn = root.querySelector('#mlRequestBindingApply');
        const resetBtn = root.querySelector('#mlRequestBindingReset');
        const cancelBtn = root.querySelector('#mlRequestBindingCancel');
        const saveBtn = root.querySelector('#mlRequestBindingSave');
        let busy = false;

        const showError = message => {
          errorEl.textContent = message || '';
          errorEl.hidden = !message;
        };
        const fillForm = () => {
          const binding = draft[editIndex];
          harnessSelect.value = binding?.harness || '';
          nameInput.value = binding?.request_model_name || '';
          targetSelect.value = binding?.model_id || '';
          formHeading.textContent = binding ? t('编辑规则') : t('新增规则');
          applyBtn.textContent = binding ? t('更新到列表') : t('添加到列表');
          resetBtn.hidden = !binding;
          showError('');
        };
        const renderRows = () => {
          if (!draft.length) {
            rowsEl.innerHTML = `<div class="ml-request-bindings-empty">${escapeHtml(t('还没有规则。新增后，客户端请求对应 model 名称时会改走映射模型。'))}</div>`;
            return;
          }
          rowsEl.innerHTML = draft.map((item, index) => `
            <div class="ml-request-binding-row${index === editIndex ? ' is-editing' : ''}" role="listitem">
              <div class="ml-request-binding-main">
                <span class="ml-request-binding-name">${escapeHtml(item.request_model_name)}</span>
                <span class="ml-request-binding-scope">${escapeHtml(item.harness ? `${t('仅')} ${harnessLabel(item.harness)}` : t('所有 Harness'))}</span>
                <span class="ml-request-binding-target" title="${escapeHtml(modelLabel(item.model_id))}">→ ${escapeHtml(modelLabel(item.model_id))}</span>
              </div>
              <div class="ml-request-binding-actions">
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-binding-action="edit" data-index="${index}">${escapeHtml(t('编辑'))}</button>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-binding-action="remove" data-index="${index}">${escapeHtml(t('移除'))}</button>
              </div>
            </div>`).join('');
        };
        const render = () => {
          renderRows();
          fillForm();
        };

        rowsEl.addEventListener('click', event => {
          const button = event.target.closest('[data-binding-action]');
          if (!button || busy) return;
          const index = Number(button.dataset.index);
          if (!Number.isInteger(index) || !draft[index]) return;
          if (button.dataset.bindingAction === 'edit') {
            editIndex = index;
            render();
            nameInput.focus({ preventScroll: true });
            return;
          }
          draft.splice(index, 1);
          if (editIndex === index) editIndex = -1;
          else if (editIndex > index) editIndex -= 1;
          render();
        });
        applyBtn.addEventListener('click', () => {
          if (busy) return;
          const name = nameInput.value.trim();
          const harness = harnessSelect.value || null;
          const modelId = targetSelect.value;
          if (!name) return showError(t('请填写请求 model 名称'));
          if (!modelId) return showError(t('请选择目标模型'));
          if (/[\u0000-\u001f\u007f]/.test(name)) return showError(t('请求名不能包含控制字符'));
          if (/^fusion(?:$|[:/])/i.test(name)) return showError(t('请求名不能与 Fusion 路由名称冲突'));
          const duplicate = draft.findIndex((item, index) => index !== editIndex
            && item.request_model_name.toLowerCase() === name.toLowerCase()
            && (item.harness || null) === harness);
          if (duplicate !== -1) return showError(t('该作用范围下已存在同名规则，请直接编辑那一条'));
          const next = { request_model_name: name, harness, model_id: modelId };
          if (editIndex >= 0) draft[editIndex] = next;
          else draft.push(next);
          editIndex = -1;
          render();
        });
        resetBtn.addEventListener('click', () => {
          editIndex = -1;
          render();
        });
        cancelBtn.addEventListener('click', () => dialog.close());
        saveBtn.addEventListener('click', async () => {
          if (busy) return;
          busy = true;
          saveBtn.disabled = true;
          try {
            const res = await fetch(`/api/user/api-keys/${keyId}/request-model-bindings`, {
              method: 'PUT',
              credentials: 'same-origin',
              headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ bindings: draft.map(item => ({ request_model_name: item.request_model_name, harness: item.harness, model_id: item.model_id })) }),
            });
            const result = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(result.error || t('保存失败'));
            const saved = Array.isArray(result.bindings) ? result.bindings : [];
            if (key) {
              key.request_model_bindings = saved.map(item => ({
                request_model_name: item.requestModelName,
                harness: item.harness || null,
                model_id: item.modelId,
                name: modelLabel(item.modelId),
              }));
            }
            this._updateLibraryBindingBar();
            this.showToast(t('请求模型名映射已保存'), 'success');
            dialog.close();
          } catch (error) {
            showError(error.message || t('保存失败'));
          } finally {
            busy = false;
            saveBtn.disabled = false;
          }
        });

        render();
      } catch (error) {
        this.showToast(error.message || t('加载映射配置失败'), 'error');
      }
    },

    async applyHarnessModelToKey(keyId, harnessId, modelId) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/harness-models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ harness: harnessId, modelId })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          console.error(t('[模型库] Harness 绑定失败:'), err);
          this.showToast(err.error || t('设置失败'), 'error');
          return;
        }
        const data = await res.json().catch(() => ({}));
        const modelInfo = await this._resolveLibraryModelInfo(modelId);
        const keyObj = this._libraryKeys.find(k => k.id === keyId);
        if (keyObj) {
          if (!Array.isArray(keyObj.harness_models)) keyObj.harness_models = [];
          const entry = {
            harness: harnessId,
            model_id: modelId,
            name: data.name || modelInfo.name || modelId,
            provider_name: data.provider_name || modelInfo.provider_name || ''
          };
          const idx = keyObj.harness_models.findIndex(h => h.harness === harnessId);
          if (idx >= 0) keyObj.harness_models[idx] = entry;
          else keyObj.harness_models.push(entry);
        }
        this._librarySelectedKeyId = keyId;
        // 保持 harness 绑定模式，方便连续调整
        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
        this.showToast(`${t('已为')}${this._harnessLabel(harnessId)}${t('绑定：')}${data.name || modelInfo.name || modelId}`, 'success');
      } catch (error) {
        console.error(t('[模型库] Harness 绑定异常:'), error);
        this.showToast(t('设置失败'), 'error');
      }
    },

    async _resolveLibraryModelInfo(modelId) {
      let selectedModel = null;
      let providerName = '';
      if (this._libraryGlobalSearchResults?.models) {
        selectedModel = this._libraryGlobalSearchResults.models.find(
          m => String(m.model_id || m.id) === String(modelId)
        );
        if (selectedModel) providerName = selectedModel.provider_name || '';
      }
      if (!selectedModel && this._libraryData) {
        for (const team of this._libraryData.teams || []) {
          for (const provider of team.providers || []) {
            selectedModel = (provider.models || []).find(m => String(m.model_id) === String(modelId));
            if (selectedModel) {
              providerName = selectedModel.provider_name || provider.provider_name || '';
              break;
            }
          }
          if (selectedModel) break;
        }
      }
      if (!selectedModel) {
        try {
          const res = await fetch(`/api/user/models/${encodeURIComponent(modelId)}/info`);
          if (res.ok) {
            selectedModel = await res.json();
            providerName = selectedModel.provider_name || '';
          }
        } catch (e) { /* ignore */ }
      } else if (!providerName) {
        providerName = selectedModel.provider_name || '';
      }
      return selectedModel
        ? {
            id: selectedModel.model_id || selectedModel.id || modelId,
            name: selectedModel.name || modelId,
            provider_name: providerName || selectedModel.provider_name || '',
            test_ok: selectedModel.test_ok ?? null,
            test_latency_ms: selectedModel.test_latency_ms ?? null,
            test_tokens_per_second: selectedModel.test_tokens_per_second ?? null,
            test_tested_at: selectedModel.test_tested_at ?? null
          }
        : { id: modelId, name: modelId, provider_name: '' };
    },

    async _setCurrentModelLocally(modelId, options = {}) {
      const info = await this._resolveLibraryModelInfo(modelId);
      this._libraryCurrentModel = info;
      this._refreshExpandedProviderLists();
      this._updateLibraryBindingBar();
      if (options.toastLabel !== null) {
        this.showToast(`${t('已绑定：')}${info.name}`, 'success');
      }
    },

    async confirmSelectKey() {
      console.log(t('[模型库] 确认选择 Key'));
      const selected = document.querySelector('input[name="selectKeyRadio"]:checked');
      console.log(t('[模型库] 选中的 Key:'), selected);
      if (!selected) { alert(t('请选择一个 API Key')); return; }

      const keyId = parseInt(selected.value);
      const modelId = this._selectingModelId;
      console.log(t('[模型库] 准备应用模型:'), { keyId, modelId });

      await this.applyModelToKey(keyId, modelId);
      this.closeModals();
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
