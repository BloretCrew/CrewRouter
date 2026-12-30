/* Shared system-provider model picker for the admin page and console quick-add. */
const ProviderModelPicker = (() => {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const safeIconUrl = value => {
    const raw = String(value ?? '').trim();
    if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '';
    if (raw.startsWith('/')) {
      if (raw.startsWith('//') || /[?#]/.test(raw)) return '';
      if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return '';
      return raw.split('/').some(segment => segment === '.' || segment === '..') ? '' : raw;
    }
    if (!/^https?:\/\//i.test(raw)) return '';
    try {
      const url = new URL(raw);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href : '';
    } catch (_) { return ''; }
  };
  const seriesIconHtml = (row, className = 'provider-model-series-icon') => {
    return window.ModelIcon?.modelIconHtml?.(row, { className, escape }) || '';
  };
  let active = null;

  async function open({ providerId, providerName = '', addOnly = false, onAddedModels, onChanged, onEditProvider, showToast, getHeaders }) {
    await customElements.whenDefined('blora-dialog');
    if (active && !active.close()) return;
    const modal = Dialog.showModal({
      title: escape(t('获取模型列表')),
      content: `<div class="provider-model-picker model-picker">
        <div class="model-picker-toolbar">
          <div data-provider-name></div>
          <input class="input" type="search" data-model-search aria-label="${escape(t('搜索模型名称...'))}" placeholder="${escape(t('搜索模型名称...'))}">
          <div class="provider-model-picker-tabs">${[['all', t('全部')], ['enabled', t('已启用')], ['disabled', t('未启用')], ['stale', t('已失效')]].map(([filter, label]) => `<button type="button" class="blora-button" data-size="sm" data-filter="${filter}" data-variant="secondary">${escape(t(label))}</button>`).join('')}</div>
          <div class="provider-model-picker-summary"><label><input type="checkbox" class="checkbox" data-select-all> ${escape(t('全选'))}</label><span class="model-picker-count" data-model-count></span></div>
        </div>
        <div role="status" data-model-status></div>
        <div class="model-picker-scroll model-picker-flat" data-model-list></div>
      </div>`,
      footer: `<div class="provider-model-picker-footer"><button type="button" class="blora-button" data-variant="secondary" data-cleanup hidden>${escape(t('清理已下架模型'))}</button><div><button type="button" class="blora-button" data-variant="secondary" data-edit-provider ${onEditProvider ? '' : 'hidden'}>${escape(t('编辑供应商'))}</button><button type="button" class="blora-button" data-variant="secondary" data-retry>${escape(t('重新获取'))}</button><button type="button" class="blora-button" data-variant="primary" data-save disabled>${escape(t('保存'))}</button></div></div>`,
      width: 1120
    });
    const root = modal.element;
    // Let the official close event finish portal restoration before removal.
    const close = () => { if (busy) return false; root.close('api'); return true; };
    root.classList.add('provider-model-picker-dialog');
    const find = selector => root.querySelector(selector);
    const list = find('[data-model-list]');
    const status = find('[data-model-status]');
    const search = find('[data-model-search]');
    const all = find('[data-select-all]');
    const save = find('[data-save]');
    const retry = find('[data-retry]');
    const cleanup = find('[data-cleanup]');
    const editProvider = find('[data-edit-provider]');
    let rows = [], selected = new Set(), filter = 'all', busy = false, loaded = false, savedWithoutIds = false, initialExistingIds = null;
    let builtRows = null, rowItems = [], searchTimer = 0;
    const controller = new AbortController();
    active = { providerId, root, close, reload: () => load() };
    modal.promise.finally(() => { controller.abort(); clearTimeout(searchTimer); if (active?.root === root) active = null; });

    function rowMatches(row, keyword) {
      if (keyword && !row._searchText.includes(keyword)) return false;
      return filter === 'all' || (filter === 'disabled' ? row.status === 'disabled' || row.status === 'new' : row.status === filter);
    }
    function visibleRows() {
      const keyword = search.value.trim().toLowerCase();
      return rows.filter(row => rowMatches(row, keyword));
    }
    function updateSelection() {
      const keyword = search.value.trim().toLowerCase();
      let visibleCount = 0, selectedVisible = 0;
      for (const row of rows) {
        if (!rowMatches(row, keyword)) continue;
        visibleCount += 1;
        if (selected.has(row.id)) selectedVisible += 1;
      }
      all.checked = visibleCount > 0 && selectedVisible === visibleCount;
      all.toggleAttribute('disabled', busy || savedWithoutIds || !visibleCount);
      all.indeterminate = !all.checked && selectedVisible > 0;
      save.disabled = savedWithoutIds || busy || !loaded || rows.length === 0;
    }
    function buildListDom() {
      if (builtRows === rows) return;
      const fragment = document.createDocumentFragment();
      rowItems = rows.map((row, index) => {
        row._searchText = `${row.id} ${row.name || ''}`.toLowerCase();
        const item = document.createElement('div');
        item.className = 'model-check-item';
        item.dataset.modelId = row.id;
        item.dataset.status = row.status;
        const labels = { enabled: ['enabled-badge', t('已启用')], disabled: ['disabled-badge', t('已禁用')], new: ['new-badge', t('新模型')], stale: ['stale-badge', t('已失效')] };
        const [variant, label] = labels[row.status];
        item.innerHTML = `<input type="checkbox" class="checkbox" value="${escape(row.id)}" id="${root.id}-model-${index}"><label for="${root.id}-model-${index}"><span class="model-name">${seriesIconHtml(row)}${escape(row.name || row.id)}</span>${row.name && row.name !== row.id ? `<span class="model-id">${escape(row.id)}</span>` : ''}<span class="status-badge ${variant}">${escape(t(label))}</span></label>`;
        fragment.append(item);
        return item;
      });
      // 一次性插入 DocumentFragment，避免对已挂载容器逐行 append 触发重复样式计算。
      list.replaceChildren(fragment);
      builtRows = rows;
    }
    function render() {
      buildListDom();
      const keyword = search.value.trim().toLowerCase();
      const itemDisabled = busy || savedWithoutIds;
      let countsEnabled = 0, countsDisabled = 0, countsNew = 0, countsStale = 0, visibleCount = 0;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row.status === 'enabled') countsEnabled += 1;
        else if (row.status === 'disabled') countsDisabled += 1;
        else if (row.status === 'new') countsNew += 1;
        else if (row.status === 'stale') countsStale += 1;
        const show = rowMatches(row, keyword);
        if (show) visibleCount += 1;
        const item = rowItems[i];
        if (item.hidden === show) item.hidden = !show;
        const cb = item.firstElementChild;
        const checked = selected.has(row.id);
        if (cb.checked !== checked) cb.checked = checked;
        if (cb.disabled !== itemDisabled) cb.disabled = itemDisabled;
      }
      root.querySelectorAll('[data-filter]').forEach(button => {
        const activeVariant = button.dataset.filter === filter ? 'primary' : 'secondary';
        if (button.dataset.variant !== activeVariant) button.dataset.variant = activeVariant;
        button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
        button.disabled = busy;
      });
      const countEl = find('[data-model-count]');
      const text = `${t('共')}${rows.length}${t('个')} · ${t('已启用')}${countsEnabled} · ${t('未启用')}${countsDisabled} · ${t('新模型')}${countsNew} · ${t('已失效')}${countsStale}${keyword || filter !== 'all' ? ` · ${t('匹配')}${visibleCount}${t('个')}` : ''}`;
      if (countEl.textContent !== text) countEl.textContent = text;
      cleanup.hidden = addOnly || countsStale === 0;
      cleanup.textContent = `${t('清理已下架模型')} (${countsStale})`;
      cleanup.disabled = busy;
      retry.disabled = busy || savedWithoutIds;
      if (editProvider) editProvider.disabled = busy || savedWithoutIds;
      search.disabled = busy || !loaded;
      updateSelection();
    }
    async function request(suffix, options = {}) {
      const method = String(options.method || 'GET').toUpperCase();
      let headers = options.headers;
      if (method !== 'GET' && method !== 'HEAD') {
        if (typeof getHeaders === 'function') headers = await getHeaders({ ...(options.headers || {}) });
        else if (typeof window.app?._csrfHeaders === 'function') headers = await window.app._csrfHeaders({ ...(options.headers || {}) });
        else {
          const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' }).then(r => (r.ok ? r.json() : {})).catch(() => ({}));
          headers = { ...(options.headers || {}) };
          if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
        }
      }
      const response = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/${suffix}`, { credentials: 'same-origin', ...options, headers, signal: options.signal || controller.signal });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const attempts = data.debug?.attempts;
        throw new Error((data.error || t('请求失败')) + (attempts?.length ? '\n' + attempts.map(attempt => `${attempt.url}: ${attempt.error || `HTTP ${attempt.status}`}`).join('\n') : ''));
      }
      return data;
    }
    async function notifyChanged() {
      try { await onChanged?.(); } catch (error) { showToast?.(t('模型列表刷新失败') + ': ' + error.message, 'error'); }
    }
    async function load() {
      if (busy || savedWithoutIds) return;
      busy = true; loaded = false; rows = []; selected.clear(); render();
      status.textContent = t('正在获取模型列表...');
      try {
        const data = await request('fetch-models');
        const models = Array.isArray(data.models) ? data.models : [];
        const existing = Array.isArray(data.existingModels) ? data.existingModels : [];
        const byId = new Map(existing.map(model => [String(model.id), model]));
        Object.entries(data.existingById || {}).forEach(([id, model]) => byId.set(id, model));
        if (initialExistingIds === null) initialExistingIds = new Set(byId.keys());
        const upstream = new Set();
        rows = models.filter(model => {
          const id = String(model.id || '');
          if (!id || upstream.has(id)) return false;
          upstream.add(id);
          return true;
        }).map(model => {
          const existingModel = byId.get(String(model.id));
          return {
            ...model,
            id: String(model.id),
            model_id: existingModel?.model_id || existingModel?.systemId || '',
            systemId: existingModel?.systemId || existingModel?.model_id || '',
            upstream_model_id: model.upstream_model_id || existingModel?.upstream_model_id || String(model.id),
            alias: model.alias || existingModel?.alias || '',
            series: model.series || existingModel?.series || '',
            provider_name: model.provider_name || existingModel?.provider_name || data.provider_name || providerName || '',
            provider_base_url: model.provider_base_url || existingModel?.provider_base_url || '',
            icon_url: model.icon_url || existingModel?.icon_url || '',
            series_icon_url: model.series_icon_url || existingModel?.series_icon_url || '',
            status: existingModel ? (existingModel.enabled ? 'enabled' : 'disabled') : 'new'
          };
        });
        rows.push(...existing.filter(model => !upstream.has(String(model.id))).map(model => ({
          ...model,
          id: String(model.id),
          model_id: model.model_id || model.systemId || '',
          systemId: model.systemId || model.model_id || '',
          upstream_model_id: model.upstream_model_id || String(model.id),
          alias: model.alias || '',
          series: model.series || '',
          provider_name: model.provider_name || data.provider_name || providerName || '',
          provider_base_url: model.provider_base_url || '',
          icon_url: model.icon_url || '',
          series_icon_url: model.series_icon_url || '',
          status: 'stale'
        })));
        selected = new Set([...byId].filter(([, model]) => model.enabled).map(([id]) => id));
        loaded = true;
        find('[data-provider-name]').textContent = data.provider_name || providerName;
        status.textContent = rows.length ? '' : (data.message || t('未获取到模型，可检查供应商配置后重试'));
        filter = 'all'; search.value = '';
      } catch (error) { if (error.name !== 'AbortError') status.textContent = error.message; }
      finally { busy = false; render(); }
    }
    async function persist() {
      if (busy || savedWithoutIds || !loaded || !rows.length) return;
      const enabledModelIds = rows.filter(row => selected.has(row.id)).map(row => row.id);
      if (!addOnly && !enabledModelIds.length && !await Dialog.confirm(t('禁用全部模型？'), t('保存后将禁用该供应商下所有已有模型。确定继续吗？'), { confirmText: t('确认禁用全部'), danger: true })) return;
      if (!root.isConnected || busy) return;
      busy = true; render(); status.textContent = t('保存中...');
      try {
        const data = await request('sync-models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabledModelIds, ...(addOnly ? { addOnly: true } : {}) }) });
        let addedModels = [];
        if (addOnly) {
          const confirmed = new Map((Array.isArray(data.selectedModels) ? data.selectedModels : []).filter(model => model && model.id && model.upstream_model_id).map(model => [String(model.upstream_model_id), model]));
          if (data.success !== true || !Array.isArray(data.selectedModels) || enabledModelIds.some(id => !confirmed.has(id))) {
            savedWithoutIds = true;
            status.textContent = t('保存可能已成功，但当前后端响应缺少模型 ID。后端需更新后才能继续 Team 授权；请关闭对话框并刷新模型列表确认，避免重复提交。');
            await notifyChanged();
            return;
          }
          addedModels = enabledModelIds.filter(id => !initialExistingIds.has(id)).map(id => {
            const model = confirmed.get(id);
            const row = rows.find(item => item.id === id);
            return {
              ...model,
              model_id: model.model_id || model.systemId || row?.model_id || row?.systemId || '',
              systemId: model.systemId || model.model_id || row?.systemId || row?.model_id || '',
              upstream_model_id: model.upstream_model_id || row?.upstream_model_id || id,
              alias: model.alias || row?.alias || '',
              series: model.series || row?.series || '',
              provider_name: model.provider_name || row?.provider_name || providerName || '',
              provider_base_url: model.provider_base_url || row?.provider_base_url || '',
              icon_url: model.icon_url || row?.icon_url || '',
              series_icon_url: model.series_icon_url || row?.series_icon_url || ''
            };
          });
        }
        showToast?.(t('模型列表已保存'), 'success');
        busy = false; close();
        if (addOnly) onAddedModels?.(addedModels);
        await notifyChanged();
      } catch (error) { if (error.name !== 'AbortError') status.textContent = error.message; }
      finally { busy = false; if (root.isConnected) render(); }
    }
    async function clean() {
      if (busy || addOnly) return;
      const stale = rows.filter(row => row.status === 'stale');
      if (!stale.length || !await Dialog.confirm(t('清理已下架模型'), `${t('将永久删除上游已不存在的本地模型记录（含 Team / API Key 绑定等关联数据）。此操作不可撤销。')}<br>${stale.slice(0, 8).map(row => escape(row.name || row.id)).join('、')}`, { confirmText: t('确认清理'), danger: true })) return;
      if (!root.isConnected || busy) return;
      busy = true; render(); status.textContent = t('清理中...');
      try {
        await request('cleanup-stale-models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modelIds: stale.map(row => row.systemId).filter(Boolean) }) });
        await notifyChanged(); busy = false; await load();
      } catch (error) { if (error.name !== 'AbortError') status.textContent = error.message; }
      finally { busy = false; if (root.isConnected) render(); }
    }
    root.addEventListener('change', event => {
      const checkbox = event.target.closest?.('input[type="checkbox"]');
      if (!checkbox || busy || savedWithoutIds) return;
      if (checkbox === all) {
        visibleRows().forEach(row => checkbox.checked ? selected.add(row.id) : selected.delete(row.id));
        render();
      } else {
        const id = checkbox.getAttribute('value');
        checkbox.checked ? selected.add(id) : selected.delete(id);
        updateSelection();
      }
    });
    root.addEventListener('click', event => {
      const tab = event.target.closest('[data-filter]');
      if (tab && !busy) { filter = tab.dataset.filter; render(); }
    });
    root.addEventListener('blora-before-close', event => { if (busy) event.preventDefault(); });
    search.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (!controller.signal.aborted && root.isConnected) render();
      }, 90);
    });
    retry.addEventListener('click', load);
    editProvider?.addEventListener('click', async () => {
      if (busy || savedWithoutIds || typeof onEditProvider !== 'function') return;
      try {
        await onEditProvider();
        await load();
      } catch (_) { /* editor reports its own errors */ }
    });
    save.addEventListener('click', persist);
    cleanup.addEventListener('click', clean);
    await load();
    return modal;
  }
  return { open, reload: providerId => active?.providerId === providerId && active.reload() };
})();
