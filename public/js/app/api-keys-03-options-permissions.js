// public/js/app/api-keys-03-options-permissions.js — extracted API key methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _buildKeyPickerProviderModelsUrl(team, provider, page) {
      const query = this._getKeyPickerProviderModelsQuery(team, provider, page);
      const params = new URLSearchParams();
      params.set('page', query.page);
      params.set('limit', query.limit);
      if (query.search) params.set('search', query.search);
      if (query.series && query.series !== 'all') params.set('series', query.series);
      if (query.test && query.test !== 'all') params.set('test', query.test);
      if (query.sort && query.sort !== 'default') params.set('sort', query.sort);
      return `/api/user/team/${encodeURIComponent(team.team_id)}/provider/${encodeURIComponent(provider.provider_id)}/models?${params.toString()}`;
    },

    async _loadKeyPickerProviderModels(team, provider, providerEl, options = {}) {
      const ctx = this._keyModelPicker;
      if (!ctx) return;
      const providerKey = this._keyPickerProviderKey(team, provider);
      const page = Math.max(parseInt(options.page || provider.models_page || 1, 10) || 1, 1);
      const queryKey = this._getKeyPickerProviderModelsQueryKey(team, provider);
      if (!options.force && provider.models_loaded && provider.models_page === page && provider.models_query_key === queryKey) return;
      const existingLoad = ctx.loadingPromises.get(providerKey);
      if (existingLoad) {
        await existingLoad.catch(() => {});
        if (provider.models_loaded && provider.models_page === page && provider.models_query_key === queryKey) {
          const freshEl = providerEl
            ? document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`) || providerEl
            : null;
          if (freshEl) {
            freshEl.classList.remove('collapsed');
            this._renderKeyPickerProviderModelsInto(freshEl, provider, team);
          }
          return;
        }
        if (ctx.loadingProviders.has(providerKey)) return;
      }

      ctx.loadingProviders.add(providerKey);
      let resolveLoad;
      const loadPromise = new Promise(resolve => { resolveLoad = resolve; });
      ctx.loadingPromises.set(providerKey, loadPromise);
      if (providerEl) {
        const list = providerEl.querySelector('.model-library-list');
        if (list) setHTML(list, `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">${inlineLoadingHtml(t('正在加载模型...'), 'sm')}</div>`);
      }

      try {
        const res = await fetch(this._buildKeyPickerProviderModelsUrl(team, provider, page));
        if (!res.ok) {
          let detail = '';
          try { const b = await res.json(); detail = b?.error || ''; } catch (_) { /* ignore */ }
          throw new Error(`HTTP ${res.status}${detail ? ': ' + detail : ''}`);
        }
        const data = await res.json();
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
        if (!ctx.search && ctx.seriesFilter === 'all' && ctx.testFilter === 'all') {
          provider.model_count = data.pagination?.total ?? provider.model_count ?? provider.models.length;
        }

        const freshEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`)
          || (providerEl && providerEl.isConnected ? providerEl : null);
        // 不依赖原始 providerEl 是否仍有效，否则成功后不渲染
        if (freshEl) {
          freshEl.classList.remove('collapsed');
          try {
            this._renderKeyPickerProviderModelsInto(freshEl, provider, team);
          } catch (renderErr) {
            console.warn(t('[API Key 模型选择] 渲染失败:'), renderErr?.message || renderErr);
          }
        }
        this._refreshKeyPickerProviderTestSummary(team, provider);
        this._rebuildKeyModelPickerSeriesFilter();
      } catch (e) {
        console.warn(t('[API Key 模型选择] 加载供应商模型失败:'), {
          teamId: team.team_id,
          providerId: provider.provider_id,
          page,
          error: e?.message || String(e)
        });
        const failEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`)
          || (providerEl && providerEl.isConnected ? providerEl : null);
        if (failEl) {
          const listEl = failEl.querySelector('.model-library-list');
          if (listEl) setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">${t('加载失败，')}<a href="#" onclick="event.preventDefault();app.retryKeyModelPickerProviderModels('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}\')">${t('重试')}</a></span></div>`);
        }
      } finally {
        ctx.loadingProviders.delete(providerKey);
        if (ctx.loadingPromises.get(providerKey) === loadPromise) ctx.loadingPromises.delete(providerKey);
        resolveLoad();
        if (ctx.search && !ctx.searchRafPending) {
          ctx.searchRafPending = true;
          requestAnimationFrame(() => {
            if (!this._keyModelPicker) return;
            this._keyModelPicker.searchRafPending = false;
            if (this._keyModelPicker.search) this.filterAndRenderKeyModelPicker();
          });
        }
      }
    },

    async retryKeyModelPickerProviderModels(teamId, providerId) {
      const providerEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(teamId)}"][data-provider-id="${CSS.escape(providerId)}"]`);
      if (!providerEl) return;
      const { team, provider } = this._findKeyPickerTeamProvider(teamId, providerId);
      if (!team || !provider) return;
      provider.models_loaded = false;
      await this._loadKeyPickerProviderModels(team, provider, providerEl, { page: 1, force: true });
    },

    _renderKeyPickerProviderModelsInto(providerEl, provider, team) {
      const listEl = providerEl.querySelector('.model-library-list');
      const ctx = this._keyModelPicker;
      if (!listEl || !ctx) return;
      const queryKey = this._getKeyPickerProviderModelsQueryKey(team, provider);
      if (!provider.models_loaded || provider.models_query_key !== queryKey) {
        this._loadKeyPickerProviderModels(team, provider, providerEl, { page: 1, force: true });
        return;
      }
      if (!provider.models || provider.models.length === 0) {
        const hasActiveFilter = ctx.search || ctx.seriesFilter !== 'all' || ctx.testFilter !== 'all';
        setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text">${hasActiveFilter ? t('没有符合筛选条件的模型') : t('该供应商下暂无模型')}</span></div>`);
        return;
      }

      const isProviderDisabled = provider.provider_enabled === false;
      setHTML(listEl, provider.models.map(model => this._renderModelLibraryItem(model, team, ctx.currentModel, isProviderDisabled, {
        mode: 'keyPicker',
        onClick: `app.selectKeyModelFromPicker('${this._jsString(model.model_id || model.id)}','${this._jsString(model.name || model.alias || model.upstream_model_id || '')}')`
      })).join('') + this._renderKeyPickerProviderPagination(team, provider));
      this._loadModelUptimeForIds(provider.models.map(m => m.model_id || m.id));
      const countEl = providerEl.querySelector('.provider-model-count');
      if (countEl) countEl.textContent = `${provider.model_count ?? provider.pagination?.total ?? provider.models.length}${t('个模型')}`;
    },

    _renderKeyPickerProviderPagination(team, provider) {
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
        return `${gap}<button class="blora-button model-library-page-btn ${p === current ? 'active' : ''}" ${p === current ? 'disabled' : ''} onclick="event.stopPropagation();app.loadKeyModelPickerProviderPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${p})">${p}</button>`;
      }).join('');
      return `
        <div class="model-library-pagination">
          <button class="blora-button model-library-page-btn" ${pagination.has_prev ? '' : 'disabled'} onclick="event.stopPropagation();app.loadKeyModelPickerProviderPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current - 1})">${t('上一页')}</button>
          ${pageButtons}
          <button class="blora-button model-library-page-btn" ${pagination.has_next ? '' : 'disabled'} onclick="event.stopPropagation();app.loadKeyModelPickerProviderPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current + 1})">${t('下一页')}</button>
          <span class="model-library-page-summary">${t('共')} ${pagination.total} ${t('个')}</span>
        </div>
      `;
    },

    _refreshKeyPickerProviderTestSummary(team, provider) {
      if (!team || !provider) return;
      const root = document.getElementById('keyModelPickerContent');
      const providerEl = root?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`);
      const summaryEl = providerEl?.querySelector('.provider-test-summary');
      if (!summaryEl) return;
      const summary = this._computeProviderTestSummary(provider);
      const formatted = this._formatProviderTestSummary(summary);
      summaryEl.className = `provider-test-summary ${formatted.className}`;
      summaryEl.title = formatted.title;
      summaryEl.textContent = formatted.text;
    },

    async loadKeyModelPickerProviderPage(teamId, providerId, page) {
      const { team, provider } = this._findKeyPickerTeamProvider(teamId, providerId);
      if (!team || !provider) return;
      const providerEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`);
      if (!providerEl) return;
      providerEl.classList.remove('collapsed');
      await this._loadKeyPickerProviderModels(team, provider, providerEl, { page, force: true });
    },

    _ensureKeyPickerProviderModelsLoadedByName(providerName) {
      const ctx = this._keyModelPicker;
      if (!ctx?.data) return;
      for (const team of ctx.data.teams || []) {
        for (const provider of team.providers || []) {
          if (provider.provider_name !== providerName) continue;
          if (provider.models_loaded && provider.models_query_key === this._getKeyPickerProviderModelsQueryKey(team, provider)) continue;
          const providerEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`);
          if (providerEl) {
            providerEl.classList.remove('collapsed');
            this._loadKeyPickerProviderModels(team, provider, providerEl, { page: 1, force: true });
          }
        }
      }
    },

    _captureKeyPickerExpandedState() {
      const root = document.getElementById('keyModelPickerContent');
      return {
        collapsedTeams: new Set([...(root?.querySelectorAll('.model-library-team.collapsed') || [])].map(el => String(el.getAttribute('data-team-id')))),
        expandedProviders: new Set([...(root?.querySelectorAll('.model-library-provider:not(.collapsed)') || [])].map(el => `${el.getAttribute('data-team-id')}::${el.getAttribute('data-provider-id')}`))
      };
    },

    _restoreKeyPickerExpandedState(state) {
      if (!state) return;
      const root = document.getElementById('keyModelPickerContent');
      if (!root) return;
      root.querySelectorAll('.model-library-team').forEach(el => {
        if (state.collapsedTeams?.has(String(el.getAttribute('data-team-id')))) el.classList.add('collapsed');
      });
      root.querySelectorAll('.model-library-provider').forEach(el => {
        const key = `${el.getAttribute('data-team-id')}::${el.getAttribute('data-provider-id')}`;
        if (!state.expandedProviders?.has(key)) return;
        el.classList.remove('collapsed');
        const { team, provider } = this._findKeyPickerTeamProvider(el.getAttribute('data-team-id'), el.getAttribute('data-provider-id'));
        // 同主库：未加载时让渲染函数触发按需加载，避免展开卡片空白
        if (team && provider) this._renderKeyPickerProviderModelsInto(el, provider, team);
      });
    },

    _renderKeyModelQueueList() {
      const listEl = document.getElementById('keyModelQueueList');
      const ctx = this._keyModelPicker;
      if (!listEl || !ctx) return;
      const queue = ctx.queue || [];
      if (!queue.length) {
        setHTML(listEl, '<span class="kp-queue__empty">' + t('第一项为首选，可拖拽排序') + '</span>');
        return;
      }
      // 渲染前尽量把「只显示了 id」的项解析成可读名称
      for (const item of queue) {
        if (!item) continue;
        if (!item.name || this._looksLikeBareModelId(item.name, item.id)) {
          const resolved = this._resolveKeyPickerModelName(item.id, item.name);
          if (resolved) item.name = resolved;
        }
      }
      setHTML(listEl, queue.map((item, index) => {
        const displayName = item.name || item.id;
        const icon = window.ModelIcon?.modelIconHtml(item, {
          className: 'kp-queue-icon',
          escape: escapeHtml
        }) || '';
        return `<span class="blora-tag blora-tag--removable kp-queue__tag" draggable="true" data-model-id="${escapeHtml(item.id)}"${index === 0 ? ' data-variant="primary"' : ''} title="${escapeHtml(displayName)}">${index + 1}.${icon}${escapeHtml(displayName)}${index === 0 ? ' · ' + t('首选') : ''}<button type="button" class="blora-tag__close" aria-label="${escapeHtml(t('移除') + ' ' + displayName)}" onclick="event.stopPropagation();app.removeKeyModelFromQueue('${this._jsString(item.id)}')"></button></span>`;
      }).join(''));
    },

    _ensureKeyModelQueueDragBound() {
      const listEl = document.getElementById('keyModelQueueList');
      if (!listEl || listEl.dataset.dragBound === '1') return;
      listEl.dataset.dragBound = '1';

      listEl.addEventListener('dragstart', (e) => {
        const item = e.target.closest('.kp-queue__tag');
        if (!item || !listEl.contains(item)) return;
        // 点在移除按钮上不启动拖拽
        if (e.target.closest('button, a, input')) {
          e.preventDefault();
          return;
        }
        const modelId = item.getAttribute('data-model-id');
        if (!modelId) return;
        this._keyQueueDragId = modelId;
        this._keyQueueDropTargetId = null;
        this._keyQueueDropBefore = true;
        item.classList.add('kp-queue__tag--dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', modelId);
        // 半透明拖拽预览
        if (e.dataTransfer.setDragImage) {
          e.dataTransfer.setDragImage(item, 24, 16);
        }
      });

      listEl.addEventListener('dragover', (e) => {
        if (!this._keyQueueDragId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const target = e.target.closest('.kp-queue__tag');
        listEl.querySelectorAll('.kp-queue__tag--over, .kp-queue__tag--before, .kp-queue__tag--after')
          .forEach(el => el.classList.remove('kp-queue__tag--over', 'kp-queue__tag--before', 'kp-queue__tag--after'));
        if (!target || target.classList.contains('kp-queue__tag--dragging')) return;
        const rect = target.getBoundingClientRect();
        const before = e.clientX < rect.left + rect.width / 2;
        target.classList.add('kp-queue__tag--over', before ? 'kp-queue__tag--before' : 'kp-queue__tag--after');
        this._keyQueueDropTargetId = target.getAttribute('data-model-id');
        this._keyQueueDropBefore = before;
      });

      listEl.addEventListener('dragleave', (e) => {
        // 仅在真正离开列表时清理高亮
        if (!listEl.contains(e.relatedTarget)) {
          listEl.querySelectorAll('.kp-queue__tag--over, .kp-queue__tag--before, .kp-queue__tag--after')
            .forEach(el => el.classList.remove('kp-queue__tag--over', 'kp-queue__tag--before', 'kp-queue__tag--after'));
        }
      });

      listEl.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const fromId = this._keyQueueDragId || (e.dataTransfer && e.dataTransfer.getData('text/plain'));
        const toId = this._keyQueueDropTargetId;
        const before = this._keyQueueDropBefore !== false;
        if (fromId && toId && String(fromId) !== String(toId)) {
          this.reorderKeyModelQueue(fromId, toId, before);
        } else {
          this._cleanupKeyQueueDrag();
        }
      });

      listEl.addEventListener('dragend', () => {
        this._cleanupKeyQueueDrag();
      });
    },

    _cleanupKeyQueueDrag() {
      this._keyQueueDragId = null;
      this._keyQueueDropTargetId = null;
      this._keyQueueDropBefore = true;
      const listEl = document.getElementById('keyModelQueueList');
      if (!listEl) return;
      listEl.querySelectorAll('.kp-queue__tag--dragging, .kp-queue__tag--over, .kp-queue__tag--before, .kp-queue__tag--after')
        .forEach(el => el.classList.remove('kp-queue__tag--dragging', 'kp-queue__tag--over', 'kp-queue__tag--before', 'kp-queue__tag--after'));
    },

    reorderKeyModelQueue(fromId, toId, before = true) {
      const ctx = this._keyModelPicker;
      if (!ctx?.queue?.length) return;
      const fromIdx = ctx.queue.findIndex(m => String(m.id) === String(fromId));
      if (fromIdx < 0) return;
      const [item] = ctx.queue.splice(fromIdx, 1);
      let insertIdx = ctx.queue.findIndex(m => String(m.id) === String(toId));
      if (insertIdx < 0) {
        ctx.queue.push(item);
      } else {
        if (!before) insertIdx += 1;
        ctx.queue.splice(insertIdx, 0, item);
      }
      this._syncKeyModelPickerQueueState();
    },

    _syncKeyModelPickerQueueState() {
      const ctx = this._keyModelPicker;
      if (!ctx) return;
      ctx.assignedModelIds = new Set((ctx.queue || []).map(m => String(m.id)));
      ctx.currentModel = ctx.queue?.[0]
        ? {
          ...ctx.queue[0],
          id: ctx.queue[0].id,
          name: ctx.queue[0].name,
          series: ctx.queue[0].series || '',
          alias: ctx.queue[0].alias || '',
          upstream_model_id: ctx.queue[0].upstream_model_id || '',
          provider_base_url: ctx.queue[0].provider_base_url || ctx.queue[0].base_url || '',
          icon_url: ctx.queue[0].icon_url || '',
          series_icon_url: ctx.queue[0].series_icon_url || '',
          provider_name: ctx.queue[0].provider_name || ''
        }
        : null;
      this._renderKeyModelQueueList();
      this.filterAndRenderKeyModelPicker();
    },

    moveKeyModelQueueItem(modelId, delta) {
      const ctx = this._keyModelPicker;
      if (!ctx?.queue) return;
      const idx = ctx.queue.findIndex(m => String(m.id) === String(modelId));
      if (idx < 0) return;
      const next = idx + delta;
      if (next < 0 || next >= ctx.queue.length) return;
      const [item] = ctx.queue.splice(idx, 1);
      ctx.queue.splice(next, 0, item);
      this._syncKeyModelPickerQueueState();
    },

    removeKeyModelFromQueue(modelId) {
      const ctx = this._keyModelPicker;
      if (!ctx?.queue) return;
      ctx.queue = ctx.queue.filter(m => String(m.id) !== String(modelId));
      this._syncKeyModelPickerQueueState();
    },

    selectKeyModelFromPicker(modelId, modelName) {
      const ctx = this._keyModelPicker;
      if (!ctx?.keyId || !modelId) return;
      if (ctx.autoBind) {
        this._autoBindKeyModelFromPicker(modelId, modelName);
        return;
      }
      const id = String(modelId);
      const existingIdx = (ctx.queue || []).findIndex(m => String(m.id) === id);
      if (existingIdx >= 0) {
        // 再次点击已在队列中的模型：移除
        ctx.queue.splice(existingIdx, 1);
        this._syncKeyModelPickerQueueState();
        return;
      }
      if ((ctx.queue || []).length >= 10) {
        this.showToast(t('模型队列最多 10 个'), 'error');
        return;
      }
      const resolvedName = this._resolveKeyPickerModelName(modelId, modelName);
      const model = this._findModelInKeyPicker(modelId);
      if (!ctx.queue) ctx.queue = [];
      ctx.queue.push({
        ...(model || {}),
        id,
        name: resolvedName,
        series: model?.series || '',
        alias: model?.alias || '',
        upstream_model_id: model?.upstream_model_id || '',
        provider_base_url: model?.provider_base_url || model?.base_url || '',
        icon_url: model?.icon_url || '',
        series_icon_url: model?.series_icon_url || '',
        provider_name: model?.provider_name || ''
      });
      this._syncKeyModelPickerQueueState();
    },

    // 路由入口（卡片 route pill）：点选模型即设为首选并立即落库，其余队列项保留为回退
    async _autoBindKeyModelFromPicker(modelId, modelName) {
      const ctx = this._keyModelPicker;
      if (!ctx || ctx._autoBindSaving) return;
      const id = String(modelId);
      const keyId = ctx.keyId;
      const prevQueue = (ctx.queue || []).map(m => ({ ...m }));
      if (prevQueue.length === 1 && String(prevQueue[0].id) === id) {
        this.closeModals();
        this.showToast(`${t('已绑定：')}${prevQueue[0].name || id}`, 'info');
        return;
      }
      const resolvedName = this._resolveKeyPickerModelName(modelId, modelName);
      const model = this._findModelInKeyPicker(modelId);
      const entry = {
        ...(model || {}),
        id,
        name: resolvedName,
        series: model?.series || '',
        alias: model?.alias || '',
        upstream_model_id: model?.upstream_model_id || '',
        provider_base_url: model?.provider_base_url || model?.base_url || '',
        icon_url: model?.icon_url || '',
        series_icon_url: model?.series_icon_url || '',
        provider_name: model?.provider_name || ''
      };
      const nextQueue = [entry, ...prevQueue.filter(m => String(m.id) !== id)].slice(0, 10);
      const modelIds = nextQueue.map(m => String(m.id));

      ctx._autoBindSaving = true;
      ctx.queue = nextQueue;
      this._syncKeyModelPickerQueueState();
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || t('保存失败'));
        }
        this.closeModals();
        await this._refreshAfterKeyModelBind(entry);
        this.showToast(`${t('已绑定：')}${entry.name || id}`, 'success');
      } catch (error) {
        ctx.queue = prevQueue;
        this._syncKeyModelPickerQueueState();
        console.error(t('保存密钥绑定模型失败:'), error);
        this.showToast(error?.message || t('保存失败'), 'error');
      } finally {
        ctx._autoBindSaving = false;
      }
    },

    async _refreshAfterKeyModelBind(currentModelInfo) {
      const onApiKeysPage = this.currentPage === 'apiKeys' && !!document.getElementById('usageOverview');
      if (onApiKeysPage) {
        try { await this.loadApiKeys(); } catch (_) {}
      }
      // 同步本地 Key 缓存，保证切到模型库页前读取到的也是最新绑定
      try {
        const res = await fetch('/api/user/api-keys');
        if (res.ok) {
          const all = await res.json();
          if (Array.isArray(all)) {
            this._lastApiKeys = all;
            if (Array.isArray(this._libraryKeys)) {
              for (const lk of this._libraryKeys) {
                const fresh = all.find(k => Number(k.id) === Number(lk.id));
                if (fresh) Object.assign(lk, fresh);
              }
            }
            if (currentModelInfo?.id && this._librarySelectedKeyId != null
              && (this._libraryKeys || []).some(k => Number(k.id) === Number(this._librarySelectedKeyId))) {
              this._libraryCurrentModel = null;
            }
          }
        }
      } catch (_) {}
      if (this.currentPage === 'modelLibrary') {
        try { await this._loadLibraryKeys?.(); } catch (_) {}
        this._refreshExpandedProviderLists?.('selection');
        this._updateLibraryBindingBar?.();
      }
    },

    _resolveKeyPickerModelName(modelId, hintName) {
      const hint = (hintName != null && String(hintName).trim()) ? String(hintName).trim() : '';
      // 提示名若不像裸 UUID/长 id，优先使用
      if (hint && hint !== String(modelId) && !this._looksLikeBareModelId(hint, modelId)) {
        return hint;
      }
      const model = this._findModelInKeyPicker(modelId);
      const fromModel = model?.name || model?.alias || model?.upstream_model_id || '';
      if (fromModel && String(fromModel).trim()) return String(fromModel).trim();
      return hint || String(modelId);
    },

    _looksLikeBareModelId(name, modelId) {
      if (!name) return true;
      if (String(name) === String(modelId)) return true;
      // 常见 UUID
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(name));
    },

    _findModelInKeyPicker(modelId) {
      const ctx = this._keyModelPicker;
      if (!ctx || modelId == null) return null;
      const want = String(modelId);

      const matchInList = (list) => {
        if (!Array.isArray(list)) return null;
        return list.find(m => String(m?.model_id || m?.id) === want) || null;
      };

      // 1) 已加载的供应商模型明细
      for (const team of ctx.data?.teams || []) {
        for (const provider of team.providers || []) {
          const found = matchInList(provider.models);
          if (found) return found;
        }
      }

      // 2) 全局搜索结果（按需搜索时模型不在 provider.models 里）
      if (ctx._globalSearchModels) {
        const found = matchInList(ctx._globalSearchModels);
        if (found) return found;
      }

      // 3) 主模型库缓存（若用户已在模型库页加载过）
      for (const team of this._libraryData?.teams || []) {
        for (const provider of team.providers || []) {
          const found = matchInList(provider.models);
          if (found) return found;
        }
      }

      return null;
    },

    async showKeyFusionConfig(keyId) {
      const container = document.getElementById('keyModelsContent');
      this._configureKeyModelsModal({
        title: t('Fusion 配置'),
        picker: false,
        saveVisible: true,
        saveText: t('保存'),
        cancelText: t('取消')
      });
      this._keyModelPicker = null;
      setHTML(container, pageLoadingHtml(t('加载中...'), { compact: true }));
      this.showModal('keyModelsModal');

      try {
        // 并行加载当前配置和所有模型
        const [configRes, modelsRes] = await Promise.all([
          fetch(`/api/user/api-keys/${keyId}/fusion-config`),
          fetch('/api/user/api-keys/' + keyId + '/models')
        ]);
        if (!configRes.ok) { setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:20px;">' + t('加载失败') + '</p>'); return; }
        const config = await configRes.json();
        const modelsPayload = modelsRes.ok ? await modelsRes.json() : [];
        const models = this._normalizeKeyModelsPayload(modelsPayload);

        const selectedPanels = new Set(config.panel_models || []);
        const currentJudge = config.judge_model_id || '';
        const currentOuter = config.outer_model_id || '';
        const fusionEnabled = config.fusion_enabled !== false;
        const synthesisPromptEnabled = config.fusion_synthesis_prompt_enabled !== false;

        // 按供应商分组
        const byProvider = {};
        models.forEach(m => {
          const p = m.provider || t('其他');
          if (!byProvider[p]) byProvider[p] = [];
          byProvider[p].push(m);
        });
        const providerEntries = Object.entries(byProvider);

        setHTML(container, `
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;padding:10px 12px;background:var(--secondary);border-radius:8px;">
            <div>
              <div style="font-size:14px;font-weight:500;">${t('启用 Fusion')}</div>
              <div style="font-size:12px;color:var(--muted-foreground);">${t('禁用后，请求 fusion 模型将回退到当前绑定模型')}</div>
            </div>
            <blora-switch id="fusionEnabledToggle" ${fusionEnabled ? 'checked' : ''} aria-label="启用 Fusion"></blora-switch>
          </div>

          <div id="fusionConfigBody" style="${fusionEnabled ? '' : 'opacity:0.4;pointer-events:none;'}">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;padding:10px 12px;border:1px solid var(--border);border-radius:8px;">
            <div style="padding-right:16px;">
              <div style="font-size:14px;font-weight:500;">${t('启用 Fusion 综合提示')}</div>
              <div id="fusionSynthesisPromptRisk" style="font-size:12px;color:${synthesisPromptEnabled ? 'var(--muted-foreground)' : 'var(--destructive)'};">${synthesisPromptEnabled ? t('开启时，Panel 输出仅作参考，不进入系统指令。') : t('关闭后会保留原始 Panel 内容，但内容未经净化，存在提示注入风险。')}</div>
            </div>
            <blora-switch id="fusionSynthesisPromptToggle" ${synthesisPromptEnabled ? 'checked' : ''} aria-label="${escapeHtml(t('启用 Fusion 综合提示'))}"></blora-switch>
          </div>
          <div style="margin-bottom:16px;">
            <div style="font-size:13px;color:var(--muted-foreground);margin-bottom:8px;">${t('Panel 模型（多选，并行调用）')}</div>
            <div style="display:flex;gap:8px;margin-bottom:8px;">
              <input type="text" id="fusionPanelSearch" class="blora-input input" placeholder="${escapeHtml(t('搜索模型...'))}" style="flex:1;font-size:13px;" oninput="app._filterFusionPanelModels()">
              <button type="button" class="blora-button" onclick="app._toggleAllFusionPanels()" data-variant="secondary" data-size="sm">${t('全选/取消')}</button>
            </div>
            <div id="fusionPanelList" class="kp-fusion-list" style="border:1px solid var(--border);border-radius:8px;padding:8px;">
              ${providerEntries.map(([provider, pModels]) => `
                <div class="fusion-provider-group" style="margin-bottom:8px;">
                  <div style="font-size:11px;font-weight:600;color:var(--muted-foreground);text-transform:uppercase;margin-bottom:4px;">${escapeHtml(provider)}</div>
                  ${pModels.map(m => {
                    const label = m.name || m.upstream_model_id || m.id;
                    const checked = selectedPanels.has(m.id) ? 'checked' : '';
                    const icon = window.ModelIcon?.modelIconHtml(m, {
                      className: 'kp-fusion-model-icon',
                      escape: escapeHtml
                    }) || '';
                    return `
                      <label class="blora-card fusion-panel-item" data-search="${escapeHtml((label + ' ' + m.id).toLowerCase())}" style="display:flex;align-items:center;gap:6px;padding:4px 6px;cursor:pointer;border-radius:4px;font-size:13px;">
                        <input type="checkbox" class="blora-input fusion-panel-cb" value="${escapeHtml(String(m.id))}" ${checked}>
                        ${icon}<span>${escapeHtml(label)}</span>
                      </label>
                    `;
                  }).join('')}
                </div>
              `).join('')}
            </div>
            <div id="fusionPanelCount" style="font-size:12px;color:var(--muted-foreground);margin-top:4px;">${selectedPanels.size} ${t('个模型已选')}</div>
          </div>

          <div style="display:flex;gap:12px;margin-bottom:16px;">
            <div style="flex:1;">
              <div style="font-size:13px;color:var(--muted-foreground);margin-bottom:6px;">${t('Judge 模型')}</div>
              <blora-select id="fusionJudgeSelect" name="judge_model_id" class="blora-select select" style="font-size:13px;">
                ${models.map(m => {
                  const icon = window.ModelIcon?.modelIconOptionAttr(m, escapeHtml) || '';
                  return `<blora-option value="${escapeHtml(String(m.id))}"${icon}>${escapeHtml(m.name || m.id)}</blora-option>`;
                }).join('')}
              </blora-select>
            </div>
            <div style="flex:1;">
              <div style="font-size:13px;color:var(--muted-foreground);margin-bottom:6px;">${t('合成模型')}</div>
              <blora-select id="fusionOuterSelect" name="outer_model_id" class="blora-select select" style="font-size:13px;">
                ${models.map(m => {
                  const icon = window.ModelIcon?.modelIconOptionAttr(m, escapeHtml) || '';
                  return `<blora-option value="${escapeHtml(String(m.id))}"${icon}>${escapeHtml(m.name || m.id)}</blora-option>`;
                }).join('')}
              </blora-select>
            </div>
          </div>

          <div style="font-size:12px;color:var(--muted-foreground);background:var(--secondary);padding:10px;border-radius:8px;">
            💡 <strong>Fusion</strong> ${t('会将请求同时发送给多个 Panel 模型，由 Judge 模型分析差异后，由合成模型生成最终回答。留空则使用系统默认配置。')}
          </div>
          </div>
        `);
        const judgeSelect = document.getElementById('fusionJudgeSelect');
        const outerSelect = document.getElementById('fusionOuterSelect');
        if (judgeSelect) judgeSelect.value = String(currentJudge || models[0]?.id || '');
        if (outerSelect) outerSelect.value = String(currentOuter || models[0]?.id || '');

        // 绑定 Fusion 启用开关
        const toggleEl = document.getElementById('fusionEnabledToggle');
        if (toggleEl) {
          toggleEl.addEventListener('change', () => {
            const on = toggleEl.checked;
            const body = document.getElementById('fusionConfigBody');
            if (body) { body.style.opacity = on ? '' : '0.4'; body.style.pointerEvents = on ? '' : 'none'; }
          });
        }

        const synthesisToggleEl = document.getElementById('fusionSynthesisPromptToggle');
        if (synthesisToggleEl) {
          synthesisToggleEl.addEventListener('change', () => {
            const on = synthesisToggleEl.checked;
            const risk = document.getElementById('fusionSynthesisPromptRisk');
            if (risk) {
              risk.textContent = on
                ? t('开启时，Panel 输出仅作参考，不进入系统指令。')
                : t('关闭后会保留原始 Panel 内容，但内容未经净化，存在提示注入风险。');
              risk.style.color = on ? 'var(--muted-foreground)' : 'var(--destructive)';
            }
          });
        }

        // 绑定 panel checkbox 变化事件
        container.querySelectorAll('.fusion-panel-cb').forEach(cb => {
          cb.addEventListener('change', () => {
            const count = container.querySelectorAll('.fusion-panel-cb:checked').length;
            document.getElementById('fusionPanelCount').textContent = `${count}${t('个模型已选')}`;
          });
        });

        // 存储 keyId 并重写保存逻辑
        this._editingKeyModelsId = keyId;
        this._saveKeyModelsOverride = async () => {
          const panelModels = Array.from(container.querySelectorAll('.fusion-panel-cb:checked')).map(cb => cb.value);
          const judgeModelId = document.getElementById('fusionJudgeSelect').value;
          const outerModelId = document.getElementById('fusionOuterSelect').value;

          try {
            const saveRes = await fetch(`/api/user/api-keys/${keyId}/fusion-config`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                panel_models: panelModels,
                judge_model_id: judgeModelId,
                outer_model_id: outerModelId,
                fusion_enabled: document.getElementById('fusionEnabledToggle')?.checked ?? true,
                fusion_synthesis_prompt_enabled: document.getElementById('fusionSynthesisPromptToggle')?.checked ?? true
              })
            });
            if (saveRes.ok) {
              this.closeModals();
              this._saveKeyModelsOverride = null;
              this.loadApiKeys();
            } else {
              alert(t('保存失败'));
            }
          } catch (e) {
            console.error(t('保存 Fusion 配置失败:'), e);
            alert(t('保存失败'));
          }
        };
      } catch (error) {
        console.error(t('加载 Fusion 配置失败:'), error);
        setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:20px;">' + t('加载失败') + '</p>');
      }
    },

    _filterFusionPanelModels() {
      const keyword = (document.getElementById('fusionPanelSearch')?.value || '').toLowerCase();
      document.querySelectorAll('#fusionPanelList .fusion-panel-item').forEach(item => {
        item.style.display = item.dataset.search.includes(keyword) ? '' : 'none';
      });
    },

    _toggleAllFusionPanels() {
      const visible = document.querySelectorAll('#fusionPanelList .fusion-panel-item:not([style*="display: none"]) .fusion-panel-cb');
      const allChecked = Array.from(visible).every(cb => cb.checked);
      visible.forEach(cb => cb.checked = !allChecked);
      const count = document.querySelectorAll('#fusionPanelList .fusion-panel-cb:checked').length;
      document.getElementById('fusionPanelCount').textContent = `${count}${t('个模型已选')}`;
    },

    async showKeySignature(keyId) {
      const request = this._keySignatureRequest = (this._keySignatureRequest || 0) + 1;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/signature`);
        const data = await res.json();
        if (!res.ok || data.error || !data.inherited || !data.effective) {
          throw new Error(data.error || t('加载签名配置失败'));
        }
        if (request !== this._keySignatureRequest) return;
        this._currentSignatureKeyId = keyId;
        const mode = document.getElementById('keySignatureMode');
        const template = document.getElementById('keySignatureTemplate');
        mode.value = data.enabled == null ? 'inherit' : data.enabled === true ? 'enable' : 'disable';
        template.value = data.template || '';
        this._keySignatureInherited = data.inherited;
        this._keySignatureEffective = data.effective;
        this._keySignatureUserEnabled = data.user_signature_enabled === true;
        const note = document.getElementById('keySignaturePolicyNote');
        if (note) note.textContent = this._keySignatureUserEnabled
          ? t('用户默认签名已开启；此 Key 可继承或单独关闭。')
          : t('用户默认签名已关闭；此 Key 单独开启后生效。');
        document.getElementById('keySignatureSaveStatus').textContent = '';
        this._renderSignatureVariables();
        this.toggleKeySignatureMode();
        template.oninput = () => this._updateKeySignaturePreview();
        this.showModal('keySignatureModal');
      } catch (error) {
        if (request === this._keySignatureRequest) this.showToast(error.message || t('加载签名配置失败'), 'error');
      }
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
