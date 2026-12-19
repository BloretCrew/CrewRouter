// public/js/app/model-library-08-batch-bind.js — 模型库顶部「批量设置」：多 Key 绑定同一模型。
(function (parts) {
  'use strict';
  Object.assign(parts, {
    openLibraryBatchBindDialog() {
      if (typeof Dialog === 'undefined') return;
      const keys = [...(this._libraryKeys || [])];
      if (!keys.length) {
        this.showToast(this._libraryNoAiKeys ? t('请先为 API Key 开放 AI 接口权限') : this._libraryAllKeysClosed ? t('API Key 已全部关闭，请先启用') : t('请先创建 API Key'), 'error');
        return;
      }

      const preselected = keys.find(key => String(key.id) === String(this._librarySelectedKeyId));
      const state = {
        selectedKeyIds: new Set(preselected ? [String(preselected.id)] : []),
        selectedModelId: '',
        keyQuery: '',
        modelQuery: '',
        ownerModels: new Map(),
        ownerPromises: new Map(),
        ownerErrors: new Map(),
        allModels: [],
        modelLoading: false,
        modelError: '',
        modelToken: 0,
        busy: false,
      };

      const ownerOf = key => String(key?.owner?.id ?? (key?.is_owner === false ? `key:${key?.id}` : (this.user?.id ?? 'self')));
      const keyName = key => key?.name || 'API Key';
      const keyGroup = key => key?.is_co_key ? t('Co-Key') : (String(key?.key_group || '').trim() || t('未分组'));
      const keyModelName = key => key?.current_model_name || key?.current_model_id || t('未绑定');
      const modelName = model => model?.name || model?.id || '';
      const providerName = model => model?.provider_name || model?.provider || '';

      const dialog = Dialog.showModal({
        title: t('批量设置'),
        width: 'min(920px, 96vw)',
        content: `<div class="ml-batch-bind">
          <p class="ml-batch-bind__intro">${escapeHtml(t('选择要批量绑定的 API Key，然后选择一个模型。'))}<br>${escapeHtml(t('批量绑定会将该模型设为这些 Key 的当前模型，并替换原有模型队列。'))}</p>
          <div class="ml-batch-bind__grid">
            <section class="ml-batch-bind__section">
              <div class="ml-batch-bind__head">
                <span class="ml-batch-bind__title">${escapeHtml(t('选择 API Key'))}</span>
                <span class="ml-batch-bind__count" data-batch-key-count></span>
              </div>
              <div class="ml-batch-bind__tools">
                <input type="search" class="blora-input" data-batch-key-search placeholder="${escapeHtml(t('搜索 API Key'))}" aria-label="${escapeHtml(t('搜索 API Key'))}" autocomplete="off">
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-batch-key-all>${escapeHtml(t('全选'))}</button>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-batch-key-clear>${escapeHtml(t('清空'))}</button>
              </div>
              <div class="ml-batch-bind__list" data-batch-key-list role="group" aria-label="${escapeHtml(t('选择 API Key'))}"></div>
            </section>
            <section class="ml-batch-bind__section">
              <div class="ml-batch-bind__head">
                <span class="ml-batch-bind__title">${escapeHtml(t('选择模型'))}</span>
                <span class="ml-batch-bind__count" data-batch-model-count></span>
              </div>
              <div class="ml-batch-bind__tools">
                <input type="search" class="blora-input" data-batch-model-search placeholder="${escapeHtml(t('搜索模型'))}" aria-label="${escapeHtml(t('搜索模型'))}" autocomplete="off">
              </div>
              <div class="ml-batch-bind__list" data-batch-model-list role="radiogroup" aria-label="${escapeHtml(t('选择模型'))}"></div>
            </section>
          </div>
          <p class="ml-batch-bind__error" data-batch-error role="alert" hidden></p>
        </div>`,
        footer: `<button type="button" class="blora-button" data-variant="outline" data-batch-cancel>${escapeHtml(t('取消'))}</button>
          <button type="button" class="blora-button" data-variant="primary" data-batch-save disabled>${escapeHtml(t('批量绑定'))}</button>`,
      });
      const root = dialog.element;
      root.classList.add('lg-scope');

      const keyListEl = root.querySelector('[data-batch-key-list]');
      const modelListEl = root.querySelector('[data-batch-model-list]');
      const keyCountEl = root.querySelector('[data-batch-key-count]');
      const modelCountEl = root.querySelector('[data-batch-model-count]');
      const keySearchEl = root.querySelector('[data-batch-key-search]');
      const modelSearchEl = root.querySelector('[data-batch-model-search]');
      const errorEl = root.querySelector('[data-batch-error]');
      const saveBtn = root.querySelector('[data-batch-save]');
      let refreshTimer = null;

      const selectedKeys = () => keys.filter(key => state.selectedKeyIds.has(String(key.id)));

      const setError = message => {
        errorEl.textContent = message || '';
        errorEl.hidden = !message;
      };

      const renderKeyList = () => {
        const query = state.keyQuery.trim().toLowerCase();
        const filtered = keys.filter(key => {
          if (!query) return true;
          return `${keyName(key)} ${keyGroup(key)} ${keyModelName(key)} ${key?.owner?.username || ''}`.toLowerCase().includes(query);
        });
        if (!filtered.length) {
          setHTML(keyListEl, `<div class="ml-batch-bind__empty">${escapeHtml(t('没有匹配的 API Key'))}</div>`);
          return;
        }
        setHTML(keyListEl, filtered.map(key => {
          const id = String(key.id);
          const selected = state.selectedKeyIds.has(id);
          const group = keyGroup(key);
          const current = keyModelName(key);
          const unbound = !key.current_model_id && !key.current_model_name;
          const name = keyName(key);
          const currentButtonIcon = unbound ? '' : window.ModelIcon?.modelIconHtml({
            id: key.current_model_id || '',
            model_id: key.current_model_id || '',
            name: key.current_model_name || key.current_model_id || '',
            series: key.current_model_series || '',
            alias: key.current_model_alias || '',
            upstream_model_id: key.current_model_upstream_model_id || '',
            provider_name: key.current_model_provider_name || '',
            provider_base_url: key.current_model_provider_base_url || '',
            series_icon_url: key.current_model_series_icon_url || '',
            icon_url: key.current_model_icon_url || ''
          }, { className: 'ml-binding-inline-icon', escape: escapeHtml }) || (safeHttpUrl(key.current_model_series_icon_url)
            ? `<img class="ml-binding-inline-icon" src="${escapeHtml(safeHttpUrl(key.current_model_series_icon_url))}" alt="" onerror="window.ModelIcon&&window.ModelIcon.handleImageError?window.ModelIcon.handleImageError(this):this.remove()">`
            : '');
          return `<label class="ml-batch-key-card${selected ? ' is-selected' : ''}" data-batch-key-id="${escapeHtml(id)}">
            <input type="checkbox" class="ml-batch-key-card__check" value="${escapeHtml(id)}" ${selected ? 'checked' : ''}>
            <span class="ml-batch-key-card__body">
              <span class="ml-batch-key-card__top">
                <span class="ml-batch-key-card__name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
                <span class="ml-batch-key-card__group">${escapeHtml(group)}</span>
              </span>
              <span class="ml-batch-key-card__model${unbound ? ' is-unbound' : ''}" title="${escapeHtml(current)}">${currentButtonIcon}<span>${escapeHtml(t('当前'))} · ${escapeHtml(current)}</span></span>
            </span>
          </label>`;
        }).join(''));
      };

      const modelVisible = model => {
        const query = state.modelQuery.trim().toLowerCase();
        if (!query) return true;
        return `${modelName(model)} ${providerName(model)} ${model.series || ''} ${model.id || ''}`.toLowerCase().includes(query);
      };

      const renderModelList = () => {
        if (!state.selectedKeyIds.size) {
          setHTML(modelListEl, `<div class="ml-batch-bind__empty">${escapeHtml(t('请先选择 API Key'))}</div>`);
          return;
        }
        if (state.modelLoading) {
          setHTML(modelListEl, `<div class="ml-batch-bind__empty"><span class="blora-spinner" data-size="sm" aria-hidden="true"></span><span>${escapeHtml(t('加载中...'))}</span></div>`);
          return;
        }
        if (state.modelError) {
          setHTML(modelListEl, `<div class="ml-batch-bind__empty"><span>${escapeHtml(t('无法加载可用模型'))}</span><button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-batch-model-retry>${escapeHtml(t('重试'))}</button></div>`);
          return;
        }
        const filtered = state.allModels.filter(modelVisible);
        if (!filtered.length) {
          setHTML(modelListEl, `<div class="ml-batch-bind__empty">${escapeHtml(state.modelQuery.trim() ? t('没有匹配的模型') : t('所选 Key 没有共用的可用模型'))}</div>`);
          return;
        }
        setHTML(modelListEl, filtered.map(model => {
          const id = String(model.id);
          const selected = state.selectedModelId === id;
          const provider = providerName(model);
          const meta = [provider, model.series].filter(Boolean).join(' · ');
          const iconUrl = window.ModelIcon?.resolveModelIconUrl(model) || safeHttpUrl(model.series_icon_url);
          const iconHtml = window.ModelIcon?.modelIconHtml(model, { className: 'ml-model-series-icon', escape: escapeHtml })
            || (iconUrl ? `<img class="ml-model-series-icon" src="${escapeHtml(iconUrl)}" alt="" onerror="window.ModelIcon&&window.ModelIcon.handleImageError?window.ModelIcon.handleImageError(this):this.remove()">` : '') || '';
          return `<label class="ml-batch-model-row${selected ? ' is-selected' : ''}" data-batch-model-id="${escapeHtml(id)}">
            <input type="radio" name="mlBatchBindModel" value="${escapeHtml(id)}" ${selected ? 'checked' : ''}>
            <span class="ml-batch-model-row__body">
              <span class="ml-batch-model-row__name" title="${escapeHtml(modelName(model))}">${iconHtml}${escapeHtml(modelName(model))}</span>
              ${meta ? `<span class="ml-batch-model-row__meta" title="${escapeHtml(meta)}">${escapeHtml(meta)}</span>` : ''}
            </span>
          </label>`;
        }).join(''));
      };

      const updateFooter = () => {
        const count = state.selectedKeyIds.size;
        const model = state.allModels.find(item => String(item.id) === state.selectedModelId);
        keyCountEl.textContent = `${t('已选')} ${count} / ${keys.length}`;
        modelCountEl.textContent = model ? modelName(model) : (state.modelLoading ? t('加载中...') : '');
        saveBtn.disabled = state.busy || state.modelLoading || !count || !state.selectedModelId;
        saveBtn.textContent = count ? t('绑定到 {count} 个 Key', { count }) : t('批量绑定');
      };

      const fetchOwnerModels = (ownerId, sampleKeyId) => {
        if (state.ownerModels.has(ownerId)) return Promise.resolve(state.ownerModels.get(ownerId));
        if (state.ownerPromises.has(ownerId)) return state.ownerPromises.get(ownerId);
        if (state.ownerErrors.has(ownerId)) return Promise.resolve(null);
        const promise = fetch(`/api/user/api-keys/${encodeURIComponent(sampleKeyId)}/models`, { credentials: 'same-origin' })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || t('加载失败'));
            const map = new Map();
            for (const model of data.models || []) {
              const id = String(model.id || model.model_id || '');
              if (id) map.set(id, { ...model, id });
            }
            state.ownerModels.set(ownerId, map);
            return map;
          })
          .catch((error) => {
            state.ownerErrors.set(ownerId, error.message || t('加载失败'));
            return null;
          })
          .finally(() => state.ownerPromises.delete(ownerId));
        state.ownerPromises.set(ownerId, promise);
        return promise;
      };

      const refreshModels = async () => {
        const token = ++state.modelToken;
        const selected = selectedKeys();
        if (!selected.length) {
          state.allModels = [];
          state.selectedModelId = '';
          state.modelLoading = false;
          state.modelError = '';
          renderModelList();
          updateFooter();
          return;
        }
        const owners = new Map();
        for (const key of selected) {
          const ownerId = ownerOf(key);
          if (!owners.has(ownerId)) owners.set(ownerId, String(key.id));
        }
        state.modelLoading = true;
        state.modelError = '';
        renderModelList();
        updateFooter();
        await Promise.all([...owners].map(([ownerId, sampleKey]) => fetchOwnerModels(ownerId, sampleKey)));
        if (token !== state.modelToken) return;
        if ([...owners.keys()].some(ownerId => state.ownerErrors.has(ownerId))) {
          state.modelLoading = false;
          state.modelError = t('无法加载可用模型');
          state.allModels = [];
          state.selectedModelId = '';
          renderModelList();
          updateFooter();
          return;
        }
        const maps = [...owners.keys()].map(ownerId => state.ownerModels.get(ownerId) || new Map());
        const first = maps[0] || new Map();
        const common = [...first.values()].filter(model => maps.every(map => map.has(String(model.id))));
        common.sort((a, b) => providerName(a).localeCompare(providerName(b), 'zh-CN')
          || modelName(a).localeCompare(modelName(b), 'zh-CN')
          || String(a.id).localeCompare(String(b.id)));
        state.modelLoading = false;
        state.allModels = common;
        if (state.selectedModelId && !common.some(model => String(model.id) === state.selectedModelId)) {
          state.selectedModelId = '';
        }
        renderModelList();
        updateFooter();
      };

      const scheduleModelRefresh = () => {
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          void refreshModels();
        }, 80);
      };

      renderKeyList();
      renderModelList();
      updateFooter();
      void refreshModels();

      keySearchEl.addEventListener('input', () => {
        state.keyQuery = keySearchEl.value || '';
        renderKeyList();
      });
      modelSearchEl.addEventListener('input', () => {
        state.modelQuery = modelSearchEl.value || '';
        renderModelList();
      });

      keyListEl.addEventListener('change', (event) => {
        const checkbox = event.target.closest('.ml-batch-key-card__check');
        if (!checkbox || state.busy) return;
        const card = checkbox.closest('[data-batch-key-id]');
        const id = checkbox.value;
        if (checkbox.checked) state.selectedKeyIds.add(id);
        else state.selectedKeyIds.delete(id);
        card?.classList.toggle('is-selected', checkbox.checked);
        setError('');
        updateFooter();
        scheduleModelRefresh();
      });

      modelListEl.addEventListener('change', (event) => {
        const radio = event.target.closest('input[name="mlBatchBindModel"]');
        if (!radio || state.busy) return;
        state.selectedModelId = radio.value;
        modelListEl.querySelectorAll('[data-batch-model-id]').forEach(row => {
          row.classList.toggle('is-selected', row.getAttribute('data-batch-model-id') === radio.value);
        });
        setError('');
        updateFooter();
      });

      root.addEventListener('click', (event) => {
        if (state.busy) return;
        if (event.target.closest('[data-batch-key-all]')) {
          state.selectedKeyIds = new Set(keys.map(key => String(key.id)));
          renderKeyList();
          setError('');
          updateFooter();
          scheduleModelRefresh();
          return;
        }
        if (event.target.closest('[data-batch-key-clear]')) {
          state.selectedKeyIds.clear();
          renderKeyList();
          setError('');
          updateFooter();
          scheduleModelRefresh();
          return;
        }
        if (event.target.closest('[data-batch-model-retry]')) {
          state.ownerModels.clear();
          state.ownerErrors.clear();
          setError('');
          void refreshModels();
          return;
        }
        if (event.target.closest('[data-batch-cancel]')) {
          dialog.close();
        }
      });

      saveBtn.addEventListener('click', async () => {
        if (state.busy) return;
        const keyIds = [...state.selectedKeyIds];
        const modelId = state.selectedModelId;
        const model = state.allModels.find(item => String(item.id) === modelId);
        if (!keyIds.length || !modelId) return;
        state.busy = true;
        setError('');
        updateFooter();
        const headers = await this._csrfHeaders({ 'Content-Type': 'application/json' });
        const failures = [];
        const failedKeyIds = new Set();
        for (const keyId of keyIds) {
          try {
            const res = await fetch(`/api/user/api-keys/${encodeURIComponent(keyId)}/models`, {
              method: 'PUT',
              credentials: 'same-origin',
              headers,
              body: JSON.stringify({ modelId }),
            });
            if (!res.ok) {
              const data = await res.json().catch(() => ({}));
              throw new Error(data.error || t('设置失败'));
            }
          } catch (error) {
            const key = keys.find(item => String(item.id) === String(keyId));
            failedKeyIds.add(String(keyId));
            failures.push(`${keyName(key)}: ${error.message || t('设置失败')}`);
          }
        }
        state.busy = false;
        updateFooter();
        if (!failures.length) {
          dialog.close();
          await this._loadLibraryKeys();
          if (keyIds.includes(String(this._librarySelectedKeyId))) {
            await this._setCurrentModelLocally(modelId, { toastLabel: null });
          }
          this.showToast(t('已为 {count} 个 Key 绑定模型', { count: keyIds.length }), 'success');
          return;
        }
        if (failures.length < keyIds.length) {
          this.showToast(t('已为 {count} 个 Key 绑定模型', { count: keyIds.length - failures.length }), 'success');
          await this._loadLibraryKeys();
          if (keyIds.includes(String(this._librarySelectedKeyId)) && !failedKeyIds.has(String(this._librarySelectedKeyId))) {
            await this._setCurrentModelLocally(modelId, { toastLabel: null });
          }
        }
        setError(`${t('部分 Key 绑定失败：')}${failures.join('；')}`);
        if (failures.length === keyIds.length) {
          this.showToast(t('绑定失败'), 'error');
        }
      });

      root.addEventListener('blora-close', () => {
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = null;
        }
      });
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
