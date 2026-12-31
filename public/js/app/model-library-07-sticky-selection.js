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

    _startLibraryRequestModelRefresh() {
      if (this._libraryRequestModelRefreshTimer) return;
      this._libraryRequestModelRefreshGeneration = (this._libraryRequestModelRefreshGeneration || 0) + 1;
      this._libraryRequestModelRefreshTimer = setInterval(() => {
        if (document.hidden || this.currentPage !== 'modelLibrary') return;
        this.refreshLibraryRequestModelState().catch(() => {});
      }, 15000);
      if (!this._libraryRequestModelVisibilityBound) {
        this._libraryRequestModelVisibilityBound = true;
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden && this.currentPage === 'modelLibrary') {
            this.refreshLibraryRequestModelState().catch(() => {});
          }
        });
      }
    },

    _stopLibraryRequestModelRefresh() {
      clearInterval(this._libraryRequestModelRefreshTimer);
      this._libraryRequestModelRefreshTimer = null;
      this._libraryRequestModelRefreshGeneration = (this._libraryRequestModelRefreshGeneration || 0) + 1;
      if (this._libraryRequestModelRefreshPending) {
        clearTimeout(this._libraryRequestModelRefreshPending);
        this._libraryRequestModelRefreshPending = null;
      }
      const cancelPending = this._libraryRequestModelRefreshCancel;
      this._libraryRequestModelRefreshCancel = null;
      cancelPending?.();
      this._libraryRequestModelRefreshInFlight = false;
      this._libraryRequestModelRefreshInFlightGeneration = null;
      document.querySelector('.ml-request-model-summary.is-refreshing')?.classList.remove('is-refreshing');
    },

    _isCurrentLibraryRequestModelRefresh(generation) {
      return generation === this._libraryRequestModelRefreshGeneration
        && this.currentPage === 'modelLibrary'
        && !document.hidden;
    },

    _waitForLibraryRequestModelRefreshFade(delay = 160) {
      return new Promise(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (this._libraryRequestModelRefreshPending === timeoutId) {
            this._libraryRequestModelRefreshPending = null;
          }
          if (this._libraryRequestModelRefreshCancel === finish) {
            this._libraryRequestModelRefreshCancel = null;
          }
          resolve();
        };
        const timeoutId = setTimeout(finish, delay);
        this._libraryRequestModelRefreshPending = timeoutId;
        this._libraryRequestModelRefreshCancel = finish;
      });
    },

    _applyLibraryRequestModelRows(host, html) {
      if (!host || host._crLibraryRequestRowsHtml === html) return false;
      const keepToggleFocus = document.activeElement && host.contains(document.activeElement)
        && document.activeElement.hasAttribute('data-request-model-toggle');
      if (!html) {
        host.dataset.requestModelRowsHtml = '';
        setHTML(host, '');
        return true;
      }
      host._crLibraryRequestRowsHtml = html;
      host.dataset.requestModelRowsHtml = html;
      setHTML(host, html);
      window.FluentIcons?.mount?.(host);
      if (keepToggleFocus) host.querySelector('[data-request-model-toggle]')?.focus({ preventScroll: true });
      return true;
    },

    async refreshLibraryRequestModelState() {
      if (this._libraryRequestModelRefreshInFlight || document.hidden || this.currentPage !== 'modelLibrary') return false;
      const generation = this._libraryRequestModelRefreshGeneration || 0;
      this._libraryRequestModelRefreshInFlight = true;
      this._libraryRequestModelRefreshInFlightGeneration = generation;
      try {
        const res = await fetch('/api/user/api-keys', { credentials: 'same-origin' });
        if (!this._isCurrentLibraryRequestModelRefresh(generation) || !res.ok) return false;
        const allKeys = await res.json();
        if (!this._isCurrentLibraryRequestModelRefresh(generation) || !Array.isArray(allKeys)) return false;
        const aiKeys = allKeys.filter(key => this._isLibraryAiKey(key));
        const keys = aiKeys.filter(key => key.enabled !== false);
        for (const liveKey of keys) {
          const current = (this._libraryKeys || []).find(key => String(key.id) === String(liveKey.id));
          if (!current) continue;
          if (!Object.prototype.hasOwnProperty.call(liveKey, 'request_model_bindings')) continue;
          const before = JSON.stringify(Array.isArray(current.request_model_bindings) ? current.request_model_bindings : []);
          const after = JSON.stringify(Array.isArray(liveKey.request_model_bindings) ? liveKey.request_model_bindings : []);
          if (before !== after) {
            current.request_model_bindings = liveKey.request_model_bindings || [];
          }
        }
        if (!this._isCurrentLibraryRequestModelRefresh(generation)) return false;
        const selectedKey = this._getSelectedLibraryKey();
        if (!selectedKey) return false;
        const summary = document.getElementById('modelLibraryBindingSummary');
        const host = summary?.querySelector('[data-request-model-summary]');
        const bindings = Array.isArray(selectedKey.request_model_bindings) ? selectedKey.request_model_bindings : [];
        if (!bindings.length) {
          const slot = host?.parentElement?.matches?.('.ml-request-model-summary-slot') ? host.parentElement : null;
          if (host) host.remove();
          if (slot) slot.hidden = true;
          return true;
        }
        const html = this._renderLibraryRequestModelRows(selectedKey, bindings);
        if (host) {
          if (String(host.dataset.requestModelScope || '') !== String(selectedKey.id)) {
            this._updateLibraryBindingBar();
            return true;
          }
          const previousHtml = host._crLibraryRequestRowsHtml ?? host.dataset.requestModelRowsHtml;
          if (html === previousHtml) return true;
          host.dataset.focusPreserved = document.activeElement && host.contains(document.activeElement) ? '1' : '';
          host.classList.add('is-refreshing');
          try {
            await this._waitForLibraryRequestModelRefreshFade();
          } finally {
            host.classList.remove('is-refreshing');
          }
          if (!this._isCurrentLibraryRequestModelRefresh(generation) || !host.isConnected) return false;
          const currentKey = this._getSelectedLibraryKey();
          if (String(currentKey?.id || '') !== String(host.dataset.requestModelScope || '')) return false;
          const currentBindings = Array.isArray(currentKey.request_model_bindings) ? currentKey.request_model_bindings : [];
          const currentHtml = this._renderLibraryRequestModelRows(currentKey, currentBindings);
          this._applyLibraryRequestModelRows(host, currentHtml);
        } else if (summary?.querySelector('.ml-binding-model-line')) {
          const wrapper = document.createElement('div');
          wrapper.className = 'ml-request-model-summary';
          wrapper.dataset.requestModelSummary = '';
          wrapper.dataset.requestModelScope = String(selectedKey.id);
          wrapper._crLibraryRequestRowsHtml = html;
          wrapper.dataset.requestModelRowsHtml = html;
          setHTML(wrapper, html);
          const stableSlot = summary.querySelector('.ml-request-model-summary-slot');
          if (stableSlot) {
            if (typeof stableSlot.replaceChildren === 'function') stableSlot.replaceChildren();
            else setHTML(stableSlot, '');
            stableSlot.appendChild(wrapper);
            stableSlot.hidden = false;
          } else {
            summary.querySelector('.binding-key-row')?.after(wrapper);
          }
          window.FluentIcons?.mount?.(wrapper);
        } else {
          this._updateLibraryBindingBar();
        }
        return true;
      } catch (_) {
        // 保留上一次成功展示的数据，下一周期继续尝试。
        return false;
      } finally {
        if (this._libraryRequestModelRefreshInFlightGeneration === generation) {
          this._libraryRequestModelRefreshInFlight = false;
          this._libraryRequestModelRefreshInFlightGeneration = null;
        }
      }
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

    // ===== 模型库悬浮顶栏（由 ModelLibraryFilterBar 单实例托管） =====

    _initLibraryStickyBar() {
      this._ensureLibraryFilterBar?.();
      if (!this._libraryStickyEscBound) {
        this._libraryStickyEscBound = true;
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            this.closeLibraryStickyKeyMenu();
            this.closeLibraryKeyBubble();
          }
        });
      }
      this._renderLibraryStickyKeyBtn();
      this._startLibraryRequestModelRefresh();
    },

    _syncLibraryStickyVisibility(visible) {
      if (!visible) {
        this._libraryFilterBar?._setSticky?.(false);
        this.closeLibraryStickyKeyMenu();
      }
    },

    _syncLibraryStickyControlsFromState() {
      this._libraryFilterBar?.syncControls?.();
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
      const currentModel = this._libraryCurrentModel && String(this._libraryCurrentModel.id) === String(key.current_model_id)
        ? this._libraryCurrentModel
        : null;
      const modelName = bindTarget !== 'default'
        ? (harnessBinding?.name || t('跟随默认'))
        : (key.current_model_name
          || (currentModel ? currentModel.name : '')
          || '');
      const stickyModel = bindTarget !== 'default' && harnessBinding
        ? harnessBinding
        : this._getLibraryModelIconModel(key, key.current_model_id);
      const modelIconHtml = stickyModel
        ? (window.ModelIcon?.modelIconHtml(stickyModel, {
            className: 'ml-binding-inline-icon',
            escape: escapeHtml
          }) || '')
        : '';
      // 始终可点：打开 Key 工具气泡（含切换/定位/harness）
      const tip = bindTarget !== 'default'
        ? `${key.name || 'API Key'} · ${this._harnessLabel(bindTarget)}${modelName ? ' → ' + modelName : ''}${t('（点击打开菜单）')}`
        : `${key.name || 'API Key'}${modelName ? ' → ' + modelName : ''}${t('（点击打开菜单）')}`;

      const html = `
        <span class="ml-sticky-key-name">${keyName}</span>
        ${bindTarget !== 'default'
          ? `<span class="blora-tag" data-variant="info">${this._harnessIconHtml(bindTarget, 12)} ${escapeHtml(this._harnessLabel(bindTarget))}</span>`
          : ''}
        ${modelName
          ? `<span class="blora-tag ml-sticky-model-tag" data-variant="neutral">${modelIconHtml}${escapeHtml(modelName)}</span>`
          : `<span class="blora-tag" data-variant="danger">${t('未绑定')}</span>`}
        <span class="ml-sticky-key-chevron" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
      `;
      if (btn._crLibraryStickyKeyHtml === html && btn.title === tip) return;

      btn.disabled = false;
      btn.setAttribute('aria-haspopup', 'menu');
      btn.title = tip;
      btn.onclick = (e) => this.toggleLibraryStickyKeyOrBubble(e);
      setHTML(btn, html);
      btn._crLibraryStickyKeyHtml = html;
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
      if (teamEl) this._expandLibrarySection(teamEl, 'team');

      this._expandLibrarySection(providerEl, 'provider');

      // 按需加载该供应商（仅此一个）
      if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
        await this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        providerEl = document.querySelector(selector) || providerEl;
        this._expandLibrarySection(providerEl, 'provider');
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
              this._invalidateLibraryModelInfoLookup?.();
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

      const requestToken = (this._libraryModelSelectionToken || 0) + 1;
      this._libraryModelSelectionToken = requestToken;
      const previousModelId = this._libraryCurrentModel?.id ?? null;
      const previousKeyId = this._librarySelectedKeyId;
      const keyObj = this._libraryKeys.find(k => k.id === keyId);
      const previousKeyState = keyObj ? { ...keyObj } : null;
      const changed = String(previousModelId ?? '') !== String(modelId ?? '');
      let resolvedInfo = null;
      let optimisticApplied = false;
      try {
        if (changed) {
          resolvedInfo = await this._resolveLibraryModelInfo(modelId);
          if (this._libraryModelSelectionToken !== requestToken) return;
          this._libraryCurrentModel = resolvedInfo;
          this._librarySelectedKeyId = keyId;
          if (keyObj) {
            this._copyLibraryKeyModelFields(keyObj, resolvedInfo);
          }
          optimisticApplied = true;
          this._refreshExpandedProviderLists('selection');
          this._librarySkipKeySelectorStickyRender = true;
          try {
            this._updateLibraryBindingBar();
          } finally {
            this._librarySkipKeySelectorStickyRender = false;
          }
          window.CrewRouterStatsBento?.renderUserModelLibraryPills(this);
        }

      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId })
        });
        if (this._libraryModelSelectionToken !== requestToken) return;
        if (res.ok) {
          const info = resolvedInfo || await this._resolveLibraryModelInfo(modelId);
          if (this._libraryModelSelectionToken !== requestToken) return;
          this._libraryCurrentModel = info;

          // 更新本地 Key 数据的当前模型/供应商，让顶部信息卡片与芯片同步更新
          const modelName = info.name || '';
          const savedKey = this._libraryKeys.find(k => k.id === keyId);
          if (savedKey) this._copyLibraryKeyModelFields(savedKey, info);
          // 绑定后保持该 Key 为当前选中
          this._librarySelectedKeyId = keyId;
          const resolvedModelId = info.id || modelId;
          const modelChanged = String(previousModelId ?? '') !== String(resolvedModelId ?? '');
          if (modelChanged && !optimisticApplied) {
            this._refreshExpandedProviderLists('selection');
          }
          if (!optimisticApplied) {
            this._librarySkipKeySelectorStickyRender = true;
            try {
              this._updateLibraryBindingBar();
            } finally {
              this._librarySkipKeySelectorStickyRender = false;
            }
            window.CrewRouterStatsBento?.renderUserModelLibraryPills(this);
          }
          this.showToast(`${t('已绑定：')}${modelName || modelId}`, 'success');
        } else {
          const err = await res.json().catch(() => ({}));
          if (this._libraryModelSelectionToken !== requestToken) return;
          this._rollbackLibraryModelSelection(keyId, modelId, previousKeyId, previousModelId, previousKeyState, optimisticApplied, requestToken);
          console.error(t('[模型库] 应用模型失败:'), err);
          this.showToast(err.error || t('设置失败'), 'error');
        }
      } catch (error) {
        if (this._libraryModelSelectionToken !== requestToken) return;
        this._rollbackLibraryModelSelection(keyId, modelId, previousKeyId, previousModelId, previousKeyState, optimisticApplied, requestToken);
        console.error(t('[模型库] 设置模型异常:'), error);
        this.showToast(t('设置失败'), 'error');
      }
      }
      catch (error) {
        console.error(t('[模型库] 准备模型绑定异常:'), error);
        this.showToast(t('设置失败'), 'error');
      }
    },

    _rollbackLibraryModelSelection(keyId, modelId, previousKeyId, previousModelId, previousKeyState, optimisticApplied, requestToken) {
      if (!optimisticApplied) return;
      if (requestToken != null && this._libraryModelSelectionToken !== requestToken) return;
      const keyObj = this._libraryKeys.find(k => k.id === keyId);
      if (keyObj && previousKeyState) Object.assign(keyObj, previousKeyState);
      this._applyLibraryKeyCurrentModel(previousKeyState);
      this._librarySelectedKeyId = previousKeyId;
      this._refreshExpandedProviderLists('selection');
      this._librarySkipKeySelectorStickyRender = true;
      try {
        this._updateLibraryBindingBar();
      } finally {
        this._librarySkipKeySelectorStickyRender = false;
      }
      window.CrewRouterStatsBento?.renderUserModelLibraryPills(this);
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
        const findModel = id => models.find(item => String(item.id) === String(id));
        const modelLabel = id => findModel(id)?.name || String(id || '');
        const harnessLabel = id => harnesses.find(item => item.id === id)?.label || String(id || '');
        const findIndexedModel = id => this._getLibraryModelInfoLookup?.()?.get(String(id || ''))?.model || null;
        const draft = (Array.isArray(data.bindings) ? data.bindings : [])
          .map(item => {
            const modelId = String(item.model_id || '');
            const model = findModel(modelId);
            const indexedModel = findIndexedModel(modelId);
            return {
              ...(indexedModel || {}),
              ...(model || {}),
              ...item,
              request_model_name: String(item.request_model_name || ''),
              harness: item.harness || null,
              id: modelId,
              model_id: modelId,
              name: item.name || model?.name || indexedModel?.name || modelId,
              series: item.series || model?.series || indexedModel?.series || '',
              alias: item.alias || model?.alias || indexedModel?.alias || '',
              upstream_model_id: item.upstream_model_id || model?.upstream_model_id || indexedModel?.upstream_model_id || '',
              provider_name: item.provider_name || model?.provider_name || indexedModel?.provider_name || '',
              provider_base_url: item.provider_base_url || model?.provider_base_url || indexedModel?.provider_base_url || '',
              icon_url: item.icon_url || model?.icon_url || indexedModel?.icon_url || '',
              series_icon_url: item.series_icon_url || model?.series_icon_url || indexedModel?.series_icon_url || '',
              created_at: item.created_at || null,
              last_used_at: item.last_used_at || null,
            };
          });
        let editIndex = editRequestModelName
          ? draft.findIndex(item => item.request_model_name.toLowerCase() === editRequestModelName.toLowerCase() && (item.harness || '') === (editHarness || ''))
          : -1;
        const allHarnessValue = '__all__';
        const nameSuggestions = [...new Set(models.flatMap(item => [item.id, item.name, item.alias, item.upstream_model_id]).filter(Boolean))];
        const harnessOptions = harnesses.map(item => `<blora-option value="${escapeHtml(item.id)}">${escapeHtml(item.label)}</blora-option>`).join('');
        const modelOptions = models.map(item => {
          const display = (item.is_virtual_model || item.is_routing_group)
            ? `${t('虚拟模型')} · ${item.name || item.id} · ${item.id}`
            : (item.name && item.name !== item.id ? `${item.name} · ${item.id}` : item.id);
          const iconAttr = window.ModelIcon?.modelIconOptionAttr(item, escapeHtml) || '';
          return `<blora-option value="${escapeHtml(item.id)}"${iconAttr}>${escapeHtml(display)}</blora-option>`;
        }).join('');

        const dialog = Dialog.showModal({
          title: `<span data-fluent-icon="branch-16-regular" data-fluent-size="20" aria-hidden="true"></span><span>${escapeHtml(t('请求模型名映射'))}</span>`,
          width: 'min(620px, 96vw)',
          content: `<div class="ml-request-bindings lg-scope">
            <p class="ml-request-bindings-hint"><span data-fluent-icon="info-20-regular" data-fluent-size="16" aria-hidden="true"></span>${escapeHtml(t('客户端请求的 model 名称命中规则时改走指定模型；Harness 专属规则优先于「所有 Harness」规则。'))}</p>
            <div class="ml-request-bindings-list" id="mlRequestBindingRows" role="list"></div>
            <div class="ml-request-binding-form" id="mlRequestBindingForm">
              <div class="ml-request-binding-form-heading" id="mlRequestBindingFormHeading"><span data-fluent-icon="add-20-regular" data-fluent-size="16" aria-hidden="true"></span><span class="ml-request-form-heading-label">${escapeHtml(t('新增规则'))}</span></div>
              <label><span class="ml-request-form-label"><span data-fluent-icon="branch-16-regular" data-fluent-size="16" aria-hidden="true"></span>${escapeHtml(t('作用范围'))}</span><blora-select id="mlRequestBindingHarness" aria-label="${escapeHtml(t('作用范围'))}" placeholder="${escapeHtml(t('所有 Harness'))}" value="${allHarnessValue}"><blora-option value="${allHarnessValue}">${escapeHtml(t('所有 Harness'))}</blora-option>${harnessOptions}</blora-select></label>
              <label><span class="ml-request-form-label"><span data-fluent-icon="code-20-regular" data-fluent-size="16" aria-hidden="true"></span>${escapeHtml(t('请求 model 名称'))}</span><input class="blora-input" type="text" id="mlRequestBindingName" list="mlRequestBindingNames" maxlength="255" placeholder="${t('例如 fast-chat')}" autocomplete="off"><datalist id="mlRequestBindingNames">${nameSuggestions.map(value => `<option value="${escapeHtml(value)}"></option>`).join('')}</datalist></label>
              <label><span class="ml-request-form-label"><span data-fluent-icon="box-20-regular" data-fluent-size="16" aria-hidden="true"></span>${escapeHtml(t('映射目标模型'))}</span><blora-select id="mlRequestBindingTarget" aria-label="${escapeHtml(t('映射目标模型'))}" placeholder="${escapeHtml(t('选择目标模型'))}"><blora-option value="">${escapeHtml(t('选择目标模型'))}</blora-option>${modelOptions}</blora-select></label>
              <p class="ml-request-binding-error" id="mlRequestBindingError" role="alert" hidden></p>
              <div class="ml-request-binding-form-actions">
                <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="mlRequestBindingApply"><span data-fluent-icon="add-20-regular" data-fluent-size="16" aria-hidden="true"></span><span class="ml-request-form-apply-label">${escapeHtml(t('添加到列表'))}</span></button>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" id="mlRequestBindingReset" hidden><span data-fluent-icon="dismiss-20-regular" data-fluent-size="16" aria-hidden="true"></span><span>${escapeHtml(t('取消编辑'))}</span></button>
              </div>
            </div>
          </div>`,
          footer: `
            <button type="button" class="blora-button" data-variant="outline" id="mlRequestBindingCancel"><span data-fluent-icon="dismiss-20-regular" data-fluent-size="16" aria-hidden="true"></span><span>${escapeHtml(t('取消'))}</span></button>
            <button type="button" class="blora-button" data-variant="primary" id="mlRequestBindingSave"><span data-fluent-icon="checkmark-20-regular" data-fluent-size="16" aria-hidden="true"></span><span>${escapeHtml(t('保存映射'))}</span></button>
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
          formHeading.querySelector('.ml-request-form-heading-label').textContent = binding ? t('编辑规则') : t('新增规则');
          const headingIcon = document.createElement('span');
          headingIcon.dataset.fluentIcon = binding ? 'edit-20-regular' : 'add-20-regular';
          headingIcon.dataset.fluentSize = '16';
          headingIcon.setAttribute('aria-hidden', 'true');
          formHeading.replaceChildren(headingIcon, formHeading.querySelector('.ml-request-form-heading-label'));
          formHeading.classList.toggle('is-editing', !!binding);
          applyBtn.querySelector('.ml-request-form-apply-label').textContent = binding ? t('更新到列表') : t('添加到列表');
          resetBtn.hidden = !binding;
          showError('');
        };
        const renderRows = () => {
          if (!draft.length) {
            rowsEl.innerHTML = `<div class="ml-request-bindings-empty">${escapeHtml(t('还没有规则。新增后，客户端请求对应 model 名称时会改走映射模型。'))}</div>`;
            return;
          }
          const sortedDraft = this._sortLibraryRequestModelBindings(draft);
          rowsEl.innerHTML = sortedDraft.map(item => {
            const index = draft.indexOf(item);
            const model = findModel(item.model_id);
            const targetModel = {
              ...(findIndexedModel(item.model_id) || {}),
              ...(model || {}),
              ...item,
              id: item.model_id,
              model_id: item.model_id,
              name: item.name || model?.name || item.model_id,
              series: item.series || model?.series || '',
              alias: item.alias || model?.alias || '',
              upstream_model_id: item.upstream_model_id || model?.upstream_model_id || '',
              provider_name: item.provider_name || model?.provider_name || '',
              provider_base_url: item.provider_base_url || model?.provider_base_url || '',
              series_icon_url: item.series_icon_url || model?.series_icon_url || '',
              icon_url: item.icon_url || model?.icon_url || ''
            };
            const targetIcon = this._renderLibraryRequestModelIcon(targetModel);
            return `
            <div class="ml-request-binding-row${index === editIndex ? ' is-editing' : ''}" role="listitem" data-request-binding-key="${escapeHtml(this._libraryRequestBindingKey(item))}" data-draft-index="${index}">
              <div class="ml-request-binding-main">
                <span class="ml-request-binding-scope"><span data-fluent-icon="branch-16-regular" data-fluent-size="14" aria-hidden="true"></span>${escapeHtml(item.harness ? harnessLabel(item.harness) : t('所有 Harness'))}</span>
                <span class="ml-request-binding-flow"><span class="ml-request-binding-name-cell"><span data-fluent-icon="code-20-regular" data-fluent-size="14" aria-hidden="true"></span><span class="ml-request-binding-name">${escapeHtml(item.request_model_name)}</span></span><span data-fluent-icon="arrow-right-16-regular" data-fluent-size="14" aria-hidden="true"></span><span class="ml-request-binding-target-cell">${targetIcon}<span class="ml-request-binding-target" title="${escapeHtml(modelLabel(item.model_id))}">${escapeHtml(modelLabel(item.model_id))}</span></span></span>
              </div>
              <div class="ml-request-binding-actions">
                ${this._renderLibraryRequestBindingStatus(item)}
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-binding-action="edit" data-index="${index}"><span data-fluent-icon="edit-20-regular" data-fluent-size="14" aria-hidden="true"></span>${escapeHtml(t('编辑'))}</button>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-binding-action="remove" data-index="${index}"><span data-fluent-icon="delete-20-regular" data-fluent-size="14" aria-hidden="true"></span>${escapeHtml(t('移除'))}</button>
              </div>
            </div>`;
          }).join('');
        };
        const render = () => {
          renderRows();
          fillForm();
          window.FluentIcons?.mount?.(root);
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
          if (/^(?:virtual|group)\//i.test(name)) return showError(t('请求名不能以 virtual/ 或 group/ 开头，这是虚拟模型保留前缀'));
          const duplicate = draft.findIndex((item, index) => index !== editIndex
            && item.request_model_name.toLowerCase() === name.toLowerCase()
            && (item.harness || null) === harness);
          if (duplicate !== -1) return showError(t('该作用范围下已存在同名规则，请直接编辑那一条'));
          const previous = editIndex >= 0 ? draft[editIndex] : null;
          const selectedModel = findModel(modelId);
          const selectedIndexedModel = this._getLibraryModelInfoLookup?.()?.get(String(modelId || ''))?.model;
          const iconModel = selectedModel || selectedIndexedModel;
          const modelMeta = {
            ...(selectedIndexedModel || {}),
            ...(selectedModel || {}),
            ...(iconModel || {}),
            id: modelId,
            model_id: modelId,
            name: selectedModel?.name || iconModel?.name || modelId,
            series: selectedModel?.series || iconModel?.series || '',
            alias: selectedModel?.alias || iconModel?.alias || '',
            upstream_model_id: selectedModel?.upstream_model_id || iconModel?.upstream_model_id || '',
            provider_name: selectedModel?.provider_name || iconModel?.provider_name || '',
            provider_base_url: selectedModel?.provider_base_url || iconModel?.provider_base_url || '',
            icon_url: selectedModel?.icon_url || iconModel?.icon_url || '',
            series_icon_url: selectedModel?.series_icon_url || iconModel?.series_icon_url || '',
          };
          const next = previous
            ? { ...previous, request_model_name: name, harness, model_id: modelId, ...modelMeta }
            : { request_model_name: name, harness, model_id: modelId, ...modelMeta, created_at: new Date().toISOString(), last_used_at: null };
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
              key.request_model_bindings = saved.map(item => {
                const modelId = item.modelId;
                const model = findModel(modelId);
                const indexedModel = findIndexedModel(modelId);
                return {
                  ...(indexedModel || {}),
                  ...(model || {}),
                  ...item,
                  request_model_name: item.requestModelName,
                  harness: item.harness || null,
                  id: modelId,
                  model_id: modelId,
                  name: item.name || model?.name || modelLabel(modelId),
                  series: item.series || model?.series || indexedModel?.series || '',
                  alias: item.alias || model?.alias || indexedModel?.alias || '',
                  upstream_model_id: item.upstream_model_id || model?.upstream_model_id || indexedModel?.upstream_model_id || '',
                  provider_name: item.provider_name || item.providerName || model?.provider_name || indexedModel?.provider_name || '',
                  provider_base_url: item.provider_base_url || model?.provider_base_url || indexedModel?.provider_base_url || '',
                  icon_url: item.icon_url || model?.icon_url || indexedModel?.icon_url || '',
                  series_icon_url: item.series_icon_url || model?.series_icon_url || indexedModel?.series_icon_url || '',
                  created_at: item.createdAt || item.created_at || null,
                  last_used_at: item.lastUsedAt || item.last_used_at || null,
                };
              });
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
            ...(modelInfo || {}),
            ...data,
            harness: harnessId,
            id: modelId,
            model_id: modelId,
            name: data.name || modelInfo.name || modelId,
            series: data.series || modelInfo.series || '',
            alias: data.alias || modelInfo.alias || '',
            upstream_model_id: data.upstream_model_id || modelInfo.upstream_model_id || '',
            icon_url: data.icon_url || modelInfo.icon_url || '',
            series_icon_url: data.series_icon_url || modelInfo.series_icon_url || '',
            provider_name: data.provider_name || modelInfo.provider_name || '',
            provider_base_url: data.provider_base_url || modelInfo.provider_base_url || ''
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
      const normalizedModelId = String(modelId ?? '');
      let selectedModel = null;
      let providerName = '';
      const lookup = this._getLibraryModelInfoLookup();
      const indexed = lookup?.get(normalizedModelId);
      if (indexed) {
        selectedModel = indexed.model;
        providerName = selectedModel.provider_name || indexed.providerName || '';
      }
      if (!selectedModel) {
        try {
          const res = await fetch(`/api/user/models/${encodeURIComponent(normalizedModelId)}/info`);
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
            id: selectedModel.model_id || selectedModel.id || normalizedModelId,
            model_id: selectedModel.model_id || selectedModel.id || normalizedModelId,
            name: selectedModel.name || normalizedModelId,
            series: selectedModel.series || '',
            alias: selectedModel.alias || '',
            upstream_model_id: selectedModel.upstream_model_id || '',
            provider_name: providerName || selectedModel.provider_name || '',
            provider_base_url: selectedModel.provider_base_url || '',
            icon_url: selectedModel.icon_url || '',
            series_icon_url: selectedModel.series_icon_url || '',
            test_ok: selectedModel.test_ok ?? null,
            test_latency_ms: selectedModel.test_latency_ms ?? null,
            test_tokens_per_second: selectedModel.test_tokens_per_second ?? null,
            test_tested_at: selectedModel.test_tested_at ?? null
          }
        : { id: normalizedModelId, model_id: normalizedModelId, name: normalizedModelId, series: '', alias: '', upstream_model_id: '', provider_name: '', provider_base_url: '', icon_url: '', series_icon_url: '' };
    },

    _invalidateLibraryModelInfoLookup() {
      this._libraryModelInfoLookup = null;
    },

    _getLibraryModelInfoLookup() {
      const data = this._libraryData;
      const search = this._libraryGlobalSearchResults;
      const signature = [
        data?.teams?.length || 0,
        data?.starred_models?.length || 0,
        this._autoRouteProvider?.models?.length || 0,
        search?.models?.length || 0,
        this._libraryDataGeneration || 0,
        this._libraryProviderModelsGeneration || 0,
        this._libraryStarredGeneration || 0
      ].join(':');
      if (this._libraryModelInfoLookup?.signature === signature) return this._libraryModelInfoLookup.index;
      const index = new Map();
      const addModel = (model, providerName = '') => {
        const id = model?.model_id ?? model?.id;
        if (id == null) return;
        const key = String(id);
        if (index.has(key)) return;
        index.set(key, { model, providerName: model.provider_name || providerName || '' });
      };
      (search?.models || []).forEach(model => addModel(model, model.provider_name || ''));
      for (const team of data?.teams || []) {
        for (const provider of team.providers || []) {
          for (const model of provider.models || []) addModel(model, provider.provider_name || '');
        }
      }
      (this._autoRouteProvider?.models || []).forEach(model => addModel(model, model.provider_name || ''));
      (data?.starred_models || []).forEach(model => addModel(model, model.provider_name || ''));
      this._libraryModelInfoLookup = { signature, index };
      return index;
    },

    async _setCurrentModelLocally(modelId, options = {}) {
      const info = await this._resolveLibraryModelInfo(modelId);
      this._libraryCurrentModel = info;
      this._refreshExpandedProviderLists('selection');
      this._updateLibraryBindingBar();
      window.CrewRouterStatsBento?.renderUserModelLibraryPills(this);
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
