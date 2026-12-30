// public/js/app/my-team-models.js — 32 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadMyTeamModels() {
      setBloraState('myTeamModelsTable', 'loading');
      try {
        const res = await fetch('/api/user/my-team-models');
        if (!res.ok) throw new Error(t('获取模型列表失败'));
        this._myTeamModels = await res.json();
        this._ensureMyTeamModelsFilterBar?.();
        this._populateMyTeamModelsFilterOptions?.();
        this.filterMyTeamModels();
        setBloraState('myTeamModelsTable', this._myTeamModelsFiltered.length ? 'success' : 'empty');
      } catch (error) {
        console.error(t('加载个人Team模型失败:'), error);
        setBloraState('myTeamModelsTable', 'error');
        setHTML(document.getElementById('myTeamModelsTable'), '<div class="empty-state"><p>' + t('加载失败，请刷新重试') + '</p></div>');
      }
    },

    _renderMyTeamModels(models) {
      const container = document.getElementById('myTeamModelsTable');
      const total = Array.isArray(this._myTeamModels) ? this._myTeamModels.length : models.length;
      this._myTeamModelsFilterBar?.setResultCount(`${models.length} / ${total} ${t('个模型')}`);

      // 更新批量按钮显示
      this.updateMyModelsBatchButtons();

      if (models.length === 0) {
        const filtered = Array.isArray(this._myTeamModels) && this._myTeamModels.length > 0;
        setHTML(container, filtered
          ? this._upTableEmpty(t('没有符合条件的模型'), '')
          : this._upTableEmpty(t('暂无模型'), t('通过供应商刷新导入模型后会自动出现在这里')));
        window.FluentIcons?.mount(container);
        return;
      }

      setHTML(container, `
        <div class="blora-table-wrap">
        <table class="blora-table">
          <thead>
            <tr>
              <th class="blora-table-select-col"><label class="blora-table-check"><input type="checkbox" aria-label="${t('全选')}" onchange="app.toggleSelectAllMyTeamModels(this.checked)"></label></th>
              <th>${t('模型名称')}</th>
              <th>${t('上游模型ID')}</th>
              <th>${t('供应商')}</th>
              <th>${t('系列')}</th>
              <th>${t('倍率')}</th>
              <th>${t('状态')}</th>
              <th data-blora-fixed="right">${t('操作')}</th>
            </tr>
          </thead>
          <tbody>
            ${models.map(m => `
              <tr data-model-id="${escapeHtml(m.id)}">
                <td class="blora-table-select-col"><label class="blora-table-check"><input type="checkbox" class="my-team-model-checkbox" value="${escapeHtml(m.id)}" aria-label="${escapeHtml(m.alias || m.name || m.id)}" onchange="app.updateMyModelsBatchButtons()"></label></td>
                <td>
                  <div class="up-cell-title">${window.ModelIcon?.modelIconHtml(m, { className: 'up-model-series-icon', escape: escapeHtml }) || ''}<span>${escapeHtml(m.alias || m.name || m.id)}</span></div>
                  ${m.description ? `<div class="up-cell-sub up-cell-desc" title="${escapeHtml(m.description)}">${escapeHtml(m.description)}</div>` : ''}
                </td>
                <td><div class="up-cell-id up-mono" title="${escapeHtml(m.upstream_model_id || m.name || m.id)}">${escapeHtml(m.upstream_model_id || m.name || m.id)}</div></td>
                <td>${renderProviderNameTag(m.provider_name || m.provider) || '—'}</td>
                <td>${m.series ? `<span class="blora-tag" data-variant="neutral">${escapeHtml(m.series)}</span>` : '—'}</td>
                <td>${window.ModelMultiplier.format(m.model_multiplier)}</td>
                <td>${m.enabled !== false
                  ? `<span class="blora-tag" data-variant="success">${t('启用')}</span>`
                  : `<span class="blora-tag" data-variant="neutral">${t('禁用')}</span>`}</td>
                <td data-blora-fixed="right">
                  <div class="up-row-actions">
                    ${this._upIconAction('edit-16-regular', t('编辑'), `app.editMyTeamModel('${this._jsString(m.id)}')`)}
                    ${this._upIconAction('delete-16-regular', t('删除'), `app.deleteMyTeamModel('${this._jsString(m.id)}')`)}
                  </div>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
        </div>
      `);
      window.FluentIcons?.mount(container);
    },

    // page2-step4：「我的上游」表格的行操作和空状态
    _upIconAction(icon, label, onclick) {
      return `<span class="blora-tooltip"><button type="button" class="blora-button" data-variant="ghost" data-size="icon" aria-label="${escapeHtml(label)}" onclick="${onclick}"><span data-fluent-icon="${icon}" data-fluent-size="16" aria-hidden="true"></span></button><span class="blora-tooltip__bubble" role="tooltip">${escapeHtml(label)}</span></span>`;
    },

    _upTableEmpty(title, desc) {
      document.dispatchEvent(new Event('crewrouter:glass-content'));
      return `<div class="blora-table-wrap up-empty-glass" data-empty data-liquid-surface="empty"><div class="blora-table-empty blora-empty" role="status"><div class="blora-empty__icon"><span data-fluent-icon="mail-inbox-32-regular" data-fluent-size="32" aria-hidden="true"></span></div><div class="blora-empty__title">${escapeHtml(title)}</div>${desc ? `<div class="blora-empty__desc">${escapeHtml(desc)}</div>` : ''}</div></div>`;
    },

    _ensureMyTeamModelsFilterBar() {
      if (this._myTeamModelsFilterBar) return this._myTeamModelsFilterBar;
      const host = document.getElementById('myUpstreamModelsFilterHost');
      if (!host || typeof window.PageFilterBar !== 'function') return null;
      const bar = new window.PageFilterBar({
        container: host,
        t: (k) => t(k),
        sticky: false,
        compact: true,
        searchLabel: '搜索模型',
        searchPlaceholder: '搜索模型名称、别名、ID 或供应商...',
        defaults: { q: '', provider: '', series: '', status: '', free: '', sort: 'default' },
        labels: { provider: '供应商', series: '系列', status: '状态', free: '价格' },
        quickChips: [
          { id: 'mtm-en', key: 'status', value: 'enabled', label: '已启用', groupLabel: '状态' },
          { id: 'mtm-dis', key: 'status', value: 'disabled', label: '已禁用', groupLabel: '状态' },
          { id: 'mtm-free', key: 'free', value: '1', label: '免费模型', groupLabel: '价格' }
        ],
        sortOptions: [
          { value: 'default', label: '默认排序' },
          { value: 'name_asc', label: '名称 A-Z' },
          { value: 'price_asc', label: '倍率低→高' },
          { value: 'price_desc', label: '倍率高→低' }
        ],
        advancedFields: [
          { key: 'provider', label: '供应商', allLabel: '全部供应商' },
          { key: 'series', label: '系列', allLabel: '全部系列' },
          {
            key: 'status',
            label: '启用状态',
            allLabel: '全部状态',
            options: [{ value: 'enabled', label: '已启用' }, { value: 'disabled', label: '已禁用' }]
          }
        ],
        primaryExtraHtml: `<button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.showAddModelModal()"><span data-fluent-icon="add-16-regular" data-fluent-size="16" aria-hidden="true"></span><span>${t('添加模型')}</span></button>`,
        onChange: () => this.filterMyTeamModels()
      });
      bar.mount();
      this._myTeamModelsFilterBar = bar;
      return bar;
    },

    _populateMyTeamModelsFilterOptions() {
      const bar = this._myTeamModelsFilterBar;
      if (!bar || !Array.isArray(this._myTeamModels)) return;
      const providers = new Set();
      const series = new Map();
      this._myTeamModels.forEach(m => {
        if (m.provider_name || m.provider) providers.add(m.provider_name || m.provider);
        if (m.series && !series.has(m.series)) {
          series.set(m.series, {
            ...m,
            value: m.series,
            label: m.series,
            series: m.series,
            model_series: m.series,
            series_icon_url: m.series_icon_url || m.icon_url || ''
          });
        }
      });
      bar.setOptions('provider', [...providers].sort().map(p => ({ value: p, label: p })));
      bar.setOptions('series', [...series.values()].sort((a, b) => a.label.localeCompare(b.label)));
    },

    filterMyTeamModels(keyword) {
      const state = this._myTeamModelsFilterBar?.getState?.() || {};
      const kw = String(keyword !== undefined ? keyword : (state.q || '')).trim().toLowerCase();
      const provider = state.provider || '';
      const series = state.series || '';
      const status = state.status || '';
      const freeOnly = state.free === '1';
      const sort = state.sort || 'default';

      let list = (this._myTeamModels || []).filter(m => {
        if (kw && ![m.name, m.alias, m.id, m.provider, m.provider_name, m.series].some(v => String(v || '').toLowerCase().includes(kw))) return false;
        if (provider && (m.provider_name || m.provider) !== provider) return false;
        if (series && m.series !== series) return false;
        if (status === 'enabled' && m.enabled === false) return false;
        if (status === 'disabled' && m.enabled !== false) return false;
        if (freeOnly && ((Number(m.input_price_per_1k_tokens) || 0) > 0 || (Number(m.output_price_per_1k_tokens) || 0) > 0)) return false;
        return true;
      });

      if (sort === 'name_asc') list = [...list].sort((a, b) => String(a.alias || a.name || a.id).localeCompare(String(b.alias || b.name || b.id)));
      else if (sort === 'price_asc') list = [...list].sort((a, b) => (window.ModelMultiplier.number(a.model_multiplier) - window.ModelMultiplier.number(b.model_multiplier)));
      else if (sort === 'price_desc') list = [...list].sort((a, b) => (window.ModelMultiplier.number(b.model_multiplier) - window.ModelMultiplier.number(a.model_multiplier)));

      this._myTeamModelsFiltered = list;
      this._renderMyTeamModels(this._myTeamModelsFiltered);
    },

    toggleSelectAllMyTeamModels(checked) {
      document.querySelectorAll('.my-team-model-checkbox').forEach(cb => {
        cb.checked = checked;
      });
      this.updateMyModelsBatchButtons();
    },

    updateMyModelsBatchButtons() {
      const checked = document.querySelectorAll('.my-team-model-checkbox:checked');
      const count = checked.length;
      this._syncMyUpstreamBulk('Models', count);
    },

    async batchDeleteMyTeamModels() {
      const checked = document.querySelectorAll('.my-team-model-checkbox:checked');
      const modelIds = Array.from(checked).map(cb => cb.value);
      if (!modelIds.length) return;
      if (!await confirm(`${t('确定要删除选中的')}${modelIds.length}${t('个模型吗？此操作不可撤销。')}`)) return;

      try {
        const res = await fetch('/api/user/my-team-models/batch-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds })
        });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || t('删除失败'));
          return;
        }
        this.showToast(`${t('已删除')}${data.deleted}${t('个模型')}`, 'success');
        await this.loadMyTeamModels();
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    async batchEnableMyTeamModels() {
      await this._batchUpdateMyTeamModels({ enabled: true }, t('启用'));
    },

    async batchDisableMyTeamModels() {
      await this._batchUpdateMyTeamModels({ enabled: false }, t('禁用'));
    },

    async _batchUpdateMyTeamModels(updates, action) {
      const checked = document.querySelectorAll('.my-team-model-checkbox:checked');
      const modelIds = Array.from(checked).map(cb => cb.value);
      if (!modelIds.length) return;
      if (!await confirm(`${t('确定要')}${action}${t('选中的')}${modelIds.length}${t('个模型吗？')}`)) return;

      try {
        const res = await fetch('/api/user/my-team-models/batch-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds, updates })
        });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || `${action}${t('失败')}`);
          return;
        }
        this.showToast(`${t('已')}${action} ${data.updated}${t('个模型')}`, 'success');
        await this.loadMyTeamModels();
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    showBatchEditMyModelsModal() {
      const checked = document.querySelectorAll('.my-team-model-checkbox:checked');
      const modelIds = Array.from(checked).map(cb => cb.value);
      if (!modelIds.length) return;

      document.getElementById('batchEditMyModelsInfo').textContent = `${t('已选择')}${modelIds.length}${t('个模型')}`;

      // 重置所有 checkbox 和字段
      ['Enabled', 'Series', 'Desc', 'Alias', 'InputPrice', 'OutputPrice'].forEach(field => {
        const check = document.getElementById(`batchEditMyModels${field}Check`);
        const input = document.getElementById(`batchEditMyModels${field}`);
        if (check) check.checked = false;
        if (input) { input.value = ''; input.disabled = true; }
      });

      this.showModal('batchEditMyModelsModal');

      // 绑定 checkbox 切换事件
      ['Enabled', 'Series', 'Desc', 'Alias', 'InputPrice', 'OutputPrice'].forEach(field => {
        const check = document.getElementById(`batchEditMyModels${field}Check`);
        const input = document.getElementById(`batchEditMyModels${field}`);
        if (check && input) {
          check.onchange = () => { input.disabled = !check.checked; };
        }
      });
    },

    async saveBatchEditMyModels() {
      const checked = document.querySelectorAll('.my-team-model-checkbox:checked');
      const modelIds = Array.from(checked).map(cb => cb.value);
      if (!modelIds.length) return;

      const updates = {};

      const enabledCheck = document.getElementById('batchEditMyModelsEnabledCheck');
      if (enabledCheck.checked) {
        updates.enabled = document.getElementById('batchEditMyModelsEnabled').value === 'true';
      }
      const seriesCheck = document.getElementById('batchEditMyModelsSeriesCheck');
      if (seriesCheck.checked) {
        updates.series = document.getElementById('batchEditMyModelsSeries').value.trim();
      }
      const descCheck = document.getElementById('batchEditMyModelsDescCheck');
      if (descCheck.checked) {
        updates.description = document.getElementById('batchEditMyModelsDesc').value.trim();
      }
      const aliasCheck = document.getElementById('batchEditMyModelsAliasCheck');
      if (aliasCheck.checked) {
        updates.alias = document.getElementById('batchEditMyModelsAlias').value.trim();
      }
      const inputPriceCheck = document.getElementById('batchEditMyModelsInputPriceCheck');
      if (inputPriceCheck.checked) {
        const val = document.getElementById('batchEditMyModelsInputPrice').value;
        if (val !== '') updates.input_price_per_1k_tokens = parseFloat(val);
      }
      const outputPriceCheck = document.getElementById('batchEditMyModelsOutputPriceCheck');
      if (outputPriceCheck.checked) {
        const val = document.getElementById('batchEditMyModelsOutputPrice').value;
        if (val !== '') updates.output_price_per_1k_tokens = parseFloat(val);
      }

      if (Object.keys(updates).length === 0) {
        alert(t('请至少勾选一项进行编辑'));
        return;
      }

      try {
        const res = await fetch('/api/user/my-team-models/batch-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds, updates })
        });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || t('更新失败'));
          return;
        }
        this.showToast(`${t('已更新')}${data.updated}${t('个模型')}`, 'success');
        this.closeModals();
        await this.loadMyTeamModels();
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    async editMyTeamModel(modelId) {
      const model = this._myTeamModels.find(m => m.id === modelId);
      if (!model) { alert(t('模型不存在')); return; }

      // 复用已有的编辑模态框
      this._editingModelId = modelId;
      document.getElementById('addEditModelTitle').textContent = t('编辑模型');
      document.getElementById('confirmAddEditModel').textContent = t('保存');
      document.getElementById('addEditModelError').style.display = 'none';

      // 从 _myTeamModels 数据填充表单
      document.getElementById('editModelId').value = modelId;
      setHTML(document.getElementById('modelFormProvider'), `<blora-option value="${escapeHtml(model.provider)}" selected>${escapeHtml(model.provider_name || model.provider)}</blora-option>`);
      // page2-step2d：blora-select 不读动态插入选项的 selected，要显式设值
      document.getElementById('modelFormProvider').value = model.provider || '';
      document.getElementById('modelFormProvider').disabled = true;
      document.getElementById('modelFormId').value = modelId;
      document.getElementById('modelFormUpstreamId').value = model.upstream_model_id || '';
      document.getElementById('modelFormAlias').value = model.alias || '';
      document.getElementById('modelFormDescription').value = model.description || '';
      document.getElementById('modelFormSeries').value = model.series || '';
      document.getElementById('modelFormInputPrice').value = model.input_price_per_1k_tokens || 0;
      document.getElementById('modelFormOutputPrice').value = model.output_price_per_1k_tokens || 0;
      document.getElementById('modelFormCachedPrice').value = model.cached_output_price_per_1k_tokens || 0;
      document.getElementById('modelFormRefInputPrice').value = model.reference_input_price_per_1k_tokens || 0;
      document.getElementById('modelFormRefOutputPrice').value = model.reference_output_price_per_1k_tokens || 0;
      document.getElementById('modelFormThinkingModel').value = model.thinking_model_id || '';
      document.getElementById('modelFormNonThinkingModel').value = model.non_thinking_model_id || '';
      document.getElementById('modelFormRateLimitRpm').value = model.rate_limit_rpm || 0;
      document.getElementById('modelFormRateLimitTpm').value = model.rate_limit_tpm || 0;
      document.getElementById('modelFormEnabled').value = (model.enabled !== false).toString();

      this.showModal('addEditModelModal');

      // 编辑完成后刷新列表
      this._onEditModelCallback = async () => {
        await this.loadMyTeamModels();
      };
    },

    async deleteMyTeamModel(modelId) {
      if (!await confirm(t('确定要删除此模型吗？此操作不可撤销。'))) return;

      try {
        const res = await fetch(`/api/user/models/${modelId}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || t('删除失败'));
          return;
        }
        this.showToast(t('模型已删除'), 'success');
        await this.loadMyTeamModels();
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    // ===== 用户模型管理 =====

    async loadProviders() {
      try {
        const res = await fetch('/api/user/providers');
        if (!res.ok) return [];
        return await res.json();
      } catch (e) {
        console.error(t('加载供应商列表失败:'), e);
        return [];
      }
    },

    async loadModelOptions() {
      try {
        const res = await fetch('/api/user/models');
        if (!res.ok) return;
        const models = await res.json();
        const options = models.map(m => {
          const label = m.alias || m.name || m.upstream_model_id || m.id;
          const extra = m.alias && m.alias !== m.upstream_model_id ? ` (${m.upstream_model_id})` : '';
          const icon = window.ModelIcon?.modelIconOptionAttr(m, escapeHtml) || '';
          return `<blora-option value="${escapeHtml(m.id)}"${icon}>${escapeHtml(label)}${escapeHtml(extra)}</blora-option>`;
        }).join('');
        setHTML(document.getElementById('modelFormThinkingModel'), '<blora-option value="">' + t('不设置（使用自身）') + '</blora-option>' + options);
        setHTML(document.getElementById('modelFormNonThinkingModel'), '<blora-option value="">' + t('不设置（使用自身）') + '</blora-option>' + options);
      } catch (error) {
        console.error(t('加载模型选项失败:'), error);
      }
    },

    _canManageSystemProviders() {
      if (this.user?.providerManager === true) return true;
      if (this.user?.providerManager === false) return false;
      return !!(this.user?.isAdmin || this.instance?.edition === 'personal' || this.instance?.runtime === 'desktop-local');
    },

    async refreshProviderManagerCapability() {
      try {
        const res = await fetch('/auth/me', { credentials: 'same-origin' });
        if (res.ok) {
          this.user = await res.json();
          this.checkAdminStatus?.();
        }
      } catch (_) { /* keep previous state */ }
    },

    async _ensureProviderEditorLogic() {
      if (window.ProviderEditorLogic) return;
      await new Promise((resolve, reject) => {
        const existing = document.querySelector('script[data-provider-editor-script="/js/provider-editor/logic.js"]');
        if (existing) {
          if (existing.dataset.loaded === 'true') return resolve();
          existing.addEventListener('load', resolve, { once: true });
          existing.addEventListener('error', reject, { once: true });
          return;
        }
        const script = document.createElement('script');
        script.src = '/js/provider-editor/logic.js?v=provider-editor-1';
        script.dataset.providerEditorScript = '/js/provider-editor/logic.js';
        script.onload = () => { script.dataset.loaded = 'true'; resolve(); };
        script.onerror = () => reject(new Error('加载失败: /js/provider-editor/logic.js'));
        document.body.appendChild(script);
      });
    },

    async _ensureProviderEditorAssets() {
      if (window.ProviderEditor && window.ProviderEditorLogic) return;
      if (!document.querySelector('link[data-provider-editor-css]')) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = '/css/provider-editor.css?v=provider-editor-1';
        link.dataset.providerEditorCss = 'true';
        document.head.appendChild(link);
      }
      if (window.CrewShell?.ensurePageAssets) {
        try { await window.CrewShell.ensurePageAssets('personal', 'providerEditor'); } catch (_) { /* fallback below */ }
      }
      const loadScript = src => new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[data-provider-editor-script="${src}"]`);
        if (existing) {
          if (existing.dataset.loaded === 'true') return resolve();
          existing.addEventListener('load', resolve, { once: true });
          existing.addEventListener('error', reject, { once: true });
          return;
        }
        const script = document.createElement('script');
        script.src = src;
        script.dataset.providerEditorScript = src;
        script.onload = () => { script.dataset.loaded = 'true'; resolve(); };
        script.onerror = () => reject(new Error(`加载失败: ${src}`));
        document.body.appendChild(script);
      });
      if (!window.ProviderEditorLogic) await loadScript('/js/provider-editor/logic.js');
      if (!window.ProviderEditor) await loadScript('/js/provider-editor/index.js');
    },

    async openSystemProviderEditor(options = {}) {
      if (!this._canManageSystemProviders()) {
        this.showToast(t('无权限编辑系统供应商'), 'error');
        return null;
      }
      try {
        await this._ensureProviderEditorAssets();
      } catch (error) {
        this.showToast(t('编辑器加载失败，请刷新重试'), 'error');
        return null;
      }
      if (!window.ProviderEditor) {
        this.showToast(t('编辑器加载失败，请刷新重试'), 'error');
        return null;
      }
      const refresh = async () => {
        await Promise.allSettled([
          this.loadModelLibrary?.(),
          this.loadMyProvidersPage?.(),
          this.loadMyTeamModels?.(),
        ]);
      };
      return window.ProviderEditor.open({
        providerId: options.providerId,
        draft: options.draft,
        getHeaders: (extra) => typeof this._csrfHeaders === 'function' ? this._csrfHeaders(extra) : Promise.resolve(extra),
        showToast: (message, type) => this.showToast(message, type),
        onAuthError: async (status) => {
          await this.refreshProviderManagerCapability();
          this.showToast(status === 401 ? t('登录已失效，请重新登录') : t('无权限操作供应商'), 'error');
        },
        onSaved: async (providerId, data, meta) => {
          await refresh();
          if (meta?.created && typeof options.onCreated === 'function') await options.onCreated(providerId, data, meta);
          else if (typeof options.onUpdated === 'function') await options.onUpdated(providerId, data, meta);
        },
      });
    },

    async showQuickAddSystemProviderDialog() {
      if (!this._canManageSystemProviders() || this._quickAddSystemProviderDialog) return;
      if (!document.querySelector('link[data-provider-editor-css]')) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = '/css/provider-editor.css?v=provider-editor-1';
        link.dataset.providerEditorCss = 'true';
        document.head.appendChild(link);
      }
      try { await this._ensureProviderEditorLogic(); } catch (_) { /* duplicate hint is best effort */ }
      const clipboardPromise = navigator.clipboard?.readText
        ? navigator.clipboard.readText().catch(() => '')
        : Promise.resolve('');
      const modal = Dialog.showModal({
        title: t('快速添加供应商到系统'),
        content: `
          <div class="qa-wizard" data-qa-root>
            <div class="qa-tabs" role="tablist">
              <button type="button" class="blora-button" data-variant="primary" data-qa-mode="paste" role="tab">${escapeHtml(t('粘贴解析'))}</button>
              <button type="button" class="blora-button" data-variant="secondary" data-qa-mode="lookup" role="tab">${escapeHtml(t('从列表选择'))}</button>
              <button type="button" class="blora-button" data-variant="secondary" data-qa-mode="manual" role="tab">${escapeHtml(t('手动填写'))}</button>
            </div>
            <div data-qa-pane="paste">
              <p style="color:var(--muted-foreground);font-size:13px;line-height:1.5;">${escapeHtml(t(this.instance?.edition === 'personal' || this.instance?.runtime === 'desktop-local' ? t('粘贴供应商接入信息，先解析预览再保存。') : t('粘贴供应商接入信息，先解析预览再保存为系统供应商。')))}</p>
              <textarea id="quickAddProviderText" class="blora-input" rows="8" placeholder="${escapeHtml(t('例如名称、Base URL、API Key，或一段配置、curl、环境变量'))}" style="width:100%;box-sizing:border-box;resize:vertical;min-height:150px;font-family:ui-monospace,SFMono-Regular,monospace;font-size:13px;line-height:1.5;"></textarea>
              <p id="quickAddProviderError" role="alert" style="display:none;color:var(--destructive);font-size:13px;"></p>
            </div>
            <div data-qa-pane="lookup" hidden>
              <input type="search" id="quickAddProviderSearch" class="input" placeholder="${escapeHtml(t('搜索供应商名称或 Base URL...'))}" style="width:100%;box-sizing:border-box;">
              <div id="quickAddProviderList" class="qa-lookup-list"></div>
            </div>
            <div data-qa-pane="preview" hidden>
              <div id="quickAddDuplicates" class="qa-duplicates" hidden></div>
              <div class="qa-form-grid">
                <label class="qa-field qa-span-2"><span>${escapeHtml(t('供应商名称'))}</span><input type="text" id="quickAddName" class="input"></label>
                <label class="qa-field qa-span-2"><span>Base URL</span><input type="text" id="quickAddBaseUrl" class="input" placeholder="https://api.openai.com/v1"></label>
                <label class="qa-field"><span>${escapeHtml(t('API 格式'))}</span><select id="quickAddFormat" class="input"><option value="openai">Chat Completions</option><option value="responses">Responses</option><option value="anthropic">Anthropic Messages</option><option value="gemini">Gemini (generateContent)</option></select></label>
                <label class="qa-field"><span>API Key</span><input type="password" id="quickAddApiKey" class="input" autocomplete="new-password" placeholder="${escapeHtml(t('可留空，保存后稍后补全'))}"></label>
                <label class="qa-field qa-span-2"><span>${escapeHtml(t('模型列表 URL（可选）'))}</span><input type="text" id="quickAddModelsUrl" class="input" placeholder="/v1/models"></label>
                <label class="qa-field qa-span-2"><span>${escapeHtml(t('备注（可选）'))}</span><input type="text" id="quickAddNotes" class="input"></label>
              </div>
              <p id="quickAddPreviewError" role="alert" style="display:none;color:var(--destructive);font-size:13px;"></p>
            </div>
          </div>
        `,
        footer: `
          <button type="button" class="blora-button" data-variant="outline" id="quickAddProviderCancel">${escapeHtml(t('取消'))}</button>
          <button type="button" class="blora-button" data-variant="secondary" id="quickAddProviderBack" hidden>${escapeHtml(t('上一步'))}</button>
          <button type="button" class="blora-button" data-variant="secondary" id="quickAddProviderAdvanced" hidden>${escapeHtml(t('高级编辑'))}</button>
          <button type="button" class="blora-button" data-variant="primary" id="quickAddProviderContinue">${escapeHtml(t('解析并预览'))}</button>
          <button type="button" class="blora-button" data-variant="primary" id="quickAddProviderSave" hidden>${escapeHtml(t('保存并选择模型'))}</button>
        `,
        width: 640
      });
      this._quickAddSystemProviderDialog = modal;
      modal.promise.finally(() => {
        if (this._quickAddSystemProviderDialog === modal) this._quickAddSystemProviderDialog = null;
      });
      const root = modal.element;
      const find = id => root.querySelector(`#${id}`);
      const input = find('quickAddProviderText');
      const errorEl = find('quickAddProviderError');
      const previewErrorEl = find('quickAddPreviewError');
      const cancelBtn = find('quickAddProviderCancel');
      const backBtn = find('quickAddProviderBack');
      const advancedBtn = find('quickAddProviderAdvanced');
      const continueBtn = find('quickAddProviderContinue');
      const saveBtn = find('quickAddProviderSave');
      const duplicatesEl = find('quickAddDuplicates');
      const searchInput = find('quickAddProviderSearch');
      const listEl = find('quickAddProviderList');
      const fields = {
        name: find('quickAddName'),
        base_url: find('quickAddBaseUrl'),
        format: find('quickAddFormat'),
        api_key: find('quickAddApiKey'),
        models_url: find('quickAddModelsUrl'),
        notes: find('quickAddNotes'),
      };
      let busy = false;
      let activeController = null;
      let mode = 'paste';
      let step = 'input';
      let lookupLoaded = false;
      let lookupProviders = [];
      let uncertain = false;
      const setModalLock = (locked) => {
        root.setAttribute('close-on-outside-click', locked ? 'false' : 'true');
        root.setAttribute('close-on-escape', locked ? 'false' : 'true');
      };
      const showError = (message, target = errorEl) => {
        if (!target?.isConnected) {
          if (message) this.showToast(message, 'error');
          return;
        }
        target.textContent = message || '';
        target.style.display = message ? 'block' : 'none';
      };
      const readPreviewValues = () => ({
        name: fields.name.value.trim(),
        base_url: fields.base_url.value.trim(),
        format: fields.format.value,
        api_key: fields.api_key.value.trim(),
        models_url: fields.models_url.value.trim(),
        notes: fields.notes.value.trim(),
      });
      const writePreviewValues = (draft = {}) => {
        fields.name.value = draft.name || '';
        fields.base_url.value = draft.base_url || '';
        fields.format.value = draft.format || 'openai';
        fields.api_key.value = draft.api_key || '';
        fields.models_url.value = draft.models_url || '';
        fields.notes.value = draft.notes || '';
      };
      const setMode = (next) => {
        mode = next;
        root.querySelectorAll('[data-qa-mode]').forEach(btn => {
          const active = btn.dataset.qaMode === next;
          btn.dataset.variant = active ? 'primary' : 'secondary';
          btn.setAttribute('aria-selected', String(active));
        });
        root.querySelectorAll('[data-qa-pane]').forEach(pane => { pane.hidden = pane.dataset.qaPane !== next; });
        if (next === 'manual') {
          writePreviewValues({});
          setStep('preview');
        } else {
          setStep('input');
        }
      };
      const setStep = (next) => {
        step = next;
        root.querySelectorAll('[data-qa-pane]').forEach(pane => {
          pane.hidden = pane.dataset.qaPane !== (next === 'preview' ? 'preview' : mode);
        });
        backBtn.hidden = next !== 'preview';
        advancedBtn.hidden = next !== 'preview';
        continueBtn.hidden = next === 'preview';
        saveBtn.hidden = next !== 'preview';
        if (next === 'input') {
          continueBtn.textContent = mode === 'paste' ? t('解析并预览') : t('下一步');
          continueBtn.disabled = busy;
          saveBtn.disabled = false;
        } else {
          saveBtn.disabled = busy || uncertain;
        }
        showError('', previewErrorEl);
      };
      const renderDuplicates = (duplicates = []) => {
        const items = Array.isArray(duplicates) ? duplicates : [];
        if (!items.length) {
          duplicatesEl.hidden = true;
          duplicatesEl.innerHTML = '';
          return;
        }
        duplicatesEl.hidden = false;
        duplicatesEl.innerHTML = `<strong>${escapeHtml(t('发现已有相同名称或 Base URL 的供应商'))}</strong><div class="qa-duplicate-list">${items.map(item => `
          <div class="qa-duplicate-row">
            <span>${escapeHtml(item.name || item.id)}${item.base_url ? ` · ${escapeHtml(item.base_url)}` : ''}</span>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-qa-edit-existing="${escapeHtml(String(item.id))}">${escapeHtml(t('编辑已有供应商'))}</button>
          </div>`).join('')}</div><p class="qa-hint">${escapeHtml(t('继续保存会创建新供应商，不会覆盖已有配置。'))}</p>`;
      };
      const checkDuplicates = async () => {
        if (!window.ProviderEditorLogic) return;
        try {
          const res = await fetch('/api/admin/providers?page=1&limit=200', { credentials: 'same-origin' });
          if (!res.ok) return;
          const data = await res.json().catch(() => ({}));
          const providers = Array.isArray(data) ? data : (Array.isArray(data.items) ? data.items : []);
          const found = window.ProviderEditorLogic.findDuplicateProviders(readPreviewValues(), providers);
          renderDuplicates(found);
        } catch (_) { /* duplicate hint is best effort */ }
      };
      const showPreview = async (draft, duplicates = []) => {
        writePreviewValues(draft);
        renderDuplicates(duplicates);
        setStep('preview');
        if (!duplicates.length) await checkDuplicates();
      };
      const request = async (url, options = {}) => {
        const method = String(options.method || 'GET').toUpperCase();
        let headers = options.headers || {};
        if (method !== 'GET') {
          headers = typeof this._csrfHeaders === 'function'
            ? await this._csrfHeaders({ 'Content-Type': 'application/json', ...headers })
            : { 'Content-Type': 'application/json', ...headers };
        }
        return fetch(url, { credentials: 'same-origin', ...options, method, headers });
      };
      const renderLookup = (keyword = '') => {
        const kw = String(keyword || '').trim().toLowerCase();
        const items = lookupProviders.filter(p => !kw || String(p.name || '').toLowerCase().includes(kw) || String(p.base_url || '').toLowerCase().includes(kw));
        if (!items.length) {
          listEl.innerHTML = `<p class="qa-hint">${escapeHtml(t('未找到匹配的供应商，可切换手动填写。'))}</p>`;
          return;
        }
        listEl.innerHTML = items.map(p => `<button type="button" class="qa-lookup-item" data-qa-lookup="${escapeHtml(String(p.id))}"><strong>${escapeHtml(p.name || p.id)}</strong><span>${escapeHtml(p.base_url || '')}</span></button>`).join('');
      };
      const loadLookup = async () => {
        if (lookupLoaded) return;
        listEl.innerHTML = `<p class="qa-hint">${escapeHtml(t('加载中...'))}</p>`;
        try {
          const res = await fetch('/api/admin/providers/lookup-index', { credentials: 'same-origin' });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || t('加载失败'));
          lookupProviders = Array.isArray(data.providers) ? data.providers : [];
          lookupLoaded = true;
          renderLookup(searchInput.value);
        } catch (error) {
          listEl.innerHTML = `<p class="qa-hint" style="color:var(--destructive);">${escapeHtml(error.message || t('加载失败'))}</p>`;
        }
      };
      root.addEventListener('blora-before-close', (event) => {
        if (busy) event.preventDefault();
      });
      root.addEventListener('click', (event) => {
        const modeBtn = event.target.closest?.('[data-qa-mode]');
        if (modeBtn && !busy) {
          setMode(modeBtn.dataset.qaMode);
          if (modeBtn.dataset.qaMode === 'lookup') loadLookup();
          return;
        }
        const lookupBtn = event.target.closest?.('[data-qa-lookup]');
        if (lookupBtn && !busy) {
          const provider = lookupProviders.find(p => String(p.id) === lookupBtn.dataset.qaLookup);
          if (provider) showPreview({ name: provider.name, base_url: provider.base_url, format: provider.format || 'openai' });
          return;
        }
        const editExisting = event.target.closest?.('[data-qa-edit-existing]');
        if (editExisting && !busy) {
          const providerId = editExisting.dataset.qaEditExisting;
          modal.close();
          this.openSystemProviderEditor({ providerId });
        }
      });
      fields.name.addEventListener('change', () => { if (step === 'preview') checkDuplicates(); });
      fields.base_url.addEventListener('change', () => { if (step === 'preview') checkDuplicates(); });
      input.focus();
      clipboardPromise.then((pasted) => {
        if (input.isConnected && !input.value && typeof pasted === 'string' && pasted) input.value = pasted;
      });
      cancelBtn.addEventListener('click', () => {
        if (busy && activeController) {
          activeController.abort('cancelled');
          busy = false;
          setModalLock(false);
        }
        modal.close();
      });
      backBtn.addEventListener('click', () => {
        if (busy) return;
        setMode(mode === 'manual' ? 'paste' : mode);
        if (mode === 'manual') setMode('paste');
        else setStep('input');
      });
      searchInput.addEventListener('input', () => renderLookup(searchInput.value));
      const parsePaste = async () => {
        const text = input.value.trim();
        if (!text) {
          showError(t('请粘贴供应商信息'));
          input.focus();
          return;
        }
        showError('');
        busy = true;
        setModalLock(true);
        setButtonLoading(continueBtn, t('解析中...'));
        input.disabled = true;
        cancelBtn.textContent = t('取消并关闭');
        const controller = new AbortController();
        activeController = controller;
        let timedOut = false;
        const timeoutId = setTimeout(() => { timedOut = true; controller.abort(); }, 100000);
        try {
          const response = await request('/api/admin/providers/quick-add', {
            method: 'POST',
            body: JSON.stringify({ text, previewOnly: true }),
            signal: controller.signal
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || `${t('解析失败')}（HTTP ${response.status}）`);
          if (!data.draft) throw new Error(t('解析失败'));
          await showPreview(data.draft, data.duplicates || []);
        } catch (error) {
          if (controller.signal.aborted && !timedOut) return;
          showError(timedOut ? t('解析超时，请稍后重试') : (error.message || t('解析失败')));
        } finally {
          clearTimeout(timeoutId);
          if (activeController === controller) activeController = null;
          if (busy) busy = false;
          setModalLock(false);
          if (continueBtn.isConnected) {
            clearButtonLoading(continueBtn);
            cancelBtn.textContent = t('取消');
            input.disabled = false;
            continueBtn.disabled = false;
          }
        }
      };
      const validatePreview = () => {
        const values = readPreviewValues();
        const errors = [];
        if (!values.name) errors.push(t('请输入供应商名称'));
        if (!values.base_url) errors.push(t('请输入 Base URL'));
        else if (window.ProviderEditorLogic && !window.ProviderEditorLogic.isHttpUrl(values.base_url)) errors.push(t('Base URL 必须是有效的 HTTP(S) 地址'));
        if (errors.length) {
          showError(errors[0], previewErrorEl);
          return null;
        }
        return values;
      };
      const savePreview = async () => {
        if (busy || uncertain) return;
        const values = validatePreview();
        if (!values) return;
        const body = window.ProviderEditorLogic
          ? window.ProviderEditorLogic.buildQuickAddCreateBody(values)
          : { name: values.name, base_url: values.base_url, format: values.format, ...(values.api_key ? { api_key: values.api_key } : {}) };
        showError('', previewErrorEl);
        busy = true;
        setModalLock(true);
        setButtonLoading(saveBtn, t('保存中...'));
        saveBtn.disabled = true;
        advancedBtn.disabled = true;
        backBtn.disabled = true;
        const controller = new AbortController();
        activeController = controller;
        let timedOut = false;
        const timeoutId = setTimeout(() => { timedOut = true; controller.abort(); }, 100000);
        try {
          const response = await request('/api/admin/providers', {
            method: 'POST',
            body: JSON.stringify(body),
            signal: controller.signal
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || `${t('添加失败')}（HTTP ${response.status}）`);
          if (!data.id) throw new Error(t('添加失败'));
          busy = false;
          setModalLock(false);
          modal.close();
          this.showToast(`${data.name || values.name || t('供应商')}${t('已添加到系统')}`, 'success');
          await Promise.allSettled([this.loadModelLibrary?.(), this.loadMyProvidersPage?.(), this.loadMyTeamModels?.()]);
          this.showQuickAddedProviderModels(data.id, data.name);
        } catch (error) {
          if (controller.signal.aborted && !timedOut) return;
          if (timedOut) {
            uncertain = true;
            showError(t('保存结果不确定，请刷新模型库确认后再操作，避免重复创建。'), previewErrorEl);
          } else {
            showError(error.message || t('添加失败'), previewErrorEl);
          }
        } finally {
          clearTimeout(timeoutId);
          if (activeController === controller) activeController = null;
          if (busy) busy = false;
          setModalLock(false);
          if (saveBtn.isConnected) {
            clearButtonLoading(saveBtn);
            saveBtn.disabled = busy || uncertain;
            advancedBtn.disabled = false;
            backBtn.disabled = false;
          }
        }
      };
      continueBtn.addEventListener('click', async () => {
        if (busy || continueBtn.disabled) return;
        if (mode === 'paste') return parsePaste();
        if (mode === 'manual') return showPreview({});
        if (mode === 'lookup') {
          if (!lookupLoaded) await loadLookup();
          return;
        }
      });
      advancedBtn.addEventListener('click', async () => {
        if (busy) return;
        const values = validatePreview();
        if (!values) return;
        modal.close();
        await this.openSystemProviderEditor({
          draft: values,
          onCreated: (providerId, data) => {
            const name = data?.name || values.name;
            this.showToast(`${name}${t('已添加到系统')}`, 'success');
            this.showQuickAddedProviderModels(providerId, name);
          },
        });
      });
      saveBtn.addEventListener('click', savePreview);
      input.addEventListener('keydown', (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
          event.preventDefault();
          continueBtn.click();
        }
      });
      setMode('paste');
    },

    showQuickAddedProviderModels(providerId, providerName) {
      if (!this._canManageSystemProviders()) return;
      return ProviderModelPicker.open({
        providerId,
        providerName,
        addOnly: true,
        showToast: (message, type) => this.showToast(message, type),
        getHeaders: (extra) => typeof this._csrfHeaders === 'function' ? this._csrfHeaders(extra) : Promise.resolve(extra),
        onChanged: () => this.loadModelLibrary(),
        onAddedModels: models => this.showQuickAddedModelsTeams(models),
        onEditProvider: () => this.openSystemProviderEditor({ providerId }),
      });
    },

    async showQuickAddedModelsTeams(addedModels) {
      if (!(this.user?.isAdmin || this.instance?.edition === 'personal' || this.instance?.runtime === 'desktop-local') || this.instance?.edition !== 'team' || this.instance?.capabilities?.teamAdmin === false) return;
      const modelIds = [...new Set(addedModels.map(model => String(model.id)))];
      const modal = Dialog.showModal({
        title: t('添加到 Team'),
        content: `<p style="font-size:13px;overflow-wrap:anywhere;">${escapeHtml(t('选择本次新增模型要添加到的 Team，已有授权将保留。'))}</p>
          <p id="quickAddedTeamsModels" style="font-size:13px;overflow-wrap:anywhere;"></p>
          <div id="quickAddedTeamsStatus" role="status" style="font-size:13px;"></div>
          <div id="quickAddedTeamsList" style="max-height:45vh;overflow:auto;"></div>`,
        footer: `<div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;">
          <button type="button" class="blora-button" data-variant="outline" id="quickAddedTeamsSkip">${escapeHtml(t('跳过'))}</button>
          <button type="button" class="blora-button" data-variant="outline" id="quickAddedTeamsRetry" style="display:none;">${escapeHtml(t('重新获取'))}</button>
          <button type="button" class="blora-button" data-variant="primary" id="quickAddedTeamsSave" disabled>${escapeHtml(t('添加到所选 Team'))}</button></div>`,
        width: 600
      });
      const root = modal.element;
      const find = id => root.querySelector(`#${id}`);
      const list = find('quickAddedTeamsList'), status = find('quickAddedTeamsStatus');
      const save = find('quickAddedTeamsSave'), retry = find('quickAddedTeamsRetry'), skip = find('quickAddedTeamsSkip');
      find('quickAddedTeamsModels').textContent = `${t('本次新增')}: ${addedModels.map(model => model.upstream_model_id).join('、') || t('无')}`;
      let busy = false;
      let saving = false;
      const succeeded = new Set();
      root.addEventListener('blora-before-close', event => { if (saving) event.preventDefault(); });
      const update = () => { save.disabled = busy || saving || !modelIds.length || ![...list.querySelectorAll('blora-checkbox')].some(el => el.checked && !el.disabled); };
      skip.addEventListener('click', () => { if (!saving) modal.close(); });
      list.addEventListener('change', update);
      const load = async () => {
        if (busy) return;
        busy = true; retry.style.display = 'none'; save.disabled = true;
        status.textContent = t('正在获取 Team 列表...'); list.replaceChildren();
        try {
          const res = await fetch('/api/admin/teams', { credentials: 'same-origin' });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || t('获取 Team 列表失败'));
          if (!Array.isArray(data)) throw new Error(t('获取 Team 列表失败'));
          if (!root.isConnected) return;
          const teams = data.filter(team => !team.is_personal);
          status.textContent = teams.length ? '' : t('暂无可管理的 Team，可跳过此步骤');
          for (const team of teams) {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 0;overflow-wrap:anywhere;';
            const checkbox = document.createElement('blora-checkbox'); checkbox.setAttribute('value', String(team.id)); checkbox.setAttribute('label', team.name);
            const result = document.createElement('span'); result.dataset.teamResult = ''; result.setAttribute('role', 'status'); result.style.cssText = 'font-size:12px;min-width:0;width:100%;padding-left:24px;box-sizing:border-box;';
            row.append(checkbox, result); list.append(row);
          }
        } catch (error) { status.textContent = error.message; retry.style.display = ''; }
        finally { busy = false; update(); }
      };
      retry.addEventListener('click', load);
      save.addEventListener('click', async () => {
        if (busy || save.disabled) return;
        const targets = [...list.querySelectorAll('blora-checkbox')].filter(el => el.checked && !succeeded.has(el.getAttribute('value')));
        busy = true; saving = true; skip.disabled = true; setButtonLoading(save, t('添加中...'));
        list.querySelectorAll('blora-checkbox').forEach(el => { el.disabled = true; });
        let failed = 0;
        for (const checkbox of targets) {
          const result = checkbox.parentElement.querySelector('[data-team-result]'); result.textContent = t('添加中...');
          try {
            const res = await fetch(`/api/admin/teams/${encodeURIComponent(checkbox.getAttribute('value'))}/models/batch`, {
              method: 'POST', credentials: 'same-origin', headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ enabled: true, modelIds })
            });
            const data = await res.json();
            if (!res.ok || data.success !== true) throw new Error(data.error || t('添加失败'));
            if (!Array.isArray(data.modelIds) || modelIds.some(id => !data.modelIds.includes(id))) throw new Error(t('部分模型未获授权，请重试'));
            succeeded.add(checkbox.getAttribute('value')); result.textContent = t('已添加');
          } catch (error) { failed++; result.textContent = `${t('添加失败')}: ${error.message}`; }
        }
        busy = false; saving = false; skip.disabled = false;
        list.querySelectorAll('blora-checkbox').forEach(el => { el.disabled = succeeded.has(el.getAttribute('value')); });
        clearButtonLoading(save, failed ? t('重试失败的 Team') : t('添加到所选 Team'));
        skip.textContent = failed ? t('跳过其余 Team') : t('完成');
        status.textContent = failed ? t('部分 Team 添加失败，可重试失败项或跳过') : t('所选 Team 已添加成功');
        update();
      });
      if (modelIds.length) await load();
      else status.textContent = t('本次没有新增模型，可跳过此步骤');
    },

    // 供应商管理 - 向导式添加
    async showAddProviderModal() {
      this._selectedProvider = null;
      document.getElementById('addProviderError').style.display = 'none';
      document.getElementById('providerApiKey').value = '';
      document.getElementById('providerBaseUrl').value = '';
      document.getElementById('providerFormat').value = 'openai';
      document.getElementById('providerSearchInput').value = '';

      // 显示第一步
      this.showProviderStep(1);
      this.showModal('addProviderModal');

      // 加载供应商列表
      await this.loadProvidersIndex();
    },

    async loadProvidersIndex() {
      const container = document.getElementById('providerListContainer');
      setHTML(container, pageLoadingHtml(t('加载中...'), { compact: true }));

      try {
        const res = await fetch('/api/user/providers/lookup-index');
        if (!res.ok) throw new Error(t('加载失败'));
        this._providersIndex = await res.json();
        this.renderProviderList(this._providersIndex);
      } catch (error) {
        this._providersIndex = [];
        this.renderProviderList([]);
        container.insertAdjacentHTML('afterbegin', '<p class="text-muted">' + t('供应商目录暂不可用，可手动填写。') + '</p>');
      }
    },

    renderProviderList(providers) {
      const container = document.getElementById('providerListContainer');
      setHTML(container, `
        <div class="provider-list-item custom" onclick="app.selectProvider('custom')">
          <span class="provider-list-name">${t('列表中没有我想要添加的供应商')}</span>
          <span class="provider-list-url">${t('手动填写 →')}</span>
        </div>
        ${providers.map(p => `
          <div class="provider-list-item" onclick="app.selectProvider('${this._jsString(p.id)}')">
            <span class="provider-list-name">${escapeHtml(p.name)}</span>
            <span class="provider-list-url">${escapeHtml(p.base_url)}</span>
          </div>
        `).join('')}
      `);
    },

    filterProviderList(keyword) {
      if (!keyword) {
        this.renderProviderList(this._providersIndex);
        return;
      }
      const kw = keyword.toLowerCase();
      const filtered = this._providersIndex.filter(p =>
        p.name.toLowerCase().includes(kw) || p.id.toLowerCase().includes(kw)
      );
      this.renderProviderList(filtered);
    },

    showProviderStep(step) {
      document.getElementById('providerStep1').style.display = step === 1 ? 'block' : 'none';
      document.getElementById('providerStep2').style.display = step === 2 ? 'block' : 'none';
      document.getElementById('addProviderError').style.display = 'none';
      document.getElementById('addProviderSteps')?.setAttribute('current', String(step - 1));
      const f1 = document.getElementById('providerFooterStep1');
      const f2 = document.getElementById('providerFooterStep2');
      if (f1) f1.hidden = step !== 1;
      if (f2) f2.hidden = step !== 2;
      const next = document.getElementById('providerNextBtn');
      if (next) next.disabled = !this._selectedProvider;
    },

    selectProvider(providerId) {
      this._selectedProvider = providerId;
      const displayEl = document.getElementById('selectedProviderDisplay');
      const customFields = document.getElementById('customProviderFields');

      if (providerId === 'custom') {
        displayEl.textContent = t('自定义供应商');
        customFields.style.display = 'block';
        document.getElementById('providerBaseUrl').value = '';
        document.getElementById('providerFormat').value = 'openai';
      } else {
        const provider = this._providersIndex.find(p => p.id === providerId);
        if (provider) {
          displayEl.textContent = `${provider.name} (${provider.base_url})`;
        }
        customFields.style.display = 'none';
      }

      this.showProviderStep(2);
      document.getElementById('providerApiKey').focus();
    },

    async saveProvider() {
      const errorEl = document.getElementById('addProviderError');
      errorEl.style.display = 'none';

      const providerId = this._selectedProvider;
      const apiKey = document.getElementById('providerApiKey').value.trim();

      let name, baseUrl, format;
      if (providerId === 'custom') {
        name = t('自定义供应商');
        baseUrl = document.getElementById('providerBaseUrl').value.trim();
        format = document.getElementById('providerFormat').value;
        if (!baseUrl) {
          errorEl.textContent = t('请输入 Base URL');
          errorEl.style.display = 'block';
          return;
        }
      } else {
        const provider = this._providersIndex.find(p => p.id === providerId);
        if (!provider) {
          errorEl.textContent = t('请选择供应商');
          errorEl.style.display = 'block';
          return;
        }
        name = provider.name;
        baseUrl = provider.base_url;
        // 推断格式
        format = providerId.includes('anthropic') ? 'anthropic' : 'openai';
      }

      try {
        const saveBtn = document.querySelector('#providerStep2 .btn-primary');
        setButtonLoading(saveBtn, t('添加中...'));

        const billingKindEl = document.getElementById('addProviderBillingKind');
        const body = { name, base_url: baseUrl, format, billing_kind: billingKindEl ? billingKindEl.value : '' };
        if (apiKey) body.api_key = apiKey;
        const res = await fetch('/api/user/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

        const data = await res.json();
        if (!res.ok) {
          errorEl.textContent = data.error || t('保存失败');
          errorEl.style.display = 'block';
          clearButtonLoading(saveBtn, t('添加'));
          return;
        }

        this.closeModals();
        this.showToast(`${name}${t('已添加')}`, 'success');
        await this.loadModelLibrary();
      } catch (e) {
        errorEl.textContent = t('网络错误，请重试');
        errorEl.style.display = 'block';
        const saveBtn = document.querySelector('#providerStep2 .btn-primary');
        clearButtonLoading(saveBtn, t('添加'));
      }
    },

    async showAddModelModal() {
      this._editingModelId = null;
      // 如果从"我的模型"页面调用，保存后刷新该页面
      if (this.currentPage === 'myTeamModels') {
        this._onEditModelCallback = async () => { await this.loadMyTeamModels(); };
      }
      document.getElementById('addEditModelTitle').textContent = t('添加模型');
      document.getElementById('confirmAddEditModel').textContent = t('添加');
      document.getElementById('addEditModelError').style.display = 'none';
      document.getElementById('editModelId').value = '';
      document.getElementById('modelFormId').value = '';
      document.getElementById('modelFormUpstreamId').value = '';
      document.getElementById('modelFormUpstreamId').disabled = false;
      document.getElementById('modelFormAlias').value = '';
      document.getElementById('modelFormDescription').value = '';
      document.getElementById('modelFormSeries').value = '';
      document.getElementById('modelFormInputPrice').value = '0.01';
      document.getElementById('modelFormOutputPrice').value = '0.01';
      document.getElementById('modelFormCachedPrice').value = '0';
      document.getElementById('modelFormRefInputPrice').value = '0';
      document.getElementById('modelFormRefOutputPrice').value = '0';
      document.getElementById('modelFormRateLimitRpm').value = '0';
      document.getElementById('modelFormRateLimitTpm').value = '0';
      document.getElementById('modelFormEnabled').value = 'true';

      // 加载供应商列表
      const providers = await this.loadProviders();
      const select = document.getElementById('modelFormProvider');
      setHTML(select, '<blora-option value="">' + t('请选择供应商') + '</blora-option>' +
        providers.map(p => `<blora-option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</blora-option>`).join(''));
      // page2-step2d：编辑「我的模型」会禁用这个下拉，这里恢复
      select.disabled = false;
      select.value = '';

      // 加载模型选项（用于思考模式路由）
      await this.loadModelOptions();

      this.showModal('addEditModelModal');
    },

    async showEditModelModal(modelId) {
      this._editingModelId = modelId;
      document.getElementById('addEditModelTitle').textContent = t('编辑模型');
      document.getElementById('confirmAddEditModel').textContent = t('保存');
      document.getElementById('addEditModelError').style.display = 'none';

      // 加载供应商列表
      const providers = await this.loadProviders();
      const select = document.getElementById('modelFormProvider');
      setHTML(select, '<blora-option value="">' + t('请选择供应商') + '</blora-option>' +
        providers.map(p => `<blora-option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</blora-option>`).join(''));
      // page2-step2d：编辑「我的模型」会禁用这个下拉，这里恢复
      select.disabled = false;

      // 加载模型选项（用于思考模式路由）
      await this.loadModelOptions();

      // 从模型库数据中获取模型信息（按需加载场景下，模型仅在所属供应商已展开加载时存在于内存）
      let modelData = null;
      if (this._libraryData && this._libraryData.teams) {
        for (const team of this._libraryData.teams) {
          if (!team.providers) continue;
          for (const provider of team.providers) {
            const found = (provider.models || []).find(m => m.model_id === modelId);
            if (found) {
              modelData = { ...found, provider_id: provider.provider_id };
              break;
            }
          }
          if (modelData) break;
        }
      }

      // 若模型明细尚未加载（供应商未展开），从后端单独获取该模型信息
      if (!modelData) {
        try {
          const res = await fetch(`/api/user/models/${encodeURIComponent(modelId)}/info`);
          if (res.ok) {
            modelData = await res.json();
          }
        } catch (e) { /* 忽略，下面按未找到处理 */ }
      }

      if (!modelData) {
        document.getElementById('addEditModelError').textContent = t('未找到模型信息');
        document.getElementById('addEditModelError').style.display = 'block';
        return;
      }

      document.getElementById('editModelId').value = modelId;
      document.getElementById('modelFormProvider').value = modelData.provider_id || '';
      document.getElementById('modelFormId').value = modelId;
      document.getElementById('modelFormUpstreamId').value = modelData.upstream_model_id || '';
      document.getElementById('modelFormUpstreamId').disabled = false;
      document.getElementById('modelFormAlias').value = modelData.alias || '';
      document.getElementById('modelFormDescription').value = modelData.description || '';
      document.getElementById('modelFormSeries').value = modelData.series || '';
      document.getElementById('modelFormInputPrice').value = modelData.input_price_per_1k_tokens || 0;
      document.getElementById('modelFormOutputPrice').value = modelData.output_price_per_1k_tokens || 0;
      document.getElementById('modelFormCachedPrice').value = modelData.cached_output_price_per_1k_tokens || 0;
      document.getElementById('modelFormRefInputPrice').value = modelData.reference_input_price_per_1k_tokens || 0;
      document.getElementById('modelFormRefOutputPrice').value = modelData.reference_output_price_per_1k_tokens || 0;
      document.getElementById('modelFormThinkingModel').value = modelData.thinking_model_id || '';
      document.getElementById('modelFormNonThinkingModel').value = modelData.non_thinking_model_id || '';
      document.getElementById('modelFormRateLimitRpm').value = modelData.rate_limit_rpm || 0;
      document.getElementById('modelFormRateLimitTpm').value = modelData.rate_limit_tpm || 0;
      document.getElementById('modelFormEnabled').value = (modelData.enabled !== false).toString();

      this.showModal('addEditModelModal');
    },

    async submitAddEditModel() {
      const errorEl = document.getElementById('addEditModelError');
      errorEl.style.display = 'none';

      const isEdit = !!this._editingModelId;
      const provider = document.getElementById('modelFormProvider').value;
      const upstreamModelId = document.getElementById('modelFormUpstreamId').value.trim();
      const alias = document.getElementById('modelFormAlias').value.trim();
      const description = document.getElementById('modelFormDescription').value.trim();
      const series = document.getElementById('modelFormSeries').value.trim();
      const inputPrice = parseFloat(document.getElementById('modelFormInputPrice').value) || 0;
      const outputPrice = parseFloat(document.getElementById('modelFormOutputPrice').value) || 0;
      const cachedPrice = parseFloat(document.getElementById('modelFormCachedPrice').value) || 0;
      const refInputPrice = parseFloat(document.getElementById('modelFormRefInputPrice').value) || 0;
      const refOutputPrice = parseFloat(document.getElementById('modelFormRefOutputPrice').value) || 0;
      const thinkingModel = document.getElementById('modelFormThinkingModel').value;
      const nonThinkingModel = document.getElementById('modelFormNonThinkingModel').value;
      const rateLimitRpm = parseInt(document.getElementById('modelFormRateLimitRpm').value) || 0;
      const rateLimitTpm = parseInt(document.getElementById('modelFormRateLimitTpm').value) || 0;
      const enabled = document.getElementById('modelFormEnabled').value === 'true';

      if (!provider) {
        errorEl.textContent = t('请选择供应商');
        errorEl.style.display = 'block';
        return;
      }
      if (!upstreamModelId) {
        errorEl.textContent = t('请填写上游模型ID');
        errorEl.style.display = 'block';
        return;
      }

      const body = {
        provider,
        upstream_model_id: upstreamModelId,
        alias,
        description,
        series,
        input_price_per_1k_tokens: inputPrice,
        output_price_per_1k_tokens: outputPrice,
        cached_output_price_per_1k_tokens: cachedPrice,
        reference_input_price_per_1k_tokens: refInputPrice,
        reference_output_price_per_1k_tokens: refOutputPrice,
        thinking_model_id: thinkingModel,
        non_thinking_model_id: nonThinkingModel,
        rate_limit_rpm: rateLimitRpm,
        rate_limit_tpm: rateLimitTpm,
        enabled
      };

      // 编辑模式下传递模型ID
      if (isEdit) {
        body.id = this._editingModelId;
      }

      try {
        const url = isEdit ? `/api/user/models/${this._editingModelId}` : '/api/user/models';
        const method = isEdit ? 'PUT' : 'POST';
        const res = await fetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await res.json();
        if (!res.ok) {
          errorEl.textContent = data.error || t('操作失败');
          errorEl.style.display = 'block';
          return;
        }

        this.closeModals();
        this.showToast(isEdit ? t('模型已更新') : t('模型已添加'), 'success');
        // 如果有回调（如从"我的模型"页面调用），执行回调
        if (this._onEditModelCallback) {
          await this._onEditModelCallback();
          this._onEditModelCallback = null;
        } else {
          await this.loadModelLibrary();
        }
      } catch (e) {
        errorEl.textContent = t('网络错误，请重试');
        errorEl.style.display = 'block';
      }
    },

    async deleteUserModel(modelId) {
      if (!await confirm(t('确定要删除此模型吗？此操作不可撤销。'))) return;

      try {
        const res = await fetch(`/api/user/models/${modelId}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || t('删除失败'));
          return;
        }
        this.showToast(t('模型已删除'), 'success');
        await this.loadModelLibrary();
      } catch (e) {
        alert(t('网络错误，请重试'));
      }
    },

    async publishModel(modelId) {
      if (!await confirm(t('发布模型到默认 Team 后，您将失去对此模型的管理权限。确定要发布吗？'))) return;

      try {
        const res = await fetch(`/api/user/models/${modelId}/publish`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || t('发布失败'));
          return;
        }
        this.showToast(t('模型已发布到默认 Team'), 'success');
        await this.loadModelLibrary();
      } catch (e) {
        alert(t('网络错误，请重试'));
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
