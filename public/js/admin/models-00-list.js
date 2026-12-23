// public/js/admin/models-00-list.js — extracted model admin methods.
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
                <span data-fluent-icon="developer-board-20-regular" data-fluent-size="20" aria-hidden="true"></span>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${this.modelsTotal}</span>
                <span class="admin-stat-card-label">${t('总模型数')}</span>
              </div>
            </div>
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon green">
                <span data-fluent-icon="checkmark-circle-20-regular" data-fluent-size="20" aria-hidden="true"></span>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${enabledCount}</span>
                <span class="admin-stat-card-label">${t('已启用')}</span>
              </div>
            </div>
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon purple">
                <span data-fluent-icon="server-20-regular" data-fluent-size="20" aria-hidden="true"></span>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${providerCount}</span>
                <span class="admin-stat-card-label">${t('供应商数')}</span>
              </div>
            </div>
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon amber">
                <span data-fluent-icon="money-20-regular" data-fluent-size="20" aria-hidden="true"></span>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">¥${Number(avgInputPrice).toFixed(4)}</span>
                <span class="admin-stat-card-label">${t('平均输入价')}</span>
              </div>
            </div>
          `);
        }

        this.updateProviderFilter(this._adminProvidersShell);
        this.updateSeriesFilter(
          Array.isArray(raw.series_options) ? raw.series_options : (Array.isArray(raw.series) ? raw.series : series),
          []
        );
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
      const byName = new Map();
      const addSeries = (item) => {
        const value = typeof item === 'string'
          ? String(item).trim()
          : String(item?.value || item?.series || item?.model_series || item?.name || item?.label || '').trim();
        if (!value) return;
        const iconUrl = typeof item === 'object' && item
          ? String(item.series_icon_url || item.icon_url || '').trim()
          : '';
        const option = typeof item === 'object' && item
          ? {
              ...item,
              value,
              label: String(item.label || item.name || value),
              name: String(item.name || value),
              series: String(item.series || item.model_series || value),
              model_series: String(item.model_series || item.series || value),
              series_icon_url: String(item.series_icon_url || item.icon_url || ''),
              icon_url: String(item.icon_url || item.series_icon_url || '')
            }
          : { value, label: value, name: value, series: value, model_series: value, series_icon_url: '', icon_url: '' };
        const existing = byName.get(value);
        if (!existing || (!existing.series_icon_url && iconUrl)) byName.set(value, option);
      };
      (Array.isArray(seriesList) ? seriesList : []).forEach(addSeries);
      (models || []).forEach(model => addSeries(model));
      const series = [...byName.values()].sort((a, b) => a.value.localeCompare(b.value, 'zh-CN'));
      const optionsHtml = '<blora-option value="">' + t('全部系列') + '</blora-option>' + series.map(item => {
        const icon = window.ModelIcon?.modelIconOptionAttr(item, escapeHtml) || '';
        return `<blora-option value="${escapeHtml(item.value)}"${icon}>${escapeHtml(item.label || item.value)}</blora-option>`;
      }).join('');
      selects.forEach(select => {
        setHTML(select, optionsHtml);
        if (current && series.some(item => item.value === current)) select.value = current;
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
      const modelMult = window.ModelMultiplier.format(model.model_multiplier);
      const isDisabled = !model.enabled;
      const rpm = parseInt(model.rate_limit_rpm) || 0;
      const tpm = parseInt(model.rate_limit_tpm) || 0;
      const idAttr = escapeHtml(modelId);
      const seriesIconHtml = window.ModelIcon?.modelIconHtml(model, {
        className: 'ml-model-series-icon',
        escape: escapeHtml
      }) || '';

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
                  ? '<span data-fluent-icon="checkmark-16-regular" data-fluent-size="16" aria-hidden="true"></span>'
                  : ''}
              </span>
              ${seriesIconHtml}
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
            ${window.BenchmarkRankings?.render ? window.BenchmarkRankings.render(model, { t, locale: document.documentElement.lang || undefined }) : ''}
            <div class="model-library-item-price">
              <span class="model-price-item">
                <span class="model-price-label">${t('倍率')}</span>
                <span class="model-price-value">${modelMult}</span>
              </span>
              <span class="model-price-item">
                <span class="model-price-label">${t('输入')}</span>
                <span class="model-price-value">¥${parseFloat(model.input_price_per_1k_tokens || 0).toFixed(4)}</span>
              </span>
              <span class="model-price-item">
                <span class="model-price-label">${t('输出')}</span>
                <span class="model-price-value">¥${parseFloat(model.output_price_per_1k_tokens || 0).toFixed(4)}</span>
              </span>
              ${(rpm > 0 || tpm > 0) ? `
                <span class="model-price-item">
                  <span class="model-price-label">${t('速率')}</span>
                  <span class="model-price-value">${rpm > 0 ? rpm + 'RPM' : ''}${rpm > 0 && tpm > 0 ? '/' : ''}${tpm > 0 ? tpm.toLocaleString() + 'TPM' : ''}</span>
                </span>` : ''}
            </div>
            <div class="trace-latest" data-trace-latest="${idAttr}"></div>
            ${this._renderModelUptimeSlot(modelId, displayName)}
          </div>
          <div class="model-library-item-actions" style="margin-left:0;margin-top:10px;justify-content:flex-end;">
            <button type="button" class="blora-button" data-admin-model-action="trace" data-model-id="${idAttr}" data-variant="outline" data-size="sm">${t('模型归因')}</button>
            <button type="button" class="blora-button model-test-btn" title="${t('测试')}"
              data-admin-model-action="test" data-model-id="${idAttr}" data-variant="outline" data-size="sm">${t('测试')}</button>
            <button type="button" class="blora-button"
              data-admin-model-action="edit" data-model-id="${idAttr}" data-variant="outline" data-size="sm">${t('编辑')}</button>
            <button type="button" class="blora-button" style="color:var(--destructive);"
              data-admin-model-action="delete" data-model-id="${idAttr}" data-variant="outline" data-size="sm">${t('删除')}</button>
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
            <span data-fluent-icon="box-32-regular" data-fluent-size="32" style="margin-bottom:16px;opacity:0.5;color:var(--muted-foreground)" aria-hidden="true"></span>
            <p style="font-size:15px;color:var(--muted-foreground);margin:0;">${t('暂无匹配的模型')}</p>
            <p style="font-size:13px;color:var(--muted-foreground);margin:8px 0 0;opacity:0.7;">${t('可调整筛选条件，或点击「添加模型」')}</p>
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
                      <span class="collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                      ${renderProviderNameTag(p.name || key)}
                      ${selectedCount > 0 ? `${'<span class="blora-badge model-item-badge owner" data-variant="info">' + t('已选')}${selectedCount}</span>` : ''}
                    </div>
                    <div class="model-library-provider-actions">
                      <blora-checkbox class="admin-models-provider-select-all" label="全选本页" data-provider-key="${keyAttr}" ${allSelected ? 'checked' : ''}></blora-checkbox>
                      <button type="button" class="blora-button model-test-btn" style="padding:4px 8px;font-size:11px;"
                        title="${t('测试此供应商下当前筛选模型')}"
                        data-admin-model-action="test-provider" data-provider-key="${keyAttr}" data-variant="secondary" data-size="sm">${t('测试')}</button>
                      <button type="button" class="blora-button" data-admin-model-action="trace-provider" data-provider-key="${keyAttr}" data-variant="secondary" data-size="sm">${t('模型归因')}</button>
                      <span class="provider-model-count">${totalCount} ${t('个模型')}${enabledCount != null && enabledCount !== totalCount ? ` · ${enabledCount}${t('启用')}` : ''}</span>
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
            data-admin-model-action="provider-page" data-provider-key="${keyAttr}" data-page="${page - 1}">${t('上一页')}</button>
          ${pageButtons}
          <button type="button" class="model-library-page-btn" ${page < totalPages ? '' : 'disabled'}
            data-admin-model-action="provider-page" data-provider-key="${keyAttr}" data-page="${page + 1}">${t('下一页')}</button>
          <span class="model-library-page-summary">${t('共')} ${total} ${t('个')}</span>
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
          setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">${t('加载失败，')}<a href="#" data-admin-model-action="retry-provider" data-provider-key="${escapeHtml(key)}" data-page="${pageNum}">${t('重试')}</a></span></div>`);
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
            ? '<span data-fluent-icon="checkmark-16-regular" data-fluent-size="16" aria-hidden="true"></span>'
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
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
