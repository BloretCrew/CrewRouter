// extracted model-library methods
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
        <span class="ml-sticky-key-chevron" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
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
        const allHarnessValue = '__all__';
        const nameSuggestions = [...new Set(models.flatMap(item => [item.id, item.name, item.alias, item.upstream_model_id]).filter(Boolean))];
        const harnessOptions = harnesses.map(item => `<blora-option value="${escapeHtml(item.id)}">${escapeHtml(item.label)}</blora-option>`).join('');
        const modelOptions = models.map(item => {
          const display = item.name && item.name !== item.id ? `${item.name} · ${item.id}` : item.id;
          return `<blora-option value="${escapeHtml(item.id)}">${escapeHtml(display)}</blora-option>`;
        }).join('');

        const dialog = Dialog.showModal({
          title: t('请求模型名映射'),
          width: 'min(620px, 96vw)',
          content: `<div class="ml-request-bindings lg-scope">
            <p class="ml-request-bindings-hint">${escapeHtml(t('客户端请求的 model 名称命中规则时改走指定模型；Harness 专属规则优先于「所有 Harness」规则。'))}</p>
            <div class="ml-request-bindings-list" id="mlRequestBindingRows" role="list"></div>
            <div class="ml-request-binding-form" id="mlRequestBindingForm">
              <div class="ml-request-binding-form-heading" id="mlRequestBindingFormHeading">${escapeHtml(t('新增规则'))}</div>
              <label>${escapeHtml(t('作用范围'))}<blora-select id="mlRequestBindingHarness" aria-label="${escapeHtml(t('作用范围'))}" placeholder="${escapeHtml(t('所有 Harness'))}" value="${allHarnessValue}"><blora-option value="${allHarnessValue}">${escapeHtml(t('所有 Harness'))}</blora-option>${harnessOptions}</blora-select></label>
              <label>${escapeHtml(t('请求 model 名称'))}<input class="blora-input" type="text" id="mlRequestBindingName" list="mlRequestBindingNames" maxlength="255" placeholder="${t('例如 fast-chat')}" autocomplete="off"><datalist id="mlRequestBindingNames">${nameSuggestions.map(value => `<option value="${escapeHtml(value)}"></option>`).join('')}</datalist></label>
              <label>${escapeHtml(t('映射目标模型'))}<blora-select id="mlRequestBindingTarget" aria-label="${escapeHtml(t('映射目标模型'))}" placeholder="${escapeHtml(t('选择目标模型'))}"><blora-option value="">${escapeHtml(t('选择目标模型'))}</blora-option>${modelOptions}</blora-select></label>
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
          harnessSelect.value = binding?.harness || allHarnessValue;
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
          const harness = harnessSelect.value && harnessSelect.value !== allHarnessValue ? harnessSelect.value : null;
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
