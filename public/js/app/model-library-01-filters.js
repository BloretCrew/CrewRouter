// public/js/app/model-library-01-filters.js — extracted model library methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
            <p style="font-size:15px;color:var(--muted-foreground);margin:0;">${t('没有符合条件的模型')}</p>
            <p style="font-size:13px;color:var(--muted-foreground);margin:8px 0 0;opacity:0.7;">${t('试试缩短关键词，或清空系列/测试筛选')}</p>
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
              <span class="ml-provider-model-count">${team.models.length} ${t('个结果')}</span>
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
              onclick="app.loadLibraryGlobalSearchPage(${page - 1})">${t('上一页')}</button>
            <span class="model-library-page-summary">${t('第')} ${page} / ${pagination.total_pages} ${t('页 · 共')} ${pagination.total} ${t('个')}</span>
            <button class="model-library-page-btn" ${pagination.has_next ? '' : 'disabled'}
              onclick="app.loadLibraryGlobalSearchPage(${page + 1})">${t('下一页')}</button>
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
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
