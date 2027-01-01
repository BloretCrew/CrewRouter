// public/js/app/model-library-01-filters.js — 控制台模型库筛选器（基于共享 ModelLibraryFilterBar 重写）
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _mlOptionsFor(select, html) {
      if (!select || select.tagName !== 'BLORA-SELECT') return html;
      return html.replace(/<option /g, '<blora-option ').replace(/<\/option>/g, '</blora-option>');
    },

    _ensureLibraryFilterBar() {
      if (this._libraryFilterBar) return this._libraryFilterBar;
      const host = document.getElementById('modelLibraryFilters');
      if (!host || typeof window.ModelLibraryFilterBar !== 'function') return null;

      const bar = new window.ModelLibraryFilterBar({
        container: host,
        t: (k) => t(k),
        hashPrefix: '#modelLibrary',
        searchLabel: '搜索模型',
        searchPlaceholder: '搜索模型、供应商、Team...',
        defaults: {
          q: '',
          sort: 'default',
          provider: 'all',
          series: 'all',
          tag: 'all',
          test: 'all',
          performance: 'any',
          team: 'all',
          format: 'all',
          starred: '',
          free: ''
        },
        labels: {
          starred: '星标',
          free: '价格'
        },
        quickChips: [],
        sortOptions: [
          { value: 'default', label: '默认 / 自定义排序' },
          { value: 'price_asc', label: '价格低→高' },
          { value: 'price_desc', label: '价格高→低' },
          { value: 'name_asc', label: '名称 A-Z' },
          { value: 'name_desc', label: '名称 Z-A' },
          { value: 'performance_ttft_asc', label: '首 token 最快' },
          { value: 'performance_total_asc', label: '总耗时最短' },
          { value: 'performance_tps_desc', label: '持续吞吐最高' },
          { value: 'test_latency_asc', label: '测试最快' },
          { value: 'test_latency_desc', label: '测试最慢' },
          { value: 'test_tps_desc', label: '测试吞吐最高' }
        ],
        advancedFields: [
          {
            key: 'team',
            label: 'Team',
            allLabel: '全部 Team',
            visible: () => (this._libraryData?.teams?.length || 0) > 1
          },
          { key: 'provider', label: '供应商', allLabel: '全部供应商' },
          { key: 'series', label: '系列', allLabel: '全部系列' },
          { key: 'tag', label: '供应商标签', allLabel: '全部标签' },
          {
            key: 'format',
            label: '协议格式',
            allLabel: '全部格式',
            options: [
              { value: 'openai', label: 'Chat Completions' },
              { value: 'responses', label: 'Responses' },
              { value: 'anthropic', label: 'Anthropic' },
              { value: 'gemini', label: 'Gemini' }
            ]
          },
          {
            key: 'test',
            label: '测试状态',
            allLabel: '全部状态',
            options: [
              { value: 'pass', label: '测试通过' },
              { value: 'fail', label: '测试失败' },
              { value: 'untested', label: '未测试' }
            ]
          },
          {
            key: 'performance',
            label: '性能数据',
            allLabel: '全部性能状态',
            options: [
              { value: 'ok', label: '样本充足' },
              { value: 'insufficient', label: '样本不足' },
              { value: 'no_data', label: '无数据' }
            ]
          }
        ],
        stickyRightHtml: `
          <div class="model-library-sticky-key-wrap" id="libraryStickyKeyWrap" style="display:none;">
            <button type="button" id="libraryStickyKeyBtn" class="blora-button model-library-sticky-key" data-variant="outline" aria-haspopup="menu" aria-expanded="false" onclick="app.toggleLibraryStickyKeyOrBubble(event)">
              <span class="sticky-key-name">API Key</span>
            </button>
          </div>`,
        onChange: (state) => {
          this._syncLibraryFilterStateFromBar(state);
          this.filterAndRenderModelLibrary();
        }
      });

      bar.mount();
      this._libraryFilterBar = bar;
      this._syncLibraryFilterStateFromBar(bar.getState());
      return bar;
    },

    _syncLibraryFilterStateFromBar(state) {
      const s = state || {};
      this.librarySearch = s.q || '';
      this.libraryProviderFilter = s.provider || 'all';
      this.librarySeriesFilter = s.series || 'all';
      this.libraryTestFilter = s.test || 'all';
      this.libraryPerformanceFilter = s.performance || 'any';
      this.libraryProviderTagFilter = s.tag || 'all';
      this.librarySort = s.sort || 'default';
      this.libraryTeamFilter = s.team || 'all';
      this.libraryFormatFilter = s.format || 'all';
      this.libraryStarredOnly = s.starred === '1';
      this.libraryFreeOnly = s.free === '1';
    },

    _populateProviderTagFilter() {
      const tags = this._providerTags || [];
      const bar = this._ensureLibraryFilterBar();
      const values = ['all', ...tags.map(tg => `tag:${tg.id}`)];
      const keepValue = values.includes(this.libraryProviderTagFilter) ? this.libraryProviderTagFilter : 'all';
      this.libraryProviderTagFilter = keepValue;
      if (bar) {
        bar.setOptions('tag', tags.map(tg => ({ value: `tag:${tg.id}`, label: tg.name })));
        if (bar.getState().tag !== keepValue) {
          bar.setState({ tag: keepValue }, { silent: true, syncHash: false });
        }
      }
    },

    _rebuildSeriesFilter() {
      const series = new Map();
      for (const option of this._libraryData?.available_series_options || []) {
        if (!option) continue;
        const value = typeof option === 'string' ? option : String(option.value || option.name || option.label || '');
        if (!value) continue;
        series.set(value, {
          value,
          label: typeof option === 'string' ? option : String(option.label || option.name || value),
          name: typeof option === 'object' ? (option.name || value) : value,
          series: typeof option === 'object' ? (option.series || option.model_series || value) : value,
          model_series: typeof option === 'object' ? (option.model_series || option.series || value) : value,
          model_id: typeof option === 'object' ? (option.model_id || '') : '',
          upstream_model_id: typeof option === 'object' ? (option.upstream_model_id || '') : '',
          provider_name: typeof option === 'object' ? (option.provider_name || '') : '',
          provider_base_url: typeof option === 'object' ? (option.provider_base_url || '') : '',
          series_icon_url: typeof option === 'object' ? (option.series_icon_url || option.icon_url || '') : '',
          icon_url: typeof option === 'object' ? (option.icon_url || '') : ''
        });
      }
      for (const name of this._libraryData?.available_series || []) {
        if (name && !series.has(name)) series.set(name, { value: name, label: name, series_icon_url: '' });
      }
      if (this._libraryData) {
        const selectedProvider = this.libraryProviderFilter;
        const selectedTeam = this.libraryTeamFilter;
        for (const team of this._libraryData.teams || []) {
          if (selectedTeam && selectedTeam !== 'all' && String(team.team_id) !== String(selectedTeam)) continue;
          for (const p of team.providers || []) {
            if (selectedProvider && selectedProvider !== 'all' && p.provider_name !== selectedProvider) continue;
            if (p.models_loaded) {
              for (const m of p.models || []) {
                if (m.series && !series.has(m.series)) {
                  series.set(m.series, {
                    ...m,
                    value: m.series,
                    label: m.series,
                    name: m.name || m.series,
                    series: m.series,
                    model_series: m.series,
                    model_id: m.model_id || m.id || '',
                    upstream_model_id: m.upstream_model_id || '',
                    provider_name: m.provider_name || '',
                    provider_base_url: m.provider_base_url || '',
                    series_icon_url: m.series_icon_url || '',
                    icon_url: m.icon_url || ''
                  });
                }
              }
            }
          }
        }
      }
      const bar = this._ensureLibraryFilterBar();
      if (bar) {
        const sorted = [...series.values()].sort((a, b) => a.label.localeCompare(b.label));
        bar.setOptions('series', sorted);
      }
    },

    _shouldUseLibraryGlobalSearch() {
      return !!(this.librarySearch || '').trim() ||
        (this.librarySeriesFilter && this.librarySeriesFilter !== 'all') ||
        (this.libraryTestFilter && this.libraryTestFilter !== 'all') ||
        (this.libraryPerformanceFilter && this.libraryPerformanceFilter !== 'all' && this.libraryPerformanceFilter !== 'any') ||
        (this.librarySort && this.librarySort !== 'default') ||
        !!this.libraryStarredOnly ||
        !!this.libraryFreeOnly;
    },

    _buildLibraryGlobalSearchParams(page = 1) {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('limit', '30');
      const q = (this.librarySearch || '').trim();
      if (q) params.set('q', q);
      if (this.libraryTeamFilter && this.libraryTeamFilter !== 'all') {
        params.set('team_id', this.libraryTeamFilter);
      }
      if (this.libraryProviderFilter && this.libraryProviderFilter !== 'all') {
        params.set('provider', this.libraryProviderFilter);
      }
      if (this.libraryFormatFilter && this.libraryFormatFilter !== 'all') {
        params.set('format', this.libraryFormatFilter);
      }
      if (this.librarySeriesFilter && this.librarySeriesFilter !== 'all') {
        params.set('series', this.librarySeriesFilter);
      }
      if (this.libraryTestFilter && this.libraryTestFilter !== 'all') {
        params.set('test', this.libraryTestFilter);
      }
      if (this.libraryPerformanceFilter && this.libraryPerformanceFilter !== 'any') {
        params.set('performance', this.libraryPerformanceFilter);
      }
      if (this.libraryProviderTagFilter && this.libraryProviderTagFilter !== 'all') {
        params.set('tag', this.libraryProviderTagFilter);
      }
      if (this.libraryStarredOnly) params.set('starred', '1');
      if (this.libraryFreeOnly) params.set('free', '1');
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
      this._libraryGlobalSearchAbort?.abort?.();
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      this._libraryGlobalSearchAbort = controller;
      if (container) {
        container.setAttribute('aria-busy', 'true');
        container.classList.add('ml-search-pending');
        const hasExisting = !!container.querySelector?.('.model-library-team');
        if (page === 1 && !hasExisting) {
          setHTML(container, '<div class="empty-state" style="padding:40px 20px;text-align:center;"><p style="color:var(--muted-foreground);margin:0;">' + t('搜索中...') + '</p></div>');
        }
      }
      try {
        const res = await fetch(`/api/user/model-library/search?${this._buildLibraryGlobalSearchParams(page).toString()}`, controller ? { signal: controller.signal } : undefined);
        if (!res.ok) throw new Error(t('搜索失败'));
        const data = await res.json();
        if (seq !== this._libraryGlobalSearchSeq) return;
        if (!this._shouldUseLibraryGlobalSearch()) return;

        this._libraryGlobalSearchMode = true;
        this._libraryGlobalSearchResults = data;
        this._invalidateLibraryModelInfoLookup?.();
        this._renderLibraryGlobalSearchResults(data);
        const total = data.pagination?.total ?? (data.models || []).length;
        const summary = `${t('找到')} ${total} ${t('个模型')}`;
        this._libraryFilterBar?.setResultCount(summary);
        if (countEl) {
          countEl.hidden = false;
          if (countEl.textContent !== summary) countEl.textContent = summary;
        }
      } catch (e) {
        if (seq !== this._libraryGlobalSearchSeq || e?.name === 'AbortError') return;
        console.warn(t('[模型库] 全局搜索失败:'), e);
        if (container && !container.querySelector?.('.model-library-team')) {
          setHTML(container, '<div class="empty-state" style="padding:40px 20px;text-align:center;"><p style="color:var(--destructive);margin:0;">' + t('搜索失败，请重试') + '</p></div>');
        }
      } finally {
        if (seq === this._libraryGlobalSearchSeq && container) {
          container.removeAttribute('aria-busy');
          container.classList.remove('ml-search-pending');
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
            <p style="font-size:13px;color:var(--muted-foreground);margin:8px 0 14px;opacity:0.7;">${t('试试调整关键词，或点击清空筛选重置条件')}</p>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._libraryFilterBar?.reset()">${t('清空筛选')}</button>
          </div>`);
        return;
      }

      // 自动路由模型归入独立的「自动路由」分组，普通模型仍按 Team 分组
      const autoModels = [];
      const teamMap = new Map();
      for (const model of models) {
        if (model.is_auto_system) {
          autoModels.push(model);
          continue;
        }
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
      const groups = [];
      if (autoModels.length) {
        groups.push({
          searchKey: '__auto_route__',
          title: t('自动路由'),
          isAutoRoute: true,
          is_personal: false,
          is_default: false,
          models: autoModels
        });
      }
      for (const team of teamMap.values()) {
        groups.push({ ...team, searchKey: `team:${team.team_id}`, title: team.team_name, isAutoRoute: false });
      }

      const groupHeaderInner = group => `
              <h3>${escapeHtml(group.title)}</h3>
              ${group.is_personal ? '<span class="blora-badge" data-variant="neutral">' + t('个人') + '</span>' : ''}
              ${group.is_default ? '<span class="blora-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
              <div style="flex:1;"></div>
              <span class="ml-provider-model-count">${group.models.length} ${t('个结果')}</span>`;
      const groupCardOptions = (group, model) => group.isAutoRoute
        ? { showProvider: false }
        : { subtitle: model.provider_name ? `${t('供应商')}: ${model.provider_name}` : '' };

      const groupsHtml = groups.map(group => {
        const items = group.models.map(model => {
          const isDisabled = model.provider_enabled === false;
          return this._renderModelLibraryItem(model, group, currentModel, isDisabled, groupCardOptions(group, model));
        }).join('');
        return `
          <div class="model-library-team model-search-team" data-search-team-id="${escapeHtml(String(group.searchKey))}">
            <div class="model-library-team-header ml-starred-header">${groupHeaderInner(group)}</div>
            <div class="model-library-list ml-model-search-list">${items}</div>
          </div>`;
      }).join('');

      let paginationHtml = '';
      if (pagination.total_pages > 1) {
        const page = pagination.page || 1;
        paginationHtml = `
          <div class="model-library-pagination" style="margin-top:12px;" data-search-pagination="1">
            <button class="model-library-page-btn" ${pagination.has_prev ? '' : 'disabled'}
              onclick="app.loadLibraryGlobalSearchPage(${page - 1})">${t('上一页')}</button>
            <span class="model-library-page-summary">${t('第')} ${page} / ${pagination.total_pages} ${t('页 · 共')} ${pagination.total} ${t('个')}</span>
            <button class="model-library-page-btn" ${pagination.has_next ? '' : 'disabled'}
              onclick="app.loadLibraryGlobalSearchPage(${page + 1})">${t('下一页')}</button>
          </div>`;
      }

      if (typeof container.insertBefore !== 'function' || typeof this._mlReconcileList !== 'function') {
        setHTML(container, groupsHtml + paginationHtml);
        this.refreshModelTestResults?.();
        return;
      }

      // 增量协调分组和卡片，保留未变化的搜索结果节点，避免输入时全列表闪烁重排
      const specs = groups.map(group => {
        const teamSig = `${group.title}|${group.isAutoRoute ? 1 : 0}|${group.is_personal ? 1 : 0}|${group.is_default ? 1 : 0}|${group.models.length}`;
        return {
          key: `search-group:${group.searchKey}`,
          sig: '__search_team_outer__',
          teamSig,
          html: () => `
          <div class="model-library-team model-search-team" data-search-team-id="${escapeHtml(String(group.searchKey))}">
            <div class="model-library-team-header ml-starred-header">${groupHeaderInner(group)}</div>
            <div class="model-library-list ml-model-search-list"></div>
          </div>`
        };
      });
      if (paginationHtml) specs.push({ key: '__search_pager__', sig: paginationHtml, html: paginationHtml });

      const resolved = this._mlReconcileList(container, specs);
      for (let i = 0; i < groups.length; i++) {
        const groupEl = resolved[i];
        const group = groups[i];
        if (!groupEl || !groupEl.classList?.contains('model-search-team')) continue;
        if (groupEl._mlTeamHeaderSig !== specs[i].teamSig) {
          const header = groupEl.querySelector('.model-library-team-header');
          if (header) {
            setHTML(header, groupHeaderInner(group));
            groupEl._mlTeamHeaderSig = specs[i].teamSig;
          }
        }
        const listEl = groupEl.querySelector('.model-library-list');
        if (listEl) {
          const cardSpecs = group.models.map(model => {
            const isDisabled = model.provider_enabled === false;
            const options = groupCardOptions(group, model);
            return {
              key: `m:${model.model_id || model.id}`,
              sig: this._mlCardSig(model, group, currentModel, isDisabled, options),
              html: () => this._renderModelLibraryItem(model, group, currentModel, isDisabled, options)
            };
          });
          this._mlReconcileList(listEl, cardSpecs);
        }
      }
      this._scheduleIdleMultiplierBubbles?.();
      this._loadModelUptimeForIds?.(models.map(m => m.model_id || m.id));
      this.refreshModelTestResults?.();
    },

    loadLibraryGlobalSearchPage(page) {
      if (!this._shouldUseLibraryGlobalSearch()) return;
      this._runLibraryGlobalSearch(Math.max(1, parseInt(page, 10) || 1));
    },

    filterAndRenderModelLibrary() {
      if (!this._libraryData) return;
      this._renderAutoRouteSection?.();
      if (this.libraryReorderMode && !this._canUseLibraryReorderMode()) {
        this.libraryReorderMode = false;
        this._updateLibraryReorderButtons();
      }
      if (this.librarySectionEditMode && !this._canUseLibraryReorderMode()) {
        this.librarySectionEditMode = false;
        this._updateLibraryReorderButtons();
      }

      // 只要有搜索、模型级筛选或非默认排序，统一走服务端全局搜索，保证跨供应商排序与分页准确
      if (this._shouldUseLibraryGlobalSearch()) {
        if (!this._libraryGlobalSearchMode && !this._preSearchExpandedState) {
          const container = document.getElementById('modelLibraryContent');
          if (container?.querySelector?.('.model-library-team:not(.model-search-team)')) {
            this._preSearchExpandedState = this._captureLibraryExpandedState?.() || null;
          }
        }
        this._runLibraryGlobalSearch(1);
        return;
      }

      const wasGlobalSearch = this._libraryGlobalSearchMode;
      this._libraryGlobalSearchAbort?.abort?.();
      this._libraryGlobalSearchSeq = (this._libraryGlobalSearchSeq || 0) + 1;
      this._libraryGlobalSearchMode = false;
      this._libraryGlobalSearchResults = null;
      this._invalidateLibraryModelInfoLookup?.();

      const data = this._libraryData;
      const currentModel = this._libraryCurrentModel;
      const teamFilter = this.libraryTeamFilter || 'all';
      const provider = this.libraryProviderFilter || 'all';
      const formatFilter = (this.libraryFormatFilter || 'all').toLowerCase();
      const tagFilter = this.libraryProviderTagFilter || 'all';
      const showHidden = this.libraryShowHidden || !!this.librarySectionEditMode;

      const matchesTag = (tags) => {
        if (!tagFilter || tagFilter === 'all' || !tagFilter.startsWith('tag:')) return true;
        const filterTagId = parseInt(tagFilter.replace('tag:', ''), 10);
        return Array.isArray(tags) && tags.some(tg => tg.id === filterTagId);
      };

      const filtered = {
        ...data,
        starred_models: (data.starred_models || []).filter(m => {
          if (!showHidden && m.is_hidden) return false;
          if (teamFilter !== 'all' && String(m.team_id) !== String(teamFilter)) return false;
          if (provider !== 'all' && m.provider_name !== provider) return false;
          if (formatFilter !== 'all' && String(m.provider_format || '').toLowerCase() !== formatFilter) return false;
          if (!matchesTag(m.tags)) return false;
          return true;
        }),
        teams: (data.teams || [])
          .filter(team => teamFilter === 'all' || String(team.team_id) === String(teamFilter))
          .map(team => ({
            ...team,
            providers: (team.providers || [])
              .filter(p => {
                if (!showHidden && p.is_hidden) return false;
                if (provider !== 'all' && p.provider_name !== provider) return false;
                if (formatFilter !== 'all' && String(p.format || '').toLowerCase() !== formatFilter) return false;
                if (!matchesTag(p.tags)) return false;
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

      const countEl = document.getElementById('modelLibraryCount');
      const hasDirFilter = teamFilter !== 'all' || provider !== 'all' || tagFilter !== 'all' || formatFilter !== 'all';
      if (hasDirFilter) {
        let totalModels = 0;
        let totalProviders = 0;
        filtered.teams.forEach(tm => {
          totalProviders += tm.providers.length;
          tm.providers.forEach(p => {
            totalModels += p.model_count ?? p.visible_model_count ?? (p.models?.length || 0);
          });
        });
        const summary = `${totalProviders} ${t('个供应商')} · ${totalModels} ${t('个模型')}`;
        this._libraryFilterBar?.setResultCount(summary);
        if (countEl) {
          countEl.hidden = false;
          countEl.textContent = summary;
        }
      } else {
        this._libraryFilterBar?.setResultCount('');
        if (countEl) countEl.hidden = true;
      }

      const expandedState = (wasGlobalSearch && this._preSearchExpandedState)
        ? this._preSearchExpandedState
        : this._captureLibraryExpandedState();
      this._preSearchExpandedState = null;
      const nextModelIds = new Set([
        ...(filtered.starred_models || []).map(model => `${model.team_id}::${model.provider_id || model.provider || ''}::${model.model_id || model.id || ''}`),
        ...(filtered.teams || []).flatMap(team => (team.providers || []).flatMap(provider => (provider.models || []).map(model => `${team.team_id}::${provider.provider_id}::${model.model_id || model.id || ''}`)))
      ]);
      const removingCards = wasGlobalSearch ? [] : [...document.querySelectorAll('#modelLibraryContent .model-library-item[data-model-id]')]
        .filter(card => !nextModelIds.has(`${card.dataset.teamId}::${card.dataset.providerId}::${card.dataset.modelId}`));
      if (removingCards.length && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        const renderSeq = this._libraryRenderSeq = (this._libraryRenderSeq || 0) + 1;
        removingCards.forEach(card => card.classList.add('ml-content-removing'));
        setTimeout(() => {
          if (this._libraryRenderSeq !== renderSeq) return;
          this.renderModelLibrary(filtered, currentModel);
          this._restoreLibraryExpandedState(expandedState);
        }, 180);
        return;
      }
      this._libraryRenderSeq = (this._libraryRenderSeq || 0) + 1;
      this.renderModelLibrary(filtered, currentModel);
      this._restoreLibraryExpandedState(expandedState);
    },

    _ensureProviderModelsLoadedByName(providerName) {
      if (!this._libraryData) return;
      for (const team of this._libraryData.teams || []) {
        for (const p of team.providers || []) {
          if (p.provider_name === providerName && (!p.models_loaded || p.models_query_key !== this._getProviderModelsQueryKey(team, p))) {
            const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(p.provider_id))}"]`);
            if (providerEl && !providerEl.classList.contains('collapsed')) {
              this._loadProviderModels(team, p, providerEl, { page: 1, force: true });
            }
          }
        }
      }
    },

    _refreshExpandedProviderLists(mode) {
      if (mode === 'selection') {
        this._syncLibraryModelSelectionDom();
        return;
      }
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
      const starredEl = document.querySelector('#modelLibraryContent [data-starred-section]');
      if (starredEl && this._libraryData) {
        const wasCollapsed = starredEl.classList.contains('collapsed') || starredEl.classList.contains('collapsing');
        const wrap = document.createElement('div');
        setHTML(wrap, this._renderStarredModelsSection(this._libraryData.starred_models || [], this._libraryCurrentModel));
        const next = wrap.firstElementChild;
        if (next && wasCollapsed) {
          next.classList.add('collapsed');
          next.querySelector(':scope > .model-library-team-header[aria-expanded]')?.setAttribute?.('aria-expanded', 'false');
          next.querySelector(':scope > .model-library-list')?.setAttribute?.('aria-hidden', 'true');
        }
        if (next) starredEl.replaceWith(next);
      }
    },

    _syncLibraryModelSelectionDom() {
      const currentId = this._libraryCurrentModel?.id;
      const hasCurrent = currentId != null && String(currentId) !== '';
      const roots = [document.getElementById('modelLibraryContent'), document.getElementById('autoRouteSection')].filter(Boolean);
      if (!roots.length) return;
      const nextId = hasCurrent ? String(currentId) : '';
      const cssEscape = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape.bind(CSS)
        : value => String(value).replace(/["\\]/g, '\\$&');

      for (const root of roots) {
        root.querySelectorAll('.model-library-item.selected').forEach(item => {
          if (nextId && String(item.dataset.modelId || '') === nextId) return;
          item.classList.remove('selected');
        });
      }
      if (!nextId) return;
      for (const root of roots) {
        root.querySelectorAll(`.model-library-item[data-model-id="${cssEscape(nextId)}"]`).forEach(item => {
          item.classList.add('selected');
        });
      }
    },

    _sortPerformanceModels(list, field, direction) {
      if (!list || list.length < 2) return;
      const valueOf = m => {
        const perf = m?.performance;
        if (!perf || perf.state !== 'ok') return null;
        const value = Number(perf[field]?.p50 ?? NaN);
        return Number.isFinite(value) ? value : null;
      };
      list.sort((a, b) => {
        const av = valueOf(a);
        const bv = valueOf(b);
        if (av == null && bv == null) return 0;
        if (av == null) return 1;
        if (bv == null) return -1;
        return direction === 'desc' ? bv - av : av - bv;
      });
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

    _sortProviders() {},
    _getOriginalProvider(filteredProvider, teamId) {
      if (!this._libraryData || !filteredProvider) return null;
      const team = (this._libraryData.teams || []).find(t => String(t.team_id) === String(teamId));
      return team?.providers?.find(p => String(p.provider_id) === String(filteredProvider.provider_id)) || null;
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
