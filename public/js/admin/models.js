// public/js/admin/models.js — 90 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _adminModelJsString(value) {
      return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029')
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026');
    },

    _bindAdminModelsListDelegation() {
      if (this._adminModelsListDelegated) return;
      const root = document.getElementById('adminModelsList');
      if (!root) return;
      this._adminModelsListDelegated = true;

      root.addEventListener('click', (e) => {
        const t = e.target;
        if (!t || !t.closest) return;

        // 可用率
        const uptimeEl = t.closest('.model-uptime');
        if (uptimeEl && root.contains(uptimeEl)) {
          e.stopPropagation();
          this.showModelUptimeDetailFromEl(uptimeEl);
          return;
        }

        // 操作按钮
        const actionBtn = t.closest('[data-admin-model-action]');
        if (actionBtn && root.contains(actionBtn)) {
          e.stopPropagation();
          e.preventDefault();
          const action = actionBtn.getAttribute('data-admin-model-action');
          const modelId = actionBtn.getAttribute('data-model-id') || '';
          const providerKey = actionBtn.getAttribute('data-provider-key') || '';
          const page = parseInt(actionBtn.getAttribute('data-page'), 10);
          if (action === 'trace' && modelId) window.ModelTrace?.open(modelId);
          else if (action === 'trace-provider' && providerKey) window.ModelTrace?.open(null, { providerId: providerKey });
          else if (action === 'test' && modelId) this.testModel(modelId, actionBtn);
          else if (action === 'edit' && modelId) this.editModelById(modelId);
          else if (action === 'delete' && modelId) this.deleteModel(modelId);
          else if (action === 'test-provider' && providerKey) this.testAdminProviderModels(providerKey);
          else if (action === 'provider-page' && providerKey && page > 0) this.loadAdminProviderModelsPage(providerKey, page);
          else if (action === 'retry-provider' && providerKey) {
            this.loadAdminProviderModelsPage(providerKey, page > 0 ? page : 1);
          }
          return;
        }

        // 供应商展开/折叠
        const providerHeader = t.closest('.model-library-provider-header');
        if (providerHeader && root.contains(providerHeader)) {
          // 头部内操作区不触发折叠
          if (t.closest('.model-library-provider-actions')) return;
          const providerEl = providerHeader.closest('.model-library-provider');
          const key = providerEl?.getAttribute('data-admin-provider-key');
          if (key) this.toggleAdminModelProvider(key);
          return;
        }

        // 卡片选择
        const card = t.closest('.admin-models-library-item[data-model-id]');
        if (card && root.contains(card)) {
          if (t.closest('.model-library-item-actions')) return;
          const modelId = card.getAttribute('data-model-id');
          if (modelId) this.toggleAdminModelCard(modelId);
        }
      });

      root.addEventListener('change', (e) => {
        const t = e.target;
        if (!t) return;
        const checkbox = t.closest?.('.admin-models-provider-select-all');
        if (checkbox) {
          const providerKey = checkbox.getAttribute('data-provider-key') || '';
          if (providerKey) this.toggleAdminModelProviderSelectAll(providerKey, checkbox.checked);
        }
      });
    },

    _adminModelProviderKey(m) {
      return String(m.provider || m.provider_id || m.provider_name || 'unknown');
    },

    _adminModelProviderLabel(m) {
      return (m.provider_name && String(m.provider_name).trim())
        || (m.provider && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(m.provider) ? m.provider : '')
        || t('未知供应商');
    },

    _adminModelDisplayName(m) {
      return (m.upstream_model_id && String(m.upstream_model_id).trim())
        || (m.name && String(m.name).trim())
        || (m.alias && String(m.alias).trim())
        || m.id
        || t('未命名模型');
    },

    _groupAdminModelsByProvider(models) {
      const groups = new Map();
      (models || []).forEach(m => {
        const key = this._adminModelProviderKey(m);
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            label: this._adminModelProviderLabel(m),
            models: []
          });
        }
        groups.get(key).models.push(m);
      });
      return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
    },

    _buildAdminModelsFilterParams(extra = {}) {
      const params = new URLSearchParams();
      const q = (document.getElementById('modelSearchInput')?.value || '').trim();
      const provider = (document.getElementById('modelProviderFilter')?.value || '').trim();
      const status = document.getElementById('modelStatusFilter')?.value || '';
      const series = document.getElementById('modelSeriesFilter')?.value || '';
      const test = document.getElementById('modelTestFilter')?.value || '';
      if (q) params.set('q', q);
      if (provider) params.set('provider', provider);
      if (status === 'enabled') params.set('enabled', 'true');
      else if (status === 'disabled') params.set('enabled', 'false');
      if (series) params.set('series', series);
      if (test) params.set('test', test);
      Object.entries(extra || {}).forEach(([k, v]) => {
        if (v != null && v !== '') params.set(k, String(v));
      });
      return params;
    },

    _getAdminModelsQueryKey() {
      const p = this._buildAdminModelsFilterParams();
      // provider 筛选参与 key；展开某供应商时也会带 provider
      return p.toString();
    },

    _hasActiveAdminModelFilters() {
      const search = (document.getElementById('modelSearchInput')?.value || '').trim();
      const providerFilter = document.getElementById('modelProviderFilter')?.value || '';
      const statusFilter = document.getElementById('modelStatusFilter')?.value || '';
      const seriesFilter = document.getElementById('modelSeriesFilter')?.value || '';
      const testFilter = document.getElementById('modelTestFilter')?.value || '';
      return !!(search || providerFilter || statusFilter || seriesFilter || testFilter);
    },

    _invalidateAdminProviderModelsCache() {
      this._adminProviderModelsCache = new Map();
      this._adminModelsAll = [];
      this.modelsData = [];
      this.filteredModels = [];
    },

    _notifyModelsCatalogChanged() {
      this._teamModelsStale = true;
      const teamId = this.currentTeamId || this._teamModelsTeamId;
      const panel = document.getElementById('teamDetailPanel');
      // 用 style.display 判断（页面可能隐藏，offsetParent 会为 null）
      const detailOpen = !!(panel && panel.style.display !== 'none' && teamId);
      if (detailOpen) {
        this.loadTeamModels(teamId)
          .then(() => { this._teamModelsStale = false; })
          .catch(() => {});
      } else {
        // 清空本地缓存，下次打开详情会重新拉取
        this._teamModelsFlat = [];
      }
    },

    async loadModels(options = {}) {
      const seq = this._adminModelsLoadSeq = (this._adminModelsLoadSeq || 0) + 1;
      try {
        const modelsListEl = document.getElementById('adminModelsList');
        if (modelsListEl) setHTML(modelsListEl, pageLoadingHtml(t('加载模型...')));
        const resetPage = options.resetPage === true;
        if (resetPage) this.modelPage = 0;
        if (options.clearSelection) this.selectedModels.clear();

        const queryKey = this._getAdminModelsQueryKey();
        const prevQueryKey = this._adminModelsQueryKey;
        // 默认使缓存失效：删除/编辑/批量操作后列表必须重新拉取
        // keepCache=true 仅用于纯 UI 刷新（极少用）
        const invalidateCache = options.keepCache !== true;
        if (invalidateCache || prevQueryKey !== queryKey) {
          this._invalidateAdminProviderModelsCache();
          this._adminModelsQueryKey = queryKey;
          // 筛选条件变化时重置折叠状态
          if (!options.keepCollapse && prevQueryKey !== queryKey) {
            this._adminModelProviderCollapsed = {};
          }
        }

        // 轻量请求：只取统计 + 供应商壳（含数量），不拉全量模型
        const params = this._buildAdminModelsFilterParams({ page: 1, limit: 1 });
        const response = await fetch(`/api/admin/models?${params}`);
        if (!response.ok) {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error || t('加载失败'));
        }
        const raw = await response.json();
        if (seq !== this._adminModelsLoadSeq) return;
        const { total, stats, providers, series } = this._normalizeListResponse(raw);
        const providerList = Array.isArray(raw.providers) ? raw.providers : (providers || []);

        this.modelsTotal = total || 0;
        this._modelsServerPaged = true;
        let shell = providerList.map(p => ({
          id: p.id || p.provider,
          name: p.name || p.provider_name || p.id || p.provider,
          model_count: p.model_count ?? p.count ?? 0,
          enabled_count: p.enabled_count ?? 0
        }));
        // 下拉选了具体供应商时，壳列表只显示该供应商
        const providerFilter = (document.getElementById('modelProviderFilter')?.value || '').trim();
        if (providerFilter) {
          shell = shell.filter(p => String(p.id) === providerFilter);
          // 若筛选下拉有但聚合结果暂无（极少见），补一项
          if (!shell.length) {
            const opt = document.querySelector(`#modelProviderFilter option[value="${CSS.escape(providerFilter)}"]`);
            shell = [{
              id: providerFilter,
              name: opt?.textContent || providerFilter,
              model_count: total || 0,
              enabled_count: stats?.enabledCount ?? 0
            }];
          }
        }
        this._adminProvidersShell = shell;
        this._rebuildModelsDataFromCache();
        this.updateBatchButtons();

        const enabledCount = stats?.enabledCount ?? 0;
        const providerCount = stats?.providerCount ?? this._adminProvidersShell.length;
        const avgInputPrice = stats?.avgInputPrice ?? 0;

        const statsContainer = document.getElementById('modelStatsCards');
        if (statsContainer) {
          setHTML(statsContainer, `
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon blue">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M15 2v2M9 2v2M15 20v2M9 20v2M2 15h2M2 9h2M20 15h2M20 9h2"/></svg>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${this.modelsTotal}</span>
                <span class="admin-stat-card-label">总模型数</span>
              </div>
            </div>
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon green">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${enabledCount}</span>
                <span class="admin-stat-card-label">已启用</span>
              </div>
            </div>
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon purple">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 1v6M12 17v6M4.22 4.22l4.24 4.24M15.54 15.54l4.24 4.24M1 12h6M17 12h6M4.22 19.78l4.24-4.24M15.54 8.46l4.24-4.24"/></svg>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${providerCount}</span>
                <span class="admin-stat-card-label">供应商数</span>
              </div>
            </div>
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon amber">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">¥${Number(avgInputPrice).toFixed(4)}</span>
                <span class="admin-stat-card-label">平均输入价</span>
              </div>
            </div>
          `);
        }

        this.updateProviderFilter(this._adminProvidersShell);
        this.updateSeriesFilter(Array.isArray(raw.series) ? raw.series : series, []);
        this.renderModels();

        // 有筛选时自动展开并加载匹配供应商
        // 无筛选时：重新加载此前已展开的供应商，避免缓存清空后仍显示旧列表
        const toReload = [];
        if (this._hasActiveAdminModelFilters()) {
          const autoLoad = this._adminProvidersShell.slice(0, 8);
          for (const p of autoLoad) {
            this._adminModelProviderCollapsed[String(p.id)] = false;
            toReload.push(String(p.id));
          }
          this.renderModels();
        } else {
          for (const p of this._adminProvidersShell || []) {
            const key = String(p.id);
            if (this._adminModelProviderCollapsed[key] === false) toReload.push(key);
          }
        }
        for (const key of toReload.slice(0, 12)) {
          this.loadAdminProviderModels(key, 1, { force: true }).catch(() => {});
        }
      } catch (error) {
        if (seq !== this._adminModelsLoadSeq) return;
        console.error(t('加载模型列表失败:'), error);
        setHTML(document.getElementById('adminModelsList'), `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载模型列表失败'))}</p>`);
      }
    },

    _rebuildModelsDataFromCache() {
      const all = [];
      for (const cache of (this._adminProviderModelsCache || new Map()).values()) {
        if (cache && Array.isArray(cache.models)) all.push(...cache.models);
      }
      this.modelsData = all;
      this.filteredModels = all;
    },

    _findAdminModelById(modelId) {
      const id = String(modelId);
      for (const cache of (this._adminProviderModelsCache || new Map()).values()) {
        const m = (cache.models || []).find(x => String(x.id) === id);
        if (m) return m;
      }
      return (this.modelsData || []).find(m => String(m.id) === id) || null;
    },

    updateProviderFilter(providersOrModels) {
      const selects = [
        document.getElementById('modelProviderFilter'),
        document.getElementById('adminModelsStickyProvider')
      ].filter(Boolean);
      if (!selects.length) return;

      const providerMap = {};
      (providersOrModels || []).forEach(item => {
        // 服务端 providers: { id, name }；或模型行: { provider, provider_name }
        const id = item.id || item.provider;
        const name = item.name || item.provider_name || id;
        if (id && !providerMap[id]) providerMap[id] = name;
      });
      const providers = Object.keys(providerMap).sort((a, b) => (providerMap[a] || '').localeCompare(providerMap[b] || '', 'zh-CN'));
      const currentValue = selects[0].value;
      const optionsHtml = '<blora-option value="">' + t('全部供应商') + '</blora-option>' + providers.map(p =>
        `<blora-option value="${escapeHtml(p)}">${escapeHtml(providerMap[p])}</blora-option>`
      ).join('');

      selects.forEach(select => {
        setHTML(select, optionsHtml);
        select.value = currentValue;
      });
    },

    updateSeriesFilter(seriesList, models) {
      const selects = [
        document.getElementById('modelSeriesFilter'),
        document.getElementById('adminModelsStickySeries')
      ].filter(Boolean);
      if (!selects.length) return;
      const current = selects[0].value;
      let series = Array.isArray(seriesList) ? seriesList.filter(Boolean) : [];
      if (!series.length) {
        const set = new Set();
        (models || []).forEach(m => { if (m.series) set.add(m.series); });
        series = [...set].sort((a, b) => a.localeCompare(b, 'zh-CN'));
      } else {
        series = [...series].sort((a, b) => String(a).localeCompare(String(b), 'zh-CN'));
      }
      const optionsHtml = '<blora-option value="">' + t('全部系列') + '</blora-option>' + series.map(s =>
        `<blora-option value="${escapeHtml(s)}">${escapeHtml(s)}</blora-option>`
      ).join('');
      selects.forEach(select => {
        setHTML(select, optionsHtml);
        if (current && series.includes(current)) select.value = current;
      });
    },

    filterModels() {
      clearTimeout(this._modelFilterTimer);
      this._modelFilterTimer = setTimeout(() => {
        this.modelPage = 0;
        this.loadModels({ resetPage: true });
      }, 300);
    },

    onAdminModelFilterInput(field, value, source) {
      const pairs = {
        search: ['modelSearchInput', 'adminModelsStickySearch'],
        provider: ['modelProviderFilter', 'adminModelsStickyProvider'],
        status: ['modelStatusFilter', 'adminModelsStickyStatus'],
        series: ['modelSeriesFilter', 'adminModelsStickySeries'],
        test: ['modelTestFilter', 'adminModelsStickyTest']
      };
      const [mainId, stickyId] = pairs[field] || [];
      if (mainId) this._syncPairedControl(mainId, stickyId, value, source);
      this._updateAdminModelsStickyMoreBtn();
      this.filterModels();
    },

    clearModelFilters() {
      const ids = [
        'modelSearchInput', 'adminModelsStickySearch',
        'modelProviderFilter', 'adminModelsStickyProvider',
        'modelStatusFilter', 'adminModelsStickyStatus',
        'modelSeriesFilter', 'adminModelsStickySeries',
        'modelTestFilter', 'adminModelsStickyTest'
      ];
      ids.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      this._updateAdminModelsStickyMoreBtn();
      this.modelPage = 0;
      this.loadModels({ resetPage: true, clearSelection: true });
    },

    // ===== 模型管理悬浮顶栏 =====

    _syncPairedControl(mainId, stickyId, value, source) {
      const mainEl = document.getElementById(mainId);
      const stickyEl = stickyId ? document.getElementById(stickyId) : null;
      if (source !== 'main' && mainEl && mainEl.value !== value) mainEl.value = value;
      if (source !== 'sticky' && stickyEl && stickyEl.value !== value) stickyEl.value = value;
    },

    _initAdminModelsStickyBar() {
      const sentinel = document.getElementById('adminModelsStickySentinel');
      if (!sentinel) return;

      if (this._adminModelsStickyObserver) {
        this._adminModelsStickyObserver.disconnect();
        this._adminModelsStickyObserver = null;
      }

      this._adminModelsStickyObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        // 仅当筛选哨兵滚过视口顶部才显示（在下方未进入视口时不显示）
        const show = this._isStickySentinelPastTop(entry) && this.currentPage === 'adminModels';
        this._syncAdminModelsStickyVisibility(show);
      }, { root: null, threshold: [0, 0.01, 1], rootMargin: '0px' });

      this._adminModelsStickyObserver.observe(sentinel);
      this._syncAdminModelsStickyVisibility(
        this._isStickySentinelPastTop(sentinel) && this.currentPage === 'adminModels'
      );
      this._syncAdminModelsStickyControlsFromMain();
    },

    _isStickySentinelPastTop(entryOrEl) {
      const rect = entryOrEl?.boundingClientRect || entryOrEl?.getBoundingClientRect?.();
      return !!(rect && rect.bottom < 0);
    },

    _syncAdminModelsStickyVisibility(visible) {
      const bar = document.getElementById('adminModelsStickyBar');
      if (!bar) return;
      const shouldShow = !!visible && this.currentPage === 'adminModels';
      const wasVisible = bar.classList.contains('is-visible');
      if (shouldShow === wasVisible) return;
      bar.classList.toggle('is-visible', shouldShow);
      bar.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
      if (!shouldShow) this._setAdminModelsStickyMoreOpen(false);
    },

    _syncAdminModelsStickyControlsFromMain() {
      const pairs = [
        ['modelSearchInput', 'adminModelsStickySearch'],
        ['modelProviderFilter', 'adminModelsStickyProvider'],
        ['modelStatusFilter', 'adminModelsStickyStatus'],
        ['modelSeriesFilter', 'adminModelsStickySeries'],
        ['modelTestFilter', 'adminModelsStickyTest']
      ];
      for (const [mainId, stickyId] of pairs) {
        const mainEl = document.getElementById(mainId);
        const stickyEl = document.getElementById(stickyId);
        if (mainEl && stickyEl && stickyEl.value !== mainEl.value) stickyEl.value = mainEl.value;
      }
      const count = document.getElementById('modelCount')?.textContent || '';
      const stickyCount = document.getElementById('adminModelsStickyCount');
      if (stickyCount) stickyCount.textContent = count;
      this._updateAdminModelsStickyMoreBtn();
    },

    toggleAdminModelsStickyMore() {
      this._setAdminModelsStickyMoreOpen(!this._adminModelsStickyMoreOpen);
    },

    _setAdminModelsStickyMoreOpen(open) {
      this._adminModelsStickyMoreOpen = !!open;
      const panel = document.getElementById('adminModelsStickyAdvanced');
      if (panel) {
        panel.style.display = open ? 'flex' : 'none';
        panel.classList.toggle('is-open', open);
        panel.setAttribute('aria-hidden', open ? 'false' : 'true');
      }
      this._updateAdminModelsStickyMoreBtn();
    },

    _updateAdminModelsStickyMoreBtn() {
      const btn = document.getElementById('adminModelsStickyMoreBtn');
      if (!btn) return;
      const hasAdvanced = !!(
        document.getElementById('modelSeriesFilter')?.value ||
        document.getElementById('modelTestFilter')?.value
      );
      const open = !!this._adminModelsStickyMoreOpen;
      btn.classList.toggle('library-more-filters-active', open || hasAdvanced);
      btn.textContent = open ? t('收起筛选') : t('更多筛选');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    },

    _renderAdminModelLibraryItem(model) {
      const modelId = model.id;
      const selected = this.selectedModels.has(modelId);
      const displayName = this._adminModelDisplayName(model);
      const modelMult = parseFloat(model.model_multiplier || 1.0);
      const isDisabled = !model.enabled;
      const rpm = parseInt(model.rate_limit_rpm) || 0;
      const tpm = parseInt(model.rate_limit_tpm) || 0;
      const idAttr = escapeHtml(modelId);

      let testBadgeHtml = '';
      if (model.test_ok === true) {
        const tpsText = model.test_tokens_per_second ? ` · ${model.test_tokens_per_second} t/s` : '';
        testBadgeHtml = `<span class="blora-badge model-test-badge pass" data-variant="success" title="${escapeHtml(this._formatTestTooltip(model.test_tested_at))}">${model.test_latency_ms}ms${tpsText}</span>`;
      } else if (model.test_ok === false) {
        testBadgeHtml = `<span class="blora-badge model-test-badge fail" data-variant="danger" title="${escapeHtml((model.test_error || t('失败')) + ' · ' + this._formatTestTooltip(model.test_tested_at))}">${t('失败')}</span>`;
      }

      return `
        <div class="model-library-item admin-models-library-item ${selected ? 'selected' : ''} ${isDisabled ? 'is-disabled' : ''}"
             data-model-id="${idAttr}"
             style="cursor:pointer;${isDisabled ? 'opacity:0.72;' : ''}">
          <div class="model-library-item-info">
            <div class="model-library-item-name">
              <span class="admin-add-model-check ${selected ? 'checked' : ''}" aria-hidden="true">
                ${selected
                  ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>'
                  : ''}
              </span>
              ${model.icon_url ? `<img src="${escapeHtml(model.icon_url)}" onerror="this.style.display='none'" alt="">` : ''}
              <span title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</span>
              <div class="model-item-badges">
                ${testBadgeHtml}
                ${renderProviderNameTag(model.provider_name || model.provider)}
                ${model.series ? `<span class="blora-badge" data-variant="neutral">${escapeHtml(model.series)}</span>` : ''}
                ${isDisabled
                  ? '<span class="blora-badge" data-variant="danger">' + t('已禁用') + '</span>'
                  : '<span class="blora-badge" data-variant="success">' + t('启用') + '</span>'}
                ${selected ? '<span class="blora-badge model-item-badge owner" data-variant="info">' + t('已选') + '</span>' : ''}
              </div>
            </div>
            ${model.alias && model.alias !== displayName ? `<div class="model-library-item-desc">${escapeHtml(model.alias)}</div>` : ''}
            ${model.description ? `<div class="model-library-item-desc">${escapeHtml(model.description)}</div>` : ''}
            <div class="model-library-item-price">
              <span class="model-price-item">
                <span class="model-price-label">倍率</span>
                <span class="model-price-value">×${modelMult.toFixed(2)}</span>
              </span>
              <span class="model-price-item">
                <span class="model-price-label">输入</span>
                <span class="model-price-value">¥${parseFloat(model.input_price_per_1k_tokens || 0).toFixed(4)}</span>
              </span>
              <span class="model-price-item">
                <span class="model-price-label">输出</span>
                <span class="model-price-value">¥${parseFloat(model.output_price_per_1k_tokens || 0).toFixed(4)}</span>
              </span>
              ${(rpm > 0 || tpm > 0) ? `
                <span class="model-price-item">
                  <span class="model-price-label">速率</span>
                  <span class="model-price-value">${rpm > 0 ? rpm + 'RPM' : ''}${rpm > 0 && tpm > 0 ? '/' : ''}${tpm > 0 ? tpm.toLocaleString() + 'TPM' : ''}</span>
                </span>` : ''}
            </div>
            <div class="trace-latest" data-trace-latest="${idAttr}"></div>
            ${this._renderModelUptimeSlot(modelId, displayName)}
          </div>
          <div class="model-library-item-actions" style="margin-left:0;margin-top:10px;justify-content:flex-end;">
            <button type="button" class="blora-button" data-admin-model-action="trace" data-model-id="${idAttr}" data-variant="outline" data-size="sm">${t('模型归因')}</button>
            <button type="button" class="blora-button model-test-btn" title="${t('测试')}"
              data-admin-model-action="test" data-model-id="${idAttr}" data-variant="outline" data-size="sm">测试</button>
            <button type="button" class="blora-button"
              data-admin-model-action="edit" data-model-id="${idAttr}" data-variant="outline" data-size="sm">编辑</button>
            <button type="button" class="blora-button" style="color:var(--destructive);"
              data-admin-model-action="delete" data-model-id="${idAttr}" data-variant="outline" data-size="sm">删除</button>
          </div>
        </div>
      `;
    },

    renderModels() {
      const container = document.getElementById('adminModelsList');
      if (!container) return;
      const countEl = document.getElementById('modelCount');
      const shell = this._adminProvidersShell || [];
      this._adminModelProviderCollapsed = this._adminModelProviderCollapsed || {};
      this._adminProviderModelsCache = this._adminProviderModelsCache || new Map();

      if (countEl) {
        const providerN = shell.length;
        countEl.textContent = this.modelsTotal === 0
          ? t('共 0 个模型')
          : `${t('共')}${this.modelsTotal}${t('个模型 ·')}${providerN}${t('个供应商（展开后加载）')}`;
      }
      const stickyCount = document.getElementById('adminModelsStickyCount');
      if (stickyCount) stickyCount.textContent = countEl?.textContent || '';

      if (!shell.length) {
        setHTML(container, `
          <div class="empty-state model-library-empty" style="padding:48px 20px;text-align:center;">
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--muted-foreground)" stroke-width="1.5" style="margin-bottom:16px;opacity:0.5;">
              <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>
              <polyline points="3.27 6.96 12 12.01 20.73 6.96"/>
              <line x1="12" y1="22.08" x2="12" y2="12"/>
            </svg>
            <p style="font-size:15px;color:var(--muted-foreground);margin:0;">暂无匹配的模型</p>
            <p style="font-size:13px;color:var(--muted-foreground);margin:8px 0 0;opacity:0.7;">可调整筛选条件，或点击「添加模型」</p>
          </div>`);
        return;
      }

      const hasActiveFilter = this._hasActiveAdminModelFilters();
      const queryKey = this._getAdminModelsQueryKey();

      setHTML(container, `
        <div class="model-library-team">
          <div class="model-library-team-content">
            ${shell.map(p => {
              const key = String(p.id);
              let collapsed = this._adminModelProviderCollapsed[key];
              if (collapsed === undefined) {
                collapsed = !hasActiveFilter;
                this._adminModelProviderCollapsed[key] = collapsed;
              }
              const cache = this._adminProviderModelsCache.get(key);
              const cacheOk = cache && cache.queryKey === queryKey;
              const models = cacheOk ? (cache.models || []) : [];
              const totalCount = cacheOk ? (cache.total ?? p.model_count) : (p.model_count || 0);
              const enabledCount = p.enabled_count ?? models.filter(m => m.enabled).length;
              const selectedCount = models.filter(m => this.selectedModels.has(m.id)).length;
              const allSelected = models.length > 0 && selectedCount === models.length;
              const keyAttr = escapeHtml(key);
              const loading = this._adminProviderLoading?.has(key);
              let listHtml;
              if (collapsed) {
                listHtml = `<div class="model-library-placeholder"><span class="placeholder-text">${t('点击展开以加载模型')}</span></div>`;
              } else if (loading && !cacheOk) {
                listHtml = `<div class="model-library-placeholder">${inlineLoadingHtml(t('正在加载模型...'), 'sm')}</div>`;
              } else if (cacheOk) {
                listHtml = this._renderAdminProviderModelsListHtml(key, cache);
              } else {
                listHtml = `<div class="model-library-placeholder"><span class="placeholder-text">${t('点击展开以加载模型')}</span></div>`;
              }

              return `
                <div class="model-library-provider ${collapsed ? 'collapsed' : ''}"
                     data-admin-provider-key="${keyAttr}">
                  <div class="model-library-provider-header" style="cursor:pointer;">
                    <div class="model-library-provider-title">
                      <svg class="collapse-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
                      ${renderProviderNameTag(p.name || key)}
                      ${selectedCount > 0 ? `${'<span class="blora-badge model-item-badge owner" data-variant="info">' + t('已选')}${selectedCount}</span>` : ''}
                    </div>
                    <div class="model-library-provider-actions">
                      <blora-checkbox class="admin-models-provider-select-all" label="全选本页" data-provider-key="${keyAttr}" ${allSelected ? 'checked' : ''}></blora-checkbox>
                      <button type="button" class="blora-button model-test-btn" style="padding:4px 8px;font-size:11px;"
                        title="${t('测试此供应商下当前筛选模型')}"
                        data-admin-model-action="test-provider" data-provider-key="${keyAttr}" data-variant="secondary" data-size="sm">测试</button>
                      <button type="button" class="blora-button" data-admin-model-action="trace-provider" data-provider-key="${keyAttr}" data-variant="secondary" data-size="sm">${t('模型归因')}</button>
                      <span class="provider-model-count">${totalCount} 个模型${enabledCount != null && enabledCount !== totalCount ? ` · ${enabledCount}${t('启用')}` : ''}</span>
                    </div>
                  </div>
                  <div class="model-library-list" data-admin-provider-list="${keyAttr}">
                    ${listHtml}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `);

      // 已加载的模型补 uptime
      const loadedIds = [];
      for (const cache of this._adminProviderModelsCache.values()) {
        if (cache?.queryKey === queryKey) {
          (cache.models || []).forEach(m => loadedIds.push(m.id));
        }
      }
      if (loadedIds.length) this._loadModelUptimeForIds(loadedIds);
    },

    _renderAdminProviderModelsListHtml(providerKey, cache) {
      const models = cache?.models || [];
      if (!models.length) {
        return `<div class="model-library-placeholder"><span class="placeholder-text">${this._hasActiveAdminModelFilters() ? t('没有符合筛选条件的模型') : t('该供应商下暂无模型')}</span></div>`;
      }
      return models.map(m => this._renderAdminModelLibraryItem(m)).join('')
        + this._renderAdminProviderPagination(providerKey, cache);
    },

    _renderAdminProviderPagination(providerKey, cache) {
      const total = cache?.total || 0;
      const limit = cache?.limit || this._adminProviderPageSize || 50;
      const page = cache?.page || 1; // 1-based from API
      if (total <= limit) return '';
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const keyAttr = escapeHtml(providerKey);
      const pages = [];
      const addPage = (p) => {
        if (p >= 1 && p <= totalPages && !pages.includes(p)) pages.push(p);
      };
      addPage(1);
      addPage(page - 1);
      addPage(page);
      addPage(page + 1);
      addPage(totalPages);
      pages.sort((a, b) => a - b);
      let lastPage = 0;
      const pageButtons = pages.map(p => {
        const gap = p - lastPage > 1 ? '<span class="model-library-page-ellipsis">...</span>' : '';
        lastPage = p;
        return `${gap}<button type="button" class="model-library-page-btn ${p === page ? 'active' : ''}" ${p === page ? 'disabled' : ''}
          data-admin-model-action="provider-page" data-provider-key="${keyAttr}" data-page="${p}">${p}</button>`;
      }).join('');
      return `
        <div class="model-library-pagination">
          <button type="button" class="model-library-page-btn" ${page > 1 ? '' : 'disabled'}
            data-admin-model-action="provider-page" data-provider-key="${keyAttr}" data-page="${page - 1}">上一页</button>
          ${pageButtons}
          <button type="button" class="model-library-page-btn" ${page < totalPages ? '' : 'disabled'}
            data-admin-model-action="provider-page" data-provider-key="${keyAttr}" data-page="${page + 1}">下一页</button>
          <span class="model-library-page-summary">共 ${total} 个</span>
        </div>
      `;
    },

    async toggleAdminModelProvider(providerKey) {
      this._adminModelProviderCollapsed = this._adminModelProviderCollapsed || {};
      const nextCollapsed = !this._adminModelProviderCollapsed[providerKey];
      this._adminModelProviderCollapsed[providerKey] = nextCollapsed;
      const el = document.querySelector(`#adminModelsList .model-library-provider[data-admin-provider-key="${CSS.escape(providerKey)}"]`);
      if (el) el.classList.toggle('collapsed', nextCollapsed);
      if (!nextCollapsed) {
        await this.loadAdminProviderModels(providerKey, 1);
      }
    },

    loadAdminProviderModelsPage(providerKey, page) {
      return this.loadAdminProviderModels(providerKey, page, { force: true });
    },

    async loadAdminProviderModels(providerKey, page = 1, options = {}) {
      const key = String(providerKey);
      const pageNum = Math.max(parseInt(page, 10) || 1, 1);
      const queryKey = this._getAdminModelsQueryKey();
      const cache = this._adminProviderModelsCache.get(key);
      if (!options.force && cache && cache.queryKey === queryKey && cache.page === pageNum) {
        this._paintAdminProviderList(key);
        return;
      }
      if (this._adminProviderLoading.has(key)) return;

      this._adminProviderLoading.add(key);
      const listEl = document.querySelector(`#adminModelsList [data-admin-provider-list="${CSS.escape(key)}"]`)
        || document.querySelector(`#adminModelsList .model-library-provider[data-admin-provider-key="${CSS.escape(key)}"] .model-library-list`);
      if (listEl) setHTML(listEl, `<div class="model-library-placeholder">${inlineLoadingHtml(t('正在加载模型...'), 'sm')}</div>`);

      try {
        const params = this._buildAdminModelsFilterParams({
          page: pageNum,
          limit: this._adminProviderPageSize || 50,
          provider: key
        });
        const res = await fetch(`/api/admin/models?${params}`);
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `${t('加载失败 (')}${res.status})`);
        }
        const data = await res.json();
        const items = data.items || data.logs || (Array.isArray(data) ? data : []);
        this._adminProviderModelsCache.set(key, {
          models: items,
          page: data.page || pageNum,
          total: data.total ?? items.length,
          limit: data.limit || this._adminProviderPageSize || 50,
          queryKey
        });
        // 更新壳上的数量（若筛选变化）
        const shell = (this._adminProvidersShell || []).find(p => String(p.id) === key);
        if (shell && data.total != null) shell.model_count = data.total;

        this._adminModelProviderCollapsed[key] = false;
        this._rebuildModelsDataFromCache();
        this._paintAdminProviderList(key);
        this._loadModelUptimeForIds(items.map(m => m.id));
      } catch (e) {
        console.error(t('[模型管理] 加载供应商模型失败:'), key, e);
        if (listEl) {
          setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">加载失败，<a href="#" data-admin-model-action="retry-provider" data-provider-key="${escapeHtml(key)}" data-page="${pageNum}">${t('重试')}</a></span></div>`);
        }
      } finally {
        this._adminProviderLoading.delete(key);
      }
    },

    _paintAdminProviderList(providerKey) {
      const key = String(providerKey);
      const el = document.querySelector(`#adminModelsList .model-library-provider[data-admin-provider-key="${CSS.escape(key)}"]`);
      if (!el) return;
      el.classList.remove('collapsed');
      const listEl = el.querySelector('.model-library-list');
      const cache = this._adminProviderModelsCache.get(key);
      const queryKey = this._getAdminModelsQueryKey();
      if (!listEl) return;
      if (!cache || cache.queryKey !== queryKey) {
        setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text">${t('点击展开以加载模型')}</span></div>`);
        return;
      }
      setHTML(listEl, this._renderAdminProviderModelsListHtml(key, cache));

      // 更新计数与全选状态
      const countEl = el.querySelector('.provider-model-count');
      if (countEl) {
        const shell = (this._adminProvidersShell || []).find(p => String(p.id) === key);
        const total = cache.total ?? shell?.model_count ?? cache.models.length;
        const enabled = shell?.enabled_count;
        countEl.textContent = `${total}${t('个模型')}${enabled != null && enabled !== total ? ` · ${enabled} ${t('启用')}` : ''}`;
      }
      const models = cache.models || [];
      const selectedCount = models.filter(m => this.selectedModels.has(m.id)).length;
      const selectAll = el.querySelector('.admin-models-provider-select-all');
      if (selectAll) {
        selectAll.checked = models.length > 0 && selectedCount === models.length;
        selectAll.indeterminate = !selectAll.checked && selectedCount > 0;
      }
      const title = el.querySelector('.model-library-provider-title');
      if (title) {
        let badge = title.querySelector('.model-item-badge.owner');
        if (selectedCount > 0) {
          if (!badge) title.insertAdjacentHTML('beforeend', `${'<span class="blora-badge model-item-badge owner" data-variant="info">' + t('已选')}${selectedCount}</span>`);
          else badge.textContent = `${t('已选')}${selectedCount}`;
        } else if (badge) badge.remove();
      }
    },

    expandAllAdminModelProviders() {
      this._adminModelProviderCollapsed = this._adminModelProviderCollapsed || {};
      const keys = (this._adminProvidersShell || []).map(p => String(p.id));
      keys.forEach(key => {
        this._adminModelProviderCollapsed[key] = false;
      });
      this.renderModels();
      // 仅自动加载前 12 个，避免瞬间打爆接口
      keys.slice(0, 12).forEach(key => {
        this.loadAdminProviderModels(key, 1).catch(() => {});
      });
    },

    collapseAllAdminModelProviders() {
      this._adminModelProviderCollapsed = this._adminModelProviderCollapsed || {};
      (this._adminProvidersShell || []).forEach(p => {
        this._adminModelProviderCollapsed[String(p.id)] = true;
      });
      document.querySelectorAll('#adminModelsList .model-library-provider').forEach(el => {
        el.classList.add('collapsed');
      });
    },

    toggleAdminModelCard(modelId) {
      if (this.selectedModels.has(modelId)) this.selectedModels.delete(modelId);
      else this.selectedModels.add(modelId);
      this._syncAdminModelCardSelection(modelId);
      this.updateBatchButtons();
    },

    _syncAdminModelCardSelection(modelId) {
      const selected = this.selectedModels.has(modelId);
      const card = document.querySelector(`#adminModelsList .admin-models-library-item[data-model-id="${CSS.escape(String(modelId))}"]`);
      if (card) {
        card.classList.toggle('selected', selected);
        const check = card.querySelector('.admin-add-model-check');
        if (check) {
          check.classList.toggle('checked', selected);
          setHTML(check, selected
            ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>'
            : '');
        }
        const badges = card.querySelector('.model-item-badges');
        if (badges) {
          const existing = badges.querySelector('.model-item-badge.owner');
          if (selected && !existing) {
            badges.insertAdjacentHTML('beforeend', '<span class="blora-badge model-item-badge owner" data-variant="info">' + t('已选') + '</span>');
          } else if (!selected && existing) {
            existing.remove();
          }
        }
      }

      // 更新供应商头部「已选 N」与全选勾（仅当前页）
      const model = this._findAdminModelById(modelId);
      if (!model) return;
      const providerKey = this._adminModelProviderKey(model);
      this._paintAdminProviderList(providerKey);
    },

    toggleAdminModelProviderSelectAll(providerKey, checked) {
      const key = String(providerKey);
      const cache = this._adminProviderModelsCache.get(key);
      const models = (cache?.models || []).filter(m => this._adminModelProviderKey(m) === key);
      // 若尚未加载，先加载再全选本页
      if (!cache || cache.queryKey !== this._getAdminModelsQueryKey()) {
        this.loadAdminProviderModels(key, 1).then(() => {
          this.toggleAdminModelProviderSelectAll(key, checked);
        });
        return;
      }
      models.forEach(m => {
        if (checked) this.selectedModels.add(m.id);
        else this.selectedModels.delete(m.id);
      });
      this._paintAdminProviderList(key);
      this.updateBatchButtons();
    },

    async testAdminProviderModels(providerKey) {
      const key = String(providerKey);
      // 拉取该供应商在当前筛选下的全部模型 ID（分页遍历）
      const ids = await this._fetchAllAdminProviderModelIds(key);
      if (!ids.length) { alert(t('该供应商下暂无模型')); return; }
      if (ids.length > 100 && !await confirm(`${t('将测试')}${ids.length}${t('个模型，可能较久，是否继续？')}`)) return;
      await this._runBatchTest(ids, `${t('正在测试')}${ids.length}${t('个模型...')}`);
    },

    async _fetchAllAdminProviderModelIds(providerKey) {
      const key = String(providerKey);
      const limit = 200;
      let page = 1;
      let total = Infinity;
      const ids = [];
      while ((page - 1) * limit < total) {
        const params = this._buildAdminModelsFilterParams({ page, limit, provider: key });
        const res = await fetch(`/api/admin/models?${params}`);
        if (!res.ok) break;
        const data = await res.json();
        const items = data.items || [];
        total = data.total ?? items.length;
        items.forEach(m => ids.push(m.id));
        if (!items.length) break;
        page++;
        if (page > 100) break;
      }
      return ids;
    },

    _renderPagination(prefix, currentPage, totalPages, totalItems) {
      const btnStyle = 'padding:4px 10px;border:1px solid var(--border);background:var(--background);color:var(--foreground);border-radius:4px;cursor:pointer;font-size:12px;';
      const activeStyle = btnStyle + 'background:var(--primary);color:var(--primary-foreground);font-weight:600;';
      const disabledStyle = btnStyle + 'opacity:0.4;cursor:not-allowed;';

      let pages = [];
      const maxVisible = 7;
      let startPage = Math.max(0, currentPage - 3);
      let endPage = Math.min(totalPages - 1, startPage + maxVisible - 1);
      if (endPage - startPage < maxVisible - 1) startPage = Math.max(0, endPage - maxVisible + 1);

      if (startPage > 0) {
        pages.push(`<button style="${btnStyle}" onclick="adminApp.${prefix}PageGo(0)">1</button>`);
        if (startPage > 1) pages.push(`<span style="color:var(--muted-foreground);font-size:12px;">…</span>`);
      }
      for (let i = startPage; i <= endPage; i++) {
        pages.push(`<button style="${i === currentPage ? activeStyle : btnStyle}" onclick="adminApp.${prefix}PageGo(${i})">${i + 1}</button>`);
      }
      if (endPage < totalPages - 1) {
        if (endPage < totalPages - 2) pages.push(`<span style="color:var(--muted-foreground);font-size:12px;">…</span>`);
        pages.push(`<button style="${btnStyle}" onclick="adminApp.${prefix}PageGo(${totalPages - 1})">${totalPages}</button>`);
      }

      return `
        <div style="display:flex;align-items:center;justify-content:center;gap:4px;margin-top:16px;padding:12px 0;">
          <button style="${currentPage === 0 ? disabledStyle : btnStyle}" onclick="adminApp.${prefix}PageGo(${currentPage - 1})" ${currentPage === 0 ? 'disabled' : ''}>上一页</button>
          ${pages.join('')}
          <button style="${currentPage >= totalPages - 1 ? disabledStyle : btnStyle}" onclick="adminApp.${prefix}PageGo(${currentPage + 1})" ${currentPage >= totalPages - 1 ? 'disabled' : ''}>下一页</button>
          <span style="margin-left:12px;color:var(--muted-foreground);font-size:12px;">共 ${totalItems} 项，${totalPages} 页</span>
        </div>
      `;
    },

    modelPageGo(page) {
      this.modelPage = page;
      this.loadModels();
    },

    editModelById(modelId) {
      const model = this._findAdminModelById(modelId);
      if (!model) { alert(t('模型不存在，请先展开所属供应商后再试')); return; }
      this.editModel(model);
    },

    _renderModelCards(container, models) {
      const list = models || this.modelsData || [];
      const total = this.modelsTotal ?? list.length;
      const modelNameMap = {};
      for (const m of list) {
        modelNameMap[m.id] = m.name || m.upstream_model_id || m.id;
      }

      if (list.length === 0) {
        setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:40px;">' + t('暂无匹配的模型') + '</p>');
        return;
      }

      const totalPages = Math.max(1, Math.ceil(total / this.modelPageSize));
      if (this.modelPage >= totalPages) this.modelPage = Math.max(0, totalPages - 1);
      const pageModels = list;

      setHTML(container, `<div class="admin-card-grid">${pageModels.map(model => {
        const inputPrice = parseFloat(model.input_price_per_1k_tokens || 0);
        const outputPrice = parseFloat(model.output_price_per_1k_tokens || 0);
        const multiplier = parseFloat(model.model_multiplier || 1.0);
        const rpm = parseInt(model.rate_limit_rpm) || 0;
        const tpm = parseInt(model.rate_limit_tpm) || 0;
        const thinkingName = model.thinking_model_id ? (modelNameMap[model.thinking_model_id] || t('(未知)')) : null;
        const nonThinkingName = model.non_thinking_model_id ? (modelNameMap[model.non_thinking_model_id] || t('(未知)')) : null;

        return `
          <div class="admin-card">
            <div class="admin-card-header">
              <div style="flex:1;min-width:0;">
                <div class="admin-card-title" title="${escapeHtml(model.upstream_model_id || model.name || '')}">${escapeHtml(model.upstream_model_id || model.name || model.id)}</div>
                ${model.name && model.name !== model.upstream_model_id ? `<div class="admin-card-subtitle">${escapeHtml(model.name)}</div>` : ''}
              </div>
              <span class="blora-badge" data-variant="${model.enabled ? 'success' : 'danger'}">${model.enabled ? t('启用') : t('禁用')}</span>
            </div>
            <div class="admin-card-body">
              <div class="admin-card-row">
                <span class="admin-card-row-label">供应商</span>
                <span class="admin-card-row-value">${renderProviderNameTag(model.provider_name || model.provider) || '<span class="model-provider-missing">-</span>'}</span>
              </div>
              ${model.alias ? `${'<div class="admin-card-row"><span class="admin-card-row-label">' + t('别名')}</span><span class="admin-card-row-value">${escapeHtml(model.alias)}</span></div>` : ''}
              ${model.series ? `${'<div class="admin-card-row"><span class="admin-card-row-label">' + t('系列')}</span><span class="admin-card-row-value"><span class="series-badge">${escapeHtml(model.series)}</span></span></div>` : ''}
              ${model.description ? `<div style="font-size:12px;color:var(--muted-foreground);margin-top:6px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;" title="${escapeHtml(model.description)}">${escapeHtml(model.description)}</div>` : ''}
              <div style="margin-top:8px;display:flex;gap:12px;">
                <div>
                  <div style="font-size:11px;color:var(--muted-foreground);">输入价</div>
                  <div style="font-size:13px;font-weight:500;color:var(--brand-blue);">¥${inputPrice.toFixed(6)}</div>
                </div>
                <div>
                  <div style="font-size:11px;color:var(--muted-foreground);">输出价</div>
                  <div style="font-size:13px;font-weight:500;color:var(--brand-blue);">¥${outputPrice.toFixed(6)}</div>
                </div>
                <div>
                  <div style="font-size:11px;color:var(--muted-foreground);">倍率</div>
                  <div style="font-size:13px;font-weight:500;">${multiplier.toFixed(2)}×</div>
                </div>
              </div>
              ${(thinkingName || nonThinkingName) ? `
                <div style="margin-top:6px;font-size:12px;color:var(--muted-foreground);">
                  ${thinkingName ? `<span title="${model.thinking_model_id}">${t('思考:')}${escapeHtml(thinkingName)}</span>` : ''}
                  ${thinkingName && nonThinkingName ? ' / ' : ''}
                  ${nonThinkingName ? `<span title="${model.non_thinking_model_id}">${t('非思考:')}${escapeHtml(nonThinkingName)}</span>` : ''}
                </div>
              ` : ''}
              ${(rpm > 0 || tpm > 0) ? `
                <div style="margin-top:4px;font-size:12px;color:var(--muted-foreground);">
                  速率: ${rpm > 0 ? rpm + ' RPM' : ''}${rpm > 0 && tpm > 0 ? ' / ' : ''}${tpm > 0 ? tpm.toLocaleString() + ' TPM' : ''}
                </div>
              ` : ''}
              ${model.test_ok === true ? `
                <div style="margin-top:4px;font-size:12px;">
                  <span class="model-test-indicator pass" title="${escapeHtml(this._formatTestTooltip(model.test_tested_at))}">${model.test_latency_ms}ms${model.test_tokens_per_second ? ' · ' + model.test_tokens_per_second + ' t/s' : ''}</span>
                </div>
              ` : model.test_ok === false ? `
                <div style="margin-top:4px;font-size:12px;">
                  <span class="model-test-indicator fail" title="${escapeHtml((model.test_error || t('失败')) + ' · ' + this._formatTestTooltip(model.test_tested_at))}">失败</span>
                </div>
              ` : ''}
            </div>
            <div class="admin-card-footer">
              <button type="button" class="blora-button admin-model-action" data-variant="outline" data-size="sm" data-admin-model-action="trace" data-model-id="${escapeHtml(model.id)}">${t('模型归因')}</button>
              <button type="button" class="blora-button admin-model-action" data-variant="outline" data-size="sm" data-admin-model-action="test" data-model-id="${escapeHtml(model.id)}">测试</button>
              <button type="button" class="blora-button admin-model-action" data-variant="outline" data-size="sm" data-admin-model-action="edit" data-model-id="${escapeHtml(model.id)}">编辑</button>
              <button type="button" class="blora-button admin-model-action" data-variant="danger" data-size="sm" data-admin-model-action="delete" data-model-id="${escapeHtml(model.id)}">删除</button>
            </div>
          </div>
        `;
      }).join('')}</div>
        ${totalPages > 1 ? this._renderPagination('model', this.modelPage, totalPages, total) : ''}
      `);
    },

    formatRateLimit(rpm, tpm) {
      rpm = parseInt(rpm) || 0;
      tpm = parseInt(tpm) || 0;
      if (rpm === 0 && tpm === 0) return '<span style="color:var(--muted-foreground)">' + t('不限制') + '</span>';
      const parts = [];
      if (rpm > 0) parts.push(`${rpm} RPM`);
      if (tpm > 0) parts.push(`${tpm.toLocaleString()} TPM`);
      return parts.join('<br>');
    },

    toggleSelectAll(checked) {
      // 库视图：对已加载（已展开）的模型当前页全选/取消
      const list = this.modelsData || [];
      if (list.length) {
        list.forEach(m => {
          if (checked) this.selectedModels.add(m.id);
          else this.selectedModels.delete(m.id);
        });
        this.renderModels();
      } else {
        document.querySelectorAll('#adminModelsList tbody input[type="checkbox"]').forEach(cb => {
          cb.checked = checked;
          if (checked) this.selectedModels.add(cb.value);
          else this.selectedModels.delete(cb.value);
        });
      }
      this.updateBatchButtons();
    },

    toggleModelSelection(id, checked) {
      if (checked) this.selectedModels.add(id);
      else this.selectedModels.delete(id);
      this._syncAdminModelCardSelection(id);
      this.updateBatchButtons();
    },

    updateBatchButtons() {
      const count = this.selectedModels.size;
      const group = document.getElementById('batchActionsGroup');
      if (group) {
        group.style.display = count > 0 ? 'inline-block' : 'none';
      }
    },

    toggleBatchDropdown(event) {
      event.stopPropagation();
      const group = document.getElementById('batchActionsGroup');
      if (group) group.classList.toggle('open');
    },

    async batchDeleteModels() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;
      if (!await confirm(`${t('确定要删除选中的')}${ids.length}${t('个模型吗？此操作不可撤销。')}`)) return;

      try {
        const response = await fetch('/api/admin/models/batch-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids })
        });
        if (response.ok) {
          this.selectedModels.clear();
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          await this.loadModels({ clearSelection: true });
          this.showToast?.(t('已删除选中模型'), 'success');
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('批量删除失败'));
        }
      } catch (error) {
        console.error(t('批量删除模型失败:'), error);
        alert(t('批量删除失败'));
      }
    },

    async batchUpdateModels(enabled) {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;
      const action = enabled ? t('启用') : t('禁用');
      if (!await confirm(`${t('确定要')}${action}${t('选中的')}${ids.length}${t('个模型吗？')}`)) return;

      try {
        const response = await fetch('/api/admin/models/batch-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, enabled })
        });
        if (response.ok) {
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          await this.loadModels();
          this.showToast?.(`${t('已')}${action}${t('选中模型')}`, 'success');
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || `${t('批量')}${action}${t('失败')}`);
        }
      } catch (error) {
        console.error(`${t('批量')}${action}${t('模型失败:')}`, error);
        alert(`${t('批量')}${action}${t('失败')}`);
      }
    },

    showAddModelModal() {
      document.getElementById('modelId').value = '';
      document.getElementById('upstreamModelId').value = '';
      document.getElementById('upstreamModelId').disabled = false;
      document.getElementById('modelAlias').value = '';
      document.getElementById('modelDescription').value = '';
      document.getElementById('modelRateLimitRpm').value = '0';
      document.getElementById('modelRateLimitTpm').value = '0';
      document.getElementById('modelMultiplier').value = '1.0';
      document.getElementById('modelEnabled').value = 'true';
      const freEl = document.getElementById('modelForwardReasoningEffort');
      if (freEl) freEl.value = 'false';
      const testUaEl = document.getElementById('modelTestUserAgent');
      if (testUaEl) testUaEl.value = '';

      this.loadProviderOptions().then(() => {
        document.getElementById('modelProvider').value = '';
        this.onModelProviderChange();
        this.showModal('addModelModal');
      });
    },

    editModel(model) {
      document.getElementById('modelId').value = model.id;
      document.getElementById('upstreamModelId').value = model.upstream_model_id || '';
      document.getElementById('upstreamModelId').disabled = false;
      document.getElementById('modelAlias').value = model.alias || '';
      document.getElementById('modelSeries').value = model.series || '';
      document.getElementById('modelDescription').value = model.description || '';
      document.getElementById('modelRateLimitRpm').value = model.rate_limit_rpm || 0;
      document.getElementById('modelRateLimitTpm').value = model.rate_limit_tpm || 0;
      document.getElementById('modelMultiplier').value = model.model_multiplier || 1.0;
      document.getElementById('modelEnabled').value = model.enabled.toString();
      const freEl = document.getElementById('modelForwardReasoningEffort');
      if (freEl) freEl.value = (model.forward_reasoning_effort === true).toString();
      const testUaEl = document.getElementById('modelTestUserAgent');
      if (testUaEl) testUaEl.value = model.provider_test_user_agent || '';

      this.loadProviderOptions().then(() => {
        document.getElementById('modelProvider').value = model.provider;
        const cachedUa = this._getProviderTestUserAgent(model.provider);
        if (testUaEl && (cachedUa || !testUaEl.value)) testUaEl.value = cachedUa;
        this.loadModelOptions().then(() => {
          document.getElementById('modelThinkingModel').value = model.thinking_model_id || '';
          document.getElementById('modelNonThinkingModel').value = model.non_thinking_model_id || '';
          this.showModal('addModelModal');
        });
      });
    },

    async loadModelOptions() {
      try {
        const response = await fetch('/api/admin/models');
        if (!response.ok) return;
        const models = await response.json();
        const options = models.map(m => {
          const label = m.name || m.upstream_model_id || m.id;
          const extra = m.alias && m.alias !== m.name ? ` (${m.alias})` : '';
          return `<blora-option value="${m.id}">${label}${extra}</blora-option>`;
        }).join('');
        setHTML(document.getElementById('modelThinkingModel'), '<blora-option value="">' + t('不设置（使用自身）') + '</blora-option>' + options);
        setHTML(document.getElementById('modelNonThinkingModel'), '<blora-option value="">' + t('不设置（使用自身）') + '</blora-option>' + options);
      } catch (error) {
        console.error(t('加载模型选项失败:'), error);
      }
    },

    async loadProviderOptions() {
      try {
        const response = await fetch('/api/admin/providers');
        if (!response.ok) return;
        const providers = await response.json();
        this._providerOptionsCache = Array.isArray(providers) ? providers : [];
        const select = document.getElementById('modelProvider');
        setHTML(select, this._providerOptionsCache.map(p =>
          `<blora-option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</blora-option>`
        ).join(''));
      } catch (error) {
        console.error(t('加载供应商选项失败:'), error);
      }
    },

    _getProviderTestUserAgent(providerId) {
      if (!providerId) return '';
      const p = (this._providerOptionsCache || []).find(x => String(x.id) === String(providerId));
      return (p && p.test_user_agent) || '';
    },

    onModelProviderChange() {
      const providerId = document.getElementById('modelProvider')?.value || '';
      const el = document.getElementById('modelTestUserAgent');
      if (el) el.value = this._getProviderTestUserAgent(providerId);
    },

    applyTestUserAgentPreset(inputId, value) {
      const el = document.getElementById(inputId);
      if (el) {
        el.value = value || '';
        el.focus();
      }
    },

    async saveModel() {
      const id = document.getElementById('modelId').value;
      const upstream_model_id = document.getElementById('upstreamModelId').value.trim();
      const alias = document.getElementById('modelAlias').value;
      const provider = document.getElementById('modelProvider').value;
      const series = document.getElementById('modelSeries').value;
      const description = document.getElementById('modelDescription').value;
      const rate_limit_rpm = parseInt(document.getElementById('modelRateLimitRpm').value);
      const rate_limit_tpm = parseInt(document.getElementById('modelRateLimitTpm').value);
      const model_multiplier = parseFloat(document.getElementById('modelMultiplier').value) || 1.0;
      const enabled = document.getElementById('modelEnabled').value === 'true';
      const thinking_model_id = document.getElementById('modelThinkingModel').value;
      const non_thinking_model_id = document.getElementById('modelNonThinkingModel').value;
      const forward_reasoning_effort = document.getElementById('modelForwardReasoningEffort')?.value === 'true';
      const test_user_agent = document.getElementById('modelTestUserAgent')?.value || '';

      if (!upstream_model_id || !provider) {
        alert(t('请填写上游模型ID和提供商'));
        return;
      }

      try {
        const response = await fetch('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, upstream_model_id, alias, provider, series, description, input_price_per_1k_tokens: 1.0, output_price_per_1k_tokens: 1.0, rate_limit_rpm, rate_limit_tpm, enabled, model_multiplier, thinking_model_id, non_thinking_model_id, forward_reasoning_effort, test_user_agent })
        });

        if (response.ok) {
          const cached = (this._providerOptionsCache || []).find(p => String(p.id) === String(provider));
          if (cached) cached.test_user_agent = test_user_agent;
          this.closeModals();
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          this.loadModels();
        } else {
          alert(t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存模型失败:'), error);
        alert(t('保存失败'));
      }
    },

    async deleteModel(id) {
      if (!await confirm(t('确定要删除此模型吗？'))) return;

      try {
        const response = await fetch(`/api/admin/models/${encodeURIComponent(id)}`, {
          method: 'DELETE'
        });

        if (response.ok) {
          this.selectedModels.delete(id);
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          await this.loadModels({ clearSelection: false });
          this.showToast?.(t('模型已删除'), 'success');
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('删除失败'));
        }
      } catch (error) {
        console.error(t('删除模型失败:'), error);
        alert(t('删除失败'));
      }
    },

    async pingProvider(providerId) {
      const display = document.getElementById(`ping-display-${providerId}`);
      const cardDisplay = document.getElementById(`ping-display-card-${providerId}`);
      const btn = document.getElementById(`ping-btn-${providerId}`);
      const cardBtn = document.getElementById(`ping-btn-card-${providerId}`);
      const pingHtml = inlineLoadingHtml(t('检测中...'), 'sm');
      if (display) setHTML(display, pingHtml);
      if (cardDisplay) setHTML(cardDisplay, pingHtml);
      if (btn) btn.disabled = true;
      if (cardBtn) cardBtn.disabled = true;

      try {
        const resp = await fetch(`/api/admin/providers/${providerId}/ping`);
        const data = await resp.json();
        const resultHtml = data.ok
          ? `<span style="color:${data.latency_ms <= 300 ? 'var(--success)' : data.latency_ms <= 1000 ? 'var(--warning)' : 'var(--destructive)'};font-weight:500;">${data.latency_ms}ms</span>`
          : `<span style="color:var(--destructive);" title="${escapeHtml(data.error || '')}">${t('失败')}</span>`;
        if (display) setHTML(display, resultHtml);
        if (cardDisplay) setHTML(cardDisplay, resultHtml);
      } catch (e) {
        const errHtml = '<span style="color:var(--destructive);">' + t('错误') + '</span>';
        if (display) setHTML(display, errHtml);
        if (cardDisplay) setHTML(cardDisplay, errHtml);
      } finally {
        if (btn) btn.disabled = false;
        if (cardBtn) cardBtn.disabled = false;
      }
    },

    async pingAllProviders() {
      const btn = document.getElementById('pingAllProvidersBtn');
      if (btn) {
        btn.disabled = true;
        setHTML(btn, inlineLoadingHtml(t('检测中...'), 'sm'));
      }

      // 收集所有供应商 ID（兼容表格和卡片视图）
      const pingBtns = document.querySelectorAll('#adminProvidersList [id^="ping-btn-"]');
      const providerIds = [...new Set(Array.from(pingBtns).map(btn => {
        // ping-btn-{id} 或 ping-btn-card-{id}
        return btn.id.replace('ping-btn-card-', '').replace('ping-btn-', '');
      }))];

      // 并发检测所有供应商
      await Promise.allSettled(providerIds.map(id => this.pingProvider(id)));

      if (btn) {
        btn.disabled = false;
        setHTML(btn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="margin-right:4px;"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg> 检测本页连通性');
      }
    },

    // 批量设置固定价格
    showBatchSetPricesModal() {
      const count = this.selectedModels.size;
      if (count === 0) return;
      document.getElementById('batchSetPricesCount').textContent = count;
      document.getElementById('batchSetInputPrice').value = '0.01';
      document.getElementById('batchSetOutputPrice').value = '0.01';
      document.getElementById('batchSetCachedOutputPrice').value = '0';
      this.showModal('batchSetPricesModal');
    },

    async executeBatchSetPrices() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const input_price = parseFloat(document.getElementById('batchSetInputPrice').value);
      const output_price = parseFloat(document.getElementById('batchSetOutputPrice').value);

      if (isNaN(input_price) || isNaN(output_price)) {
        alert(t('请输入有效的价格'));
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-update-prices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids,
            mode: 'set',
            input_price_per_1k_tokens: input_price,
            output_price_per_1k_tokens: output_price
          })
        });

        if (response.ok) {
          this.closeModals();
          this.loadModels();
          alert(t('价格设置成功'));
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('设置失败'));
        }
      } catch (error) {
        console.error(t('批量设置价格失败:'), error);
        alert(t('设置失败'));
      }
    },

    // JSON 批量定价
    showBatchJsonPricesModal() {
      document.getElementById('batchJsonPricesInput').value = '';
      document.getElementById('batchJsonPricesResult').style.display = 'none';
      this.showModal('batchJsonPricesModal');
    },

    async exportModelsCsv() {
      let data = [];
      try {
        if (this.selectedModels && this.selectedModels.size > 0) {
          // 导出选中项：从当前页 + 必要时全量筛选列表中匹配
          const selected = this.selectedModels;
          const fromPage = (this.modelsData || []).filter(m => selected.has(m.id));
          if (fromPage.length === selected.size) {
            data = fromPage;
          } else {
            // 选中跨页：拉取筛选全集再过滤
            data = await this._fetchAllFilteredModels();
            data = data.filter(m => selected.has(m.id));
          }
        } else {
          data = await this._fetchAllFilteredModels();
        }
      } catch (e) {
        alert(e.message || t('导出失败'));
        return;
      }

      if (!data || data.length === 0) {
        alert(t('暂无模型数据'));
        return;
      }

      const headers = [t('上游模型ID'), t('名称'), t('别名'), t('供应商'), t('系列'), t('描述'), t('输入价/千Token'), t('输出价/千Token'), t('速率限制RPM'), t('速率限制TPM'), t('状态')];
      const rows = data.map(m => [
        m.upstream_model_id || '',
        m.name || '',
        m.alias || '',
        m.provider_name || m.provider || '',
        m.series || '',
        (m.description || '').replace(/"/g, '""'),
        m.input_price_per_1k_tokens || 0,
        m.output_price_per_1k_tokens || 0,
        m.rate_limit_rpm || 0,
        m.rate_limit_tpm || 0,
        m.enabled ? t('启用') : t('禁用')
      ]);

      const csvContent = '\uFEFF' + [headers, ...rows].map(row =>
        row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',')
      ).join('\n');

      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `models_${new Date().toISOString().split('T')[0]}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    },

    async exportProvidersCsv() {
      // 按当前筛选条件分页拉取全量后导出（不加载到界面）
      let providers = [];
      try {
        this.showToast(t('正在导出…'), 'info');
        const pageSize = 200;
        let page = 1;
        let total = Infinity;
        while ((page - 1) * pageSize < total) {
          const params = this._buildProviderListParams(page - 1);
          params.set('page', String(page));
          params.set('limit', String(pageSize));
          const res = await fetch(`/api/admin/providers?${params}`);
          if (!res.ok) throw new Error(t('导出失败'));
          const raw = await res.json();
          const { items, total: t } = this._normalizeListResponse(raw);
          total = t;
          providers = providers.concat(items);
          if (!items.length) break;
          page++;
          if (page > 500) break;
        }
      } catch (e) {
        this.showToast(e.message || t('导出失败'), 'error');
        return;
      }

      if (!providers.length) {
        this.showToast(t('暂无供应商数据可导出'), 'info');
        return;
      }

      const headers = [t('名称'), 'Base URL', t('格式'), t('密钥模式'), t('备注'), t('分组'),
                       t('模型同步地址'), t('额度查询'), t('代理'), t('状态'), t('创建者'), t('创建时间')];
      const rows = providers.map(p => {
        const isScriptKey = (p.key_mode || 'fixed') === 'script';
        let proxyEnabled = t('关闭');
        if (p.proxy_enabled) {
          if ((p.proxy_mode || 'pool') === 'single') {
            proxyEnabled = p.proxy_use_system ? t('系统代理') : (p.proxy_url ? t('单代理') : t('未配置'));
          } else {
            proxyEnabled = t('代理池');
          }
        }
        // 列表接口已脱敏，仅展示是否已配置 / 多 Key 数量 / 脚本模式
        const keyCount = p.api_key_count || 0;
        const keyDisplay = isScriptKey
          ? t('脚本刷新')
          : (keyCount > 1
            ? `${t('已配置')}${keyCount}${t('个')}${p.api_key_select_mode === 'weight' ? t('·权重') : t('·顺序')}`
            : (p.has_api_key || p.api_key || keyCount > 0 ? t('已配置') : t('未配置')));
        return [
          p.name || '',
          p.base_url || '',
          p.format || 'openai',
          keyDisplay,
          (p.notes || '').replace(/"/g, '""'),
          p.grp || '',
          p.models_url || '',
          p.quota_enabled ? t('启用') : t('关闭'),
          proxyEnabled,
          p.enabled ? t('启用') : t('禁用'),
          p.username || (p.created_by ? t('用户') : t('系统')) || '',
          p.created_at ? CRTime.formatTime(p.created_at) : ''
        ];
      });

      const csvContent = '\uFEFF' + [headers, ...rows].map(row =>
        row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',')
      ).join('\n');

      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `providers_${new Date().toISOString().split('T')[0]}.csv`;
      link.click();
      URL.revokeObjectURL(url);
      this.showToast(`${t('已导出')}${providers.length}${t('条')}`, 'success');
    },

    async executeBatchJsonPrices() {
      const input = document.getElementById('batchJsonPricesInput').value.trim();
      const resultEl = document.getElementById('batchJsonPricesResult');

      if (!input) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('请输入 JSON 数据');
        return;
      }

      let prices;
      try {
        prices = JSON.parse(input);
      } catch (e) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('JSON 格式错误: ') + e.message;
        return;
      }

      if (typeof prices !== 'object' || Array.isArray(prices) || Object.keys(prices).length === 0) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('JSON 格式不正确，需要是 { "model-id": {"in": 价格, "out": 价格} } 的对象');
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-set-prices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prices })
        });

        const data = await response.json();
        if (response.ok) {
          let msg = `${t('已更新')}${data.updated}${t('个模型的价格')}`;
          if (data.notFound && data.notFound.length > 0) {
            msg += `${t('\\n未找到的模型:')}${data.notFound.join(', ')}`;
          }
          resultEl.style.display = 'block';
          resultEl.style.color = 'var(--success)';
          resultEl.textContent = msg;
          this.loadModels();
          setTimeout(() => this.closeModals(), 1500);
        } else {
          resultEl.style.display = 'block';
          resultEl.style.color = 'var(--destructive)';
          resultEl.textContent = data.error || t('设置失败');
        }
      } catch (error) {
        console.error(t('JSON 批量定价失败:'), error);
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('请求失败: ') + error.message;
      }
    },

    // JSON 批量定参考价
    showBatchJsonRefPricesModal() {
      document.getElementById('batchJsonRefPricesInput').value = '';
      document.getElementById('batchJsonRefPricesResult').style.display = 'none';
      this.showModal('batchJsonRefPricesModal');
    },

    async executeBatchJsonRefPrices() {
      const input = document.getElementById('batchJsonRefPricesInput').value.trim();
      const resultEl = document.getElementById('batchJsonRefPricesResult');

      if (!input) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('请输入 JSON 数据');
        return;
      }

      let prices;
      try {
        prices = JSON.parse(input);
      } catch (e) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('JSON 格式错误: ') + e.message;
        return;
      }

      if (typeof prices !== 'object' || Array.isArray(prices) || Object.keys(prices).length === 0) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('JSON 格式不正确，需要是 { "model-id": {"in": 价格, "out": 价格} } 的对象');
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-set-reference-prices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prices })
        });

        const data = await response.json();
        if (response.ok) {
          let msg = `${t('已更新')}${data.updated}${t('个模型的参考价')}`;
          if (data.notFound && data.notFound.length > 0) {
            msg += `${t('\\n未找到的模型:')}${data.notFound.join(', ')}`;
          }
          resultEl.style.display = 'block';
          resultEl.style.color = 'var(--success)';
          resultEl.textContent = msg;
          this.loadModels();
          setTimeout(() => this.closeModals(), 1500);
        } else {
          resultEl.style.display = 'block';
          resultEl.style.color = 'var(--destructive)';
          resultEl.textContent = data.error || t('设置失败');
        }
      } catch (error) {
        console.error(t('JSON 批量定参考价失败:'), error);
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('请求失败: ') + error.message;
      }
    },

    // 批量按比例调整价格
    showBatchAdjustPricesModal() {
      const count = this.selectedModels.size;
      if (count === 0) return;
      document.getElementById('batchAdjustPricesCount').textContent = count;
      document.getElementById('batchAdjustPercentage').value = '10';
      this.showModal('batchAdjustPricesModal');
    },

    async executeBatchAdjustPrices() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const percentage = parseFloat(document.getElementById('batchAdjustPercentage').value);
      if (isNaN(percentage)) {
        alert(t('请输入有效的百分比'));
        return;
      }

      if (!await confirm(`${t('确定要将选中')}${ids.length}${t('个模型的价格')}${percentage >= 0 ? t('上涨') : t('下降')} ${Math.abs(percentage)}${t('% 吗？')}`)) {
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-update-prices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids,
            mode: 'multiply',
            percentage
          })
        });

        if (response.ok) {
          this.closeModals();
          this.loadModels();
          alert(t('价格调整成功'));
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('调整失败'));
        }
      } catch (error) {
        console.error(t('批量调整价格失败:'), error);
        alert(t('调整失败'));
      }
    },

    // 批量设置速率限制
    showBatchSetRateLimitModal() {
      const count = this.selectedModels.size;
      if (count === 0) return;
      document.getElementById('batchSetRateLimitCount').textContent = count;
      document.getElementById('batchRateLimitRpm').value = '0';
      document.getElementById('batchRateLimitTpm').value = '0';
      this.showModal('batchSetRateLimitModal');
    },

    async executeBatchSetRateLimit() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const rate_limit_rpm = parseInt(document.getElementById('batchRateLimitRpm').value) || 0;
      const rate_limit_tpm = parseInt(document.getElementById('batchRateLimitTpm').value) || 0;

      try {
        const response = await fetch('/api/admin/models/batch-update-ratelimit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids,
            rate_limit_rpm,
            rate_limit_tpm
          })
        });

        if (response.ok) {
          this.closeModals();
          this.loadModels();
          alert(t('速率限制设置成功'));
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('设置失败'));
        }
      } catch (error) {
        console.error(t('批量设置速率限制失败:'), error);
        alert(t('设置失败'));
      }
    },

    // ========== 批量修改模型说明 ==========

    showBatchEditDescModal() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      document.getElementById('batchEditDescCount').textContent = ids.length;

      // 显示选中的模型列表
      const listEl = document.getElementById('batchEditDescModelsList');
      const selectedModels = this.modelsData.filter(m => ids.includes(m.id));
      setHTML(listEl, selectedModels.map(m => `
        <div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">
          <span>${escapeHtml(m.upstream_model_id || m.name || m.id)}</span>
          <span style="color:var(--muted-foreground);max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(m.description || '-')}</span>
        </div>
      `).join(''));

      document.getElementById('batchDescMode').value = 'replace';
      document.getElementById('batchDescValue').value = '';
      document.getElementById('batchEditDescStatus').style.display = 'none';
      document.getElementById('batchDescValue').placeholder = t('输入新的模型说明...');

      this.showModal('batchEditDescModal');
    },

    toggleBatchDescMode() {
      const mode = document.getElementById('batchDescMode').value;
      const textarea = document.getElementById('batchDescValue');

      switch (mode) {
        case 'replace':
          textarea.placeholder = t('输入新的模型说明...');
          break;
        case 'append':
          textarea.placeholder = t('输入要追加的内容...');
          break;
        case 'prepend':
          textarea.placeholder = t('输入要前置的内容...');
          break;
      }
    },

    async executeBatchEditDesc() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const mode = document.getElementById('batchDescMode').value;
      const value = document.getElementById('batchDescValue').value.trim();
      const statusEl = document.getElementById('batchEditDescStatus');

      if (!value) {
        statusEl.style.display = 'block';
        statusEl.style.background = 'rgba(239,68,68,0.1)';
        statusEl.style.color = 'var(--destructive)';
        statusEl.textContent = t('请输入说明内容');
        return;
      }

      // 根据模式构建更新数据
      const updates = {};
      if (mode === 'replace') {
        updates.description = value;
      } else {
        // 对于追加/前置模式，需要获取现有说明
        updates.description = value;
        updates._mode = mode;
      }

      try {
        const response = await fetch('/api/admin/models/batch-update-description', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids,
            description: value,
            mode
          })
        });

        if (response.ok) {
          const result = await response.json();
          statusEl.style.display = 'block';
          statusEl.style.background = 'rgba(34,197,94,0.1)';
          statusEl.style.color = 'var(--success)';
          statusEl.textContent = `${t('成功更新')}${result.updated || ids.length}${t('个模型的说明')}`;
          setTimeout(() => {
            this.closeModals();
            this.loadModels();
          }, 1500);
        } else {
          const err = await response.json().catch(() => ({}));
          statusEl.style.display = 'block';
          statusEl.style.background = 'rgba(239,68,68,0.1)';
          statusEl.style.color = 'var(--destructive)';
          statusEl.textContent = err.error || t('更新失败');
        }
      } catch (error) {
        console.error(t('批量修改说明失败:'), error);
        statusEl.style.display = 'block';
        statusEl.style.background = 'rgba(239,68,68,0.1)';
        statusEl.style.color = 'var(--destructive)';
        statusEl.textContent = t('网络错误: ') + error.message;
      }
    },

    showBatchSetSeriesModal() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      document.getElementById('batchSetSeriesCount').textContent = ids.length;

      const listEl = document.getElementById('batchSetSeriesModelsList');
      const selectedModels = this.modelsData.filter(m => ids.includes(m.id));
      setHTML(listEl, selectedModels.map(m => `
        <div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">
          <span>${escapeHtml(m.upstream_model_id || m.name || m.id)}</span>
          <span style="color:var(--muted-foreground);">当前系列: ${escapeHtml(m.series || t('无'))}</span>
        </div>
      `).join(''));

      document.getElementById('batchSeriesValue').value = '';
      document.getElementById('batchSetSeriesStatus').style.display = 'none';

      this.showModal('batchSetSeriesModal');
    },

    async executeBatchSetSeries() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const series = document.getElementById('batchSeriesValue').value.trim();
      const statusEl = document.getElementById('batchSetSeriesStatus');

      try {
        const response = await fetch('/api/admin/models/batch-update-series', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, series })
        });

        if (response.ok) {
          const result = await response.json();
          statusEl.style.display = 'block';
          statusEl.style.background = 'rgba(34,197,94,0.1)';
          statusEl.style.color = 'var(--success)';
          statusEl.textContent = `${t('成功设置')}${result.updated || ids.length}${t('个模型的系列')}`;
          setTimeout(() => {
            this.closeModals();
            this.loadModels();
          }, 1500);
        } else {
          const err = await response.json().catch(() => ({}));
          statusEl.style.display = 'block';
          statusEl.style.background = 'rgba(239,68,68,0.1)';
          statusEl.style.color = 'var(--destructive)';
          statusEl.textContent = err.error || t('设置失败');
        }
      } catch (error) {
        console.error(t('批量设置系列失败:'), error);
        statusEl.style.display = 'block';
        statusEl.style.background = 'rgba(239,68,68,0.1)';
        statusEl.style.color = 'var(--destructive)';
        statusEl.textContent = t('网络错误: ') + error.message;
      }
    },

    // 系列图标管理
    async showSeriesIconsModal() {
      this.showModal('seriesIconsModal');
      await this.loadSeriesNames();
      await this.loadSeriesIcons();
    },

    async loadSeriesNames() {
      try {
        const select = document.getElementById('newSeriesName');
        setHTML(select, '<blora-option value="">' + t('选择系列...') + '</blora-option>');
        const seriesSet = new Set();
        this.modelsData.forEach(m => {
          if (m.series) seriesSet.add(m.series);
        });
        Array.from(seriesSet).sort().forEach(name => {
          appendHTML(select, `<blora-option value="${name}">${name}</blora-option>`);
        });
      } catch (error) {
        console.error(t('加载系列列表失败:'), error);
      }
    },

    async loadSeriesIcons() {
      try {
        const response = await fetch('/api/admin/series-icons');
        if (!response.ok) return;
        const icons = await response.json();
        const listEl = document.getElementById('seriesIconsList');
        if (icons.length === 0) {
          setHTML(listEl, '<div style="text-align:center;color:var(--muted-foreground);padding:20px;">' + t('暂无系列图标') + '</div>');
          return;
        }
        setHTML(listEl, icons.map(icon => `
          <div style="display:flex;align-items:center;gap:12px;padding:12px;border:1px solid var(--border);border-radius:8px;margin-bottom:8px;">
            ${icon.icon_url ? `<img src="${icon.icon_url}" style="width:32px;height:32px;object-fit:contain;border-radius:4px;" onerror="this.style.display='none'">` : '<div style="width:32px;height:32px;background:var(--muted);border-radius:4px;display:flex;align-items:center;justify-content:center;font-size:12px;color:var(--muted-foreground);">' + t('无') + '</div>'}
            <div style="flex:1;">
              <div style="font-weight:500;">${icon.name}</div>
              <div style="font-size:12px;color:var(--muted-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${icon.icon_url || t('未设置图标')}</div>
            </div>
            <button class="blora-button" title="${t('编辑')}" onclick="adminApp.editSeriesIcon('${icon.name}', '${icon.icon_url || ''}')" data-variant="secondary" data-size="icon">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
              </svg>
            </button>
            <button class="blora-button" title="${t('删除')}" onclick="adminApp.deleteSeriesIcon('${icon.name}')" data-variant="secondary" data-size="icon">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"/>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
              </svg>
            </button>
          </div>
        `).join(''));
      } catch (error) {
        console.error(t('加载系列图标失败:'), error);
      }
    },

    async addSeriesIcon() {
      const name = document.getElementById('newSeriesName').value.trim();
      const icon_url = document.getElementById('newSeriesIconUrl').value.trim();
      if (!name) {
        alert(t('请输入系列名称'));
        return;
      }
      try {
        const response = await fetch('/api/admin/series-icons', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, icon_url })
        });
        if (response.ok) {
          document.getElementById('newSeriesName').value = '';
          document.getElementById('newSeriesIconUrl').value = '';
          await this.loadSeriesIcons();
        } else {
          alert(t('添加失败'));
        }
      } catch (error) {
        alert(t('网络错误: ') + error.message);
      }
    },

    editSeriesIcon(name, currentUrl) {
      const newUrl = prompt(`${t('设置 "')}${name}${t('" 的图标 URL:')}`, currentUrl);
      if (newUrl === null) return;
      fetch('/api/admin/series-icons', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, icon_url: newUrl })
      }).then(() => this.loadSeriesIcons());
    },

    async deleteSeriesIcon(name) {
      if (!await confirm(`${t('确定要删除系列 "')}${name}${t('" 的图标配置吗？')}`)) return;
      try {
        await fetch(`/api/admin/series-icons/${encodeURIComponent(name)}`, { method: 'DELETE' });
        await this.loadSeriesIcons();
      } catch (error) {
        alert(t('删除失败: ') + error.message);
      }
    },

    // 按参考价百分比批量设置价格
    showBatchAdjustByRefModal() {
      const count = this.selectedModels.size;
      if (count === 0) return;
      document.getElementById('batchAdjustByRefCount').textContent = count;
      document.getElementById('batchRefInputPct').value = '100';
      document.getElementById('batchRefOutputPct').value = '100';
      document.getElementById('batchAdjustByRefPreview').style.display = 'none';
      clearChildren(document.getElementById('batchAdjustByRefPreviewBody'));
      document.getElementById('batchAdjustByRefStatus').style.display = 'none';
      document.getElementById('batchAdjustByRefConfirmBtn').style.display = 'none';
      this.showModal('batchAdjustByRefModal');
    },

    async previewBatchAdjustByRef() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const inputPct = parseFloat(document.getElementById('batchRefInputPct').value);
      const outputPct = parseFloat(document.getElementById('batchRefOutputPct').value);

      if (isNaN(inputPct) || isNaN(outputPct)) {
        alert(t('请输入有效的百分比'));
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-adjust-by-reference-preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, input_pct: inputPct, output_pct: outputPct })
        });

        if (response.ok) {
          const data = await response.json();
          const tbody = document.getElementById('batchAdjustByRefPreviewBody');
          setHTML(tbody, data.preview.map(m => `
            <tr>
              <td style="padding:6px 8px;border-bottom:1px solid var(--border);">${m.name || m.id}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);">¥${m.current_input.toFixed(4)}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);color:var(--muted-foreground);">${m.ref_input > 0 ? '¥' + m.ref_input.toFixed(4) : '-'}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);font-weight:600;color:var(--brand-blue);">${m.new_input != null ? '¥' + m.new_input.toFixed(4) : '-'}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);">¥${m.current_output.toFixed(4)}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);color:var(--muted-foreground);">${m.ref_output > 0 ? '¥' + m.ref_output.toFixed(4) : '-'}</td>
              <td style="padding:6px 8px;text-align:right;border-bottom:1px solid var(--border);font-weight:600;color:var(--brand-blue);">${m.new_output != null ? '¥' + m.new_output.toFixed(4) : '-'}</td>
            </tr>
          `).join(''));
          document.getElementById('batchAdjustByRefPreview').style.display = 'block';
          document.getElementById('batchAdjustByRefConfirmBtn').style.display = 'inline-flex';
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('预览失败'));
        }
      } catch (error) {
        console.error(t('预览失败:'), error);
        alert(t('预览失败: ') + error.message);
      }
    },

    async executeBatchAdjustByRef() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const inputPct = parseFloat(document.getElementById('batchRefInputPct').value);
      const outputPct = parseFloat(document.getElementById('batchRefOutputPct').value);

      if (isNaN(inputPct) || isNaN(outputPct)) {
        alert(t('请输入有效的百分比'));
        return;
      }

      if (!await confirm(`${t('确定要将选中的')}${ids.length}${t('个模型的价格设置为参考价的')}${inputPct}%/${outputPct}${t('% 吗？')}`)) {
        return;
      }

      const statusEl = document.getElementById('batchAdjustByRefStatus');
      try {
        const response = await fetch('/api/admin/models/batch-adjust-by-reference', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, input_pct: inputPct, output_pct: outputPct })
        });

        if (response.ok) {
          const result = await response.json();
          statusEl.style.display = 'block';
          statusEl.style.color = 'var(--success)';
          statusEl.textContent = `${t('成功设置')}${result.updated || ids.length}${t('个模型的价格')}`;
          this.loadModels();
          setTimeout(() => this.closeModals(), 1500);
        } else {
          const err = await response.json().catch(() => ({}));
          statusEl.style.display = 'block';
          statusEl.style.color = 'var(--destructive)';
          statusEl.textContent = err.error || t('设置失败');
        }
      } catch (error) {
        console.error(t('按参考价设置价格失败:'), error);
        statusEl.style.display = 'block';
        statusEl.style.color = 'var(--destructive)';
        statusEl.textContent = t('设置失败: ') + error.message;
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
