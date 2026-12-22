// public/js/app/my-upstream.js — 40 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadMyProvidersPage() {
      setBloraState('myProvidersTable', 'loading');
      try {
        const res = await fetch('/api/user/my-providers');
        if (!res.ok) {
          setBloraState('myProvidersTable', 'error');
          const container = document.getElementById('myProvidersTable');
          setHTML(container, `<div class="blora-table-empty blora-empty" role="status"><div class="blora-empty__title">${t('供应商列表加载失败')}</div><div class="blora-empty__desc">${t('请检查网络后重试')}</div><button type="button" class="blora-button" data-variant="secondary" onclick="app.loadMyProvidersPage()">${t('重试')}</button></div>`);
          return;
        }
        const providers = await res.json();
        const container = document.getElementById('myProvidersTable');
        if (!Array.isArray(providers)) {
          setBloraState('myProvidersTable', 'error');
          return;
        }
        this._myProviders = providers;
        this.renderMyProviderStats(providers);
        if (!providers.length) {
          setBloraState('myProvidersTable', 'empty');
          setHTML(container, this._upTableEmpty(t('暂无供应商'), t('点击上方「添加供应商」开始')));
          window.FluentIcons?.mount(container);
          return;
        }

        setBloraState('myProvidersTable', 'success');
        setHTML(container, `
          <div class="blora-table-wrap">
          <table class="blora-table">
            <thead>
              <tr>
                <th class="blora-table-select-col"><label class="blora-table-check"><input type="checkbox" aria-label="${t('全选')}" onchange="app.toggleSelectAllProviders(this.checked)"></label></th>
                <th>${t('名称')}</th>
                <th>Base URL</th>
                <th>${t('格式')}</th>
                <th>${t('状态')}</th>
                <th>${t('延迟')}</th>
                <th>${t('模型数')}</th>
                <th data-blora-fixed="right">${t('操作')}</th>
              </tr>
            </thead>
            <tbody>
              ${providers.map(p => `
                <tr data-provider-id="${escapeHtml(p.id)}" data-provider-enabled="${p.enabled === false ? 'false' : 'true'}" data-provider-format="${escapeHtml(String(p.format || '').toLowerCase())}" data-ping-status="${p.last_ping ? (p.last_ping.ok ? 'ok' : 'fail') : 'untested'}">
                  <td class="blora-table-select-col"><label class="blora-table-check"><input type="checkbox" class="provider-checkbox" value="${escapeHtml(p.id)}" aria-label="${escapeHtml(p.name)}" onchange="app.updateBatchButtons()"></label></td>
                  <td>
                    <div class="up-cell-title">${escapeHtml(p.name)}</div>
                    <div class="up-cell-sub up-mono">${escapeHtml(p.id)}</div>
                  </td>
                  <td><div class="up-cell-url" title="${escapeHtml(p.base_url)}">${escapeHtml(p.base_url)}</div></td>
                  <td>${escapeHtml(formatDisplayName(p.format))}</td>
                  <td>${p.enabled === false ? `<span class="blora-tag" data-variant="neutral">${t('禁用')}</span>` : `<span class="blora-tag" data-variant="success">${t('启用')}</span>`}</td>
                  <td><div id="user-ping-page-${escapeHtml(String(p.id))}" class="up-cell-sub">—</div></td>
                  <td>
                    <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.showManageModelsModal('${this._jsString(p.id)}')"><span data-fluent-icon="list-16-regular" data-fluent-size="16" aria-hidden="true"></span>${Number(p.model_count || 0)} ${t('个模型')}</button>
                  </td>
                  <td data-blora-fixed="right">
                    <div class="up-row-actions">
                      ${this._upIconAction('data-line-16-regular', t('检测连通性'), `app.pingUserProvider('${this._jsString(p.id)}')`)}
                      ${this._upIconAction('arrow-sync-16-regular', t('同步模型'), `app.refreshProviderModels('${this._jsString(p.id)}')`)}
                      ${this._upIconAction('edit-16-regular', t('编辑'), `app.editMyProvider('${this._jsString(p.id)}')`)}
                      ${this._upIconAction('delete-16-regular', t('删除'), `app.deleteMyProvider('${this._jsString(p.id)}')`)}
                    </div>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
          <div id="myProvidersNoMatch" class="blora-table-empty blora-empty" role="status" hidden><div class="blora-empty__title">${t('没有符合条件的供应商')}</div></div>
          </div>
        `);
        window.FluentIcons?.mount(container);
        this._ensureMyProvidersFilterBar?.();
        this.filterMyProviders();
        this.updateBatchButtons();
      } catch (error) {
        setBloraState('myProvidersTable', 'error');
        console.error(t('加载供应商页面失败:'), error);
        setHTML(document.getElementById('myProvidersTable'), `<div class="blora-table-empty blora-empty" role="status"><div class="blora-empty__title">${t('供应商列表加载失败')}</div><div class="blora-empty__desc">${t('请检查网络后重试')}</div><button type="button" class="blora-button" data-variant="secondary" onclick="app.loadMyProvidersPage()">${t('重试')}</button></div>`);
      }
    },

    toggleSelectAllProviders(checked) {
      document.querySelectorAll('#myProvidersTable tbody tr').forEach(row => {
        if (row.hidden) return;
        const cb = row.querySelector('.provider-checkbox');
        if (cb) cb.checked = checked;
      });
      this.updateBatchButtons();
    },

    updateBatchButtons() {
      const checked = document.querySelectorAll('.provider-checkbox:checked');
      this._syncMyUpstreamBulk('Providers', checked.length);
    },

    // page2-step3：有选中行时，整行工具栏换成 blora-table-bulk
    _syncMyUpstreamBulk(which, count) {
      const toolbar = document.getElementById(`myUpstream${which}Toolbar`);
      const bulk = document.getElementById(`myUpstream${which}Bulk`);
      const countEl = document.getElementById(which === 'Providers' ? 'myProvidersBulkCount' : 'myTeamModelsBulkCount');
      if (countEl) countEl.textContent = `${t('已选')} ${count} ${t('项')}`;
      // 两者叠在同一个 grid 格子里，用 visibility 切换，行高取较高者，表格不跳
      if (bulk) { bulk.toggleAttribute('data-up-off', count === 0); bulk.inert = count === 0; }
      if (toolbar) { toolbar.toggleAttribute('data-up-off', count > 0); toolbar.inert = count > 0; }
    },

    clearMyUpstreamSelection() {
      document.querySelectorAll('#myUpstreamPage .provider-checkbox, #myUpstreamPage .my-team-model-checkbox, #myUpstreamPage .models-table thead input[type="checkbox"]').forEach(cb => { cb.checked = false; });
      this._syncMyUpstreamBulk('Providers', 0);
      this._syncMyUpstreamBulk('Models', 0);
    },

    _ensureMyProvidersFilterBar() {
      if (this._myProvidersFilterBar) return this._myProvidersFilterBar;
      const host = document.getElementById('myUpstreamProvidersFilterHost');
      if (!host || typeof window.PageFilterBar !== 'function') return null;
      const bar = new window.PageFilterBar({
        container: host,
        t: (k) => t(k),
        sticky: false,
        compact: true,
        searchLabel: '搜索供应商',
        searchPlaceholder: '搜索名称、Base URL 或格式',
        defaults: { q: '', status: '', format: '', ping: '' },
        labels: { status: '状态', format: '协议格式', ping: '连通性' },
        quickChips: [
          { id: 'up-en', key: 'status', value: 'enabled', label: '已启用', groupLabel: '状态' },
          { id: 'up-dis', key: 'status', value: 'disabled', label: '已禁用', groupLabel: '状态' },
          { id: 'up-ok', key: 'ping', value: 'ok', label: '连通性正常', groupLabel: '连通性' },
          { id: 'up-fail', key: 'ping', value: 'fail', label: '连通性异常', groupLabel: '连通性' }
        ],
        advancedFields: [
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
            key: 'status',
            label: '启用状态',
            allLabel: '全部状态',
            options: [{ value: 'enabled', label: '已启用' }, { value: 'disabled', label: '已禁用' }]
          }
        ],
        primaryExtraHtml: `
          <div style="display:flex;gap:6px;align-items:center;">
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.pingAllUserProviders()"><span data-fluent-icon="pulse-20-regular" data-fluent-size="16" aria-hidden="true"></span><span>${t('检测本页')}</span></button>
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.showAddProviderModal()"><span data-fluent-icon="add-16-regular" data-fluent-size="16" aria-hidden="true"></span><span>${t('添加供应商')}</span></button>
          </div>`,
        onChange: () => this.filterMyProviders()
      });
      bar.mount();
      this._myProvidersFilterBar = bar;
      return bar;
    },

    filterMyProviders(keyword) {
      const state = this._myProvidersFilterBar?.getState?.() || {};
      const kw = String(keyword !== undefined ? keyword : (state.q || '')).trim().toLowerCase();
      const status = state.status || '';
      const format = (state.format || '').toLowerCase();
      const ping = state.ping || '';
      const rows = document.querySelectorAll('#myProvidersTable tbody tr');
      rows.forEach(row => {
        const disabled = row.dataset.providerEnabled === 'false';
        const rowFmt = (row.dataset.providerFormat || '').toLowerCase();
        const rowPing = row.dataset.pingStatus || 'untested';
        row.hidden = (kw !== '' && !row.textContent.toLowerCase().includes(kw)) ||
          (status === 'enabled' && disabled) ||
          (status === 'disabled' && !disabled) ||
          (format !== '' && rowFmt !== format) ||
          (ping !== '' && rowPing !== ping);
      });
      const visibleCount = [...rows].filter(row => !row.hidden).length;
      const empty = document.getElementById('myProvidersNoMatch');
      if (empty) empty.hidden = visibleCount > 0 || rows.length === 0;
      const filtering = !!(kw || status || format || ping);
      this._myProvidersFilterBar?.setResultCount(filtering ? `${visibleCount} / ${rows.length} ${t('个供应商')}` : '');
    },

    renderMyProviderStats(providers = this._myProviders || []) {
      const stats = document.getElementById('myProviderStats');
      if (!stats) return;
      const total = Array.isArray(providers) ? providers.length : 0;
      const enabled = (providers || []).filter(provider => provider.enabled !== false).length;
      const models = (providers || []).reduce((sum, provider) => sum + Number(provider.model_count || 0), 0);
      const tested = (providers || []).filter(provider => provider.last_ping?.ok).length;
      stats.innerHTML = `<div class="up-provider-stat"><strong>${total}</strong><span>${t('我的供应商')}</span></div><div class="up-provider-stat"><strong>${enabled}</strong><span>${t('已启用')}</span></div><div class="up-provider-stat"><strong>${models}</strong><span>${t('已配置模型')}</span></div><div class="up-provider-stat"><strong>${tested}/${total}</strong><span>${t('连通性已测')}</span></div>`;
    },

    async pingAllUserProviders() {
      const providers = (this._myProviders || []).filter(provider => provider.enabled !== false);
      if (!providers.length) return this.showToast(t('暂无可检测的已启用供应商'), 'info');
      this.showToast(`${t('正在检测')}${providers.length}${t('个供应商…')}`, 'info');
      await Promise.allSettled(providers.map(provider => this.pingUserProvider(provider.id)));
      const reachable = providers.filter(provider => provider.last_ping?.ok).length;
      this.showToast(`${t('检测完成：')}${reachable}/${providers.length}${t('个供应商可连接')}`, reachable === providers.length ? 'success' : 'error');
    },

    async batchRefreshProviders() {
      const ids = [...document.querySelectorAll('.provider-checkbox:checked')].map(cb => cb.value);
      if (!ids.length || !await confirm(`${t('确定同步选中的')}${ids.length}${t('个供应商的模型吗？')}`)) return;
      let succeeded = 0;
      for (const id of ids) {
        try {
          const response = await fetch(`/api/user/providers/${encodeURIComponent(id)}/refresh-models`, { method: 'POST' });
          if (response.ok) succeeded++;
        } catch (_) { /* 汇总展示部分失败 */ }
      }
      this.showToast(`${t('已同步')}${succeeded}/${ids.length}${t('个供应商')}`, succeeded === ids.length ? 'success' : 'error');
      await Promise.all([this.loadMyProvidersPage(), this.loadMyTeamModels(), this.loadModelLibrary()]);
    },

    _bindMyUpstreamControls() {
      if (this._myUpstreamControlsBound) return;
      const tabs = document.getElementById('myUpstreamTabs');
      const providerSearch = document.getElementById('myProvidersSearch');
      const modelSearch = document.getElementById('myTeamModelsSearch');
      if (!tabs) return;
      this._myUpstreamControlsBound = true;
      tabs.addEventListener('blora-change', (e) => {
        const value = e.detail?.value || tabs.getAttribute('value');
        if (value && value !== this._myUpstreamTab) this.switchMyUpstreamTab(value);
      });
      this._ensureMyProvidersFilterBar?.();
      this._ensureMyTeamModelsFilterBar?.();
      window.FluentIcons?.mount(document.getElementById('myUpstreamPage'));
    },

    async batchDeleteProviders() {
      const checked = document.querySelectorAll('.provider-checkbox:checked');
      const ids = Array.from(checked).map(cb => cb.value);

      if (!ids.length) return;
      if (!await confirm(`${t('确定要删除选中的')}${ids.length}${t('个供应商吗？关联的模型也会被删除。')}`)) return;

      let successCount = 0;
      for (const id of ids) {
        try {
          const res = await fetch(`/api/user/providers/${id}`, { method: 'DELETE' });
          if (res.ok) successCount++;
        } catch (e) {
          console.error(`${t('删除供应商')}${id}${t('失败:')}`, e);
        }
      }

      this.showToast(`${t('已删除')}${successCount}${t('个供应商')}`, 'success');
      await this.loadMyProvidersPage();
    },

    toggleMyProviders() {
      // 模型库页内嵌区块已移除，保留方法避免旧调用报错
      this.navigateTo('myUpstream');
    },

    async loadMyUpstreamPage() {
      if (this.instance?.edition === 'personal' || this.instance?.runtime === 'desktop-local') {
        const page = document.getElementById('myUpstreamPage');
        page.classList.add('unified-provider-page');
        let frame = document.getElementById('unifiedProviderManager');
        if (!frame) {
          frame = document.createElement('iframe');
          frame.id = 'unifiedProviderManager';
          frame.title = t('供应商管理');
          frame.src = '/admin?providerManager=1#adminProviders';
          page.appendChild(frame);
        }
        return;
      }
      const tab = this._pendingUpstreamTab || this._myUpstreamTab || 'providers';
      this._pendingUpstreamTab = null;
      this.switchMyUpstreamTab(tab, { skipLoad: true });
      if (tab === 'models') {
        await this.loadMyTeamModels();
      } else {
        await this.loadMyProvidersPage();
      }
    },

    switchMyUpstreamTab(tab, options = {}) {
      const next = tab === 'models' ? 'models' : 'providers';
      this._myUpstreamTab = next;

      this._bindMyUpstreamControls();
      const tabs = document.getElementById('myUpstreamTabs');
      if (tabs && tabs.getAttribute('value') !== next) tabs.setAttribute('value', next);

      // 切换页签时清空搜索和选择
      ['myProvidersSearch', 'myTeamModelsSearch'].forEach(id => {
        const el = document.getElementById(id);
        if (el && el.value) el.value = '';
      });
      this.filterMyProviders('');
      if (Array.isArray(this._myTeamModels)) this._myTeamModelsFiltered = this._myTeamModels;
      this.clearMyUpstreamSelection();

      // 页签切换同步到 URL hash，便于刷新/分享
      if (!options.skipHash && this.currentPage === 'myUpstream') {
        this._ignoreHashChange = true;
        this._writeConsoleHash('myUpstream', { upstreamTab: next });
        queueMicrotask(() => { this._ignoreHashChange = false; });
      }

      if (!options.skipLoad && this.currentPage === 'myUpstream') {
        if (next === 'models') this.loadMyTeamModels();
        else this.loadMyProvidersPage();
      }
    },

    async editMyProvider(providerId) {
      try {
        // 获取供应商信息
        const res = await fetch('/api/user/my-providers');
        if (!res.ok) return;
        const providers = await res.json();
        const provider = providers.find(p => p.id === providerId);
        if (!provider) {
          alert(t('未找到供应商信息'));
          return;
        }

        // 填充编辑表单
        document.getElementById('editProviderId').value = provider.id;
        document.getElementById('editProviderName').value = provider.name || '';
        document.getElementById('editProviderBaseUrl').value = provider.base_url || '';
        document.getElementById('editProviderNotes').value = provider.notes || '';
        document.getElementById('editProviderEnabled').checked = provider.enabled !== false;
        document.getElementById('editProviderApiKey').value = '';
        document.getElementById('editProviderFormat').value = provider.format || 'openai';
        document.getElementById('editProviderModelsUrl').value = provider.models_url || '';
        document.getElementById('editProviderBillingRatesUrl').value = provider.billing_rates_url || '';
        document.getElementById('editProviderTestUserAgent').value = provider.test_user_agent || '';
        document.getElementById('editProviderForwardHeaders').checked = provider.forward_headers !== false;
        const billingKindEl = document.getElementById('editProviderBillingKind');
        if (billingKindEl) billingKindEl.value = provider.billing_kind || '';
        this.setEditProviderPage(0);
        this._editProviderEndpoints = (Array.isArray(provider.endpoints) ? provider.endpoints : [])
          .map(e => {
            const raw = String(e?.format || '').toLowerCase();
            return {
              url: String(e?.url || ''),
              format: /^[a-z][a-z0-9_-]{1,31}$/.test(raw) ? raw : 'openai',
              enabled: e?.enabled !== false,
              label: String(e?.label || ''),
            };
          });
        await this._loadPluginProviderFormats();
        const formatSelect = document.getElementById('editProviderFormat');
        if (formatSelect && provider.format) formatSelect.value = provider.format;
        this.renderEditProviderEndpoints();
        document.getElementById('editProviderError').style.display = 'none';

        this.showModal('editProviderModal');
      } catch (error) {
        console.error(t('获取供应商信息失败:'), error);
        alert(t('获取供应商信息失败'));
      }
    },

    setEditProviderPage(page = 0) {
      const root = document.getElementById('editProviderModal');
      if (!root) return;
      const index = Math.max(0, Math.min(3, Number(page) || 0));
      root.querySelectorAll('[data-edit-provider-panel]').forEach(panel => { panel.hidden = Number(panel.dataset.editProviderPanel) !== index; });
      root.querySelectorAll('[data-edit-provider-page]').forEach(button => {
        const active = Number(button.dataset.editProviderPage) === index;
        button.setAttribute('aria-current', active ? 'page' : 'false');
        button.dataset.variant = active ? 'primary' : 'ghost';
      });
      const body = root.querySelector('.edit-provider-body');
      if (body) body.scrollTop = 0;
    },

    async updateProvider() {
      const errorEl = document.getElementById('editProviderError');
      errorEl.style.display = 'none';

      const providerId = document.getElementById('editProviderId').value;
      const name = document.getElementById('editProviderName').value.trim();
      const baseUrl = document.getElementById('editProviderBaseUrl').value.trim();
      const apiKey = document.getElementById('editProviderApiKey').value.trim();
      const format = document.getElementById('editProviderFormat').value;
      const notes = document.getElementById('editProviderNotes').value.trim();
      const enabled = document.getElementById('editProviderEnabled').checked;
      const models_url = document.getElementById('editProviderModelsUrl').value.trim();
      const billing_rates_url = document.getElementById('editProviderBillingRatesUrl').value.trim();
      const test_user_agent = document.getElementById('editProviderTestUserAgent').value.trim();
      const forward_headers = document.getElementById('editProviderForwardHeaders').checked;
      const billing_kind = document.getElementById('editProviderBillingKind')?.value || '';

      if (!name) {
        errorEl.textContent = t('请输入供应商名称');
        errorEl.style.display = 'block';
        return;
      }
      if (!baseUrl) {
        errorEl.textContent = t('请输入 Base URL');
        errorEl.style.display = 'block';
        return;
      }

      try {
        const body = { name, base_url: baseUrl, format, notes, enabled, models_url, billing_rates_url, test_user_agent, forward_headers, billing_kind };
        if (apiKey) body.api_key = apiKey;
        if (Array.isArray(this._editProviderEndpoints)) {
          body.endpoints = this._collectEditProviderEndpoints();
        }

        const res = await fetch(`/api/user/providers/${providerId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

        const data = await res.json();
        if (!res.ok) {
          errorEl.textContent = data.error || t('保存失败');
          errorEl.style.display = 'block';
          return;
        }

        this.closeModals();
        this.showToast(t('供应商已更新'), 'success');
        await Promise.all([this.loadMyProvidersPage(), this.loadMyTeamModels(), this.loadModelLibrary()]);
      } catch (error) {
        errorEl.textContent = t('网络错误，请重试');
        errorEl.style.display = 'block';
      }
    },

    async _loadPluginProviderFormats() {
      if (Array.isArray(this._pluginProviderFormats)) return;
      this._pluginProviderFormats = [];
      try {
        const res = await fetch('/api/plugins/provider-extensions');
        if (!res.ok) return;
        const data = await res.json().catch(() => ({}));
        const formats = Array.isArray(data.formats) ? data.formats : [];
        this._pluginProviderFormats = formats.filter(item => item && item.value);
      } catch (_) { /* 插件服务未启用时忽略 */ }
      const select = document.getElementById('editProviderFormat');
      if (select) {
        select.querySelectorAll('blora-option[data-plugin-format]').forEach(el => el.remove());
        for (const item of this._pluginProviderFormats) {
          const option = document.createElement('blora-option');
          option.setAttribute('value', item.value);
          option.setAttribute('data-plugin-format', item.pluginId || 'plugin');
          option.textContent = item.label || item.value;
          select.appendChild(option);
        }
      }
    },

    _providerFormatValues() {
      const builtins = ['openai', 'anthropic', 'responses', 'gemini'];
      const plugin = (this._pluginProviderFormats || []).map(item => String(item.value || '').toLowerCase()).filter(Boolean);
      return [...builtins, ...plugin.filter(v => !builtins.includes(v))];
    },

    renderEditProviderEndpoints() {
      const list = document.getElementById('editProviderEndpointsList');
      if (!list) return;
      const items = Array.isArray(this._editProviderEndpoints) ? this._editProviderEndpoints : [];
      const formatOptions = (selected) => this._providerFormatValues()
        .map(f => `<option value="${escapeHtml(f)}"${f === selected ? ' selected' : ''}>${escapeHtml(f)}</option>`).join('');
      setHTML(list, items.map((item, index) => `
        <div class="blora-field${item.enabled === false ? ' is-disabled' : ''}" data-edit-endpoint-index="${index}" style="display:flex;gap:6px;align-items:flex-end;flex-wrap:wrap;margin-bottom:6px;${item.enabled === false ? 'opacity:.55;' : ''}">        <div style="flex:1 1 100%;">
            <input type="text" class="input edit-provider-endpoint-url" id="editProviderEndpointUrl-${index}"
              value="${escapeHtml(item.url || '')}" placeholder="https://api.example.com/v1"
              oninput="app.onEditProviderEndpointInput(${index}, 'url', this.value)">
          </div>
          <select class="input edit-provider-endpoint-format" style="flex:0 1 140px;" onchange="app.onEditProviderEndpointInput(${index}, 'format', this.value)">
            ${formatOptions(item.format)}
          </select>
          <input type="text" class="input edit-provider-endpoint-label" style="flex:0 1 140px;"
            value="${escapeHtml(item.label || '')}" placeholder="${t('名称')}"
            oninput="app.onEditProviderEndpointInput(${index}, 'label', this.value)">
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.toggleEditProviderEndpoint(${index})">${item.enabled === false ? t('启用') : t('禁用')}</button>
          <button type="button" class="blora-button" data-variant="ghost" data-size="sm" onclick="app.removeEditProviderEndpoint(${index})" aria-label="${t('删除端点')}">&times;</button>
        </div>`).join(''));
    },

    onEditProviderEndpointInput(index, field, value) {
      const item = this._editProviderEndpoints?.[index];
      if (!item) return;
      item[field] = value;
    },

    toggleEditProviderEndpoint(index) {
      const item = this._editProviderEndpoints?.[index];
      if (!item) return;
      item.enabled = item.enabled === false;
      this.renderEditProviderEndpoints();
    },

    removeEditProviderEndpoint(index) {
      if (!Array.isArray(this._editProviderEndpoints)) return;
      this._editProviderEndpoints.splice(index, 1);
      this.renderEditProviderEndpoints();
    },

    addEditProviderEndpointRow() {
      if (!Array.isArray(this._editProviderEndpoints)) this._editProviderEndpoints = [];
      if (this._editProviderEndpoints.length >= 16) {
        this.showToast(t('最多配置 16 个附加端点'), 'error');
        return;
      }
      this._editProviderEndpoints.push({ url: '', format: 'openai', enabled: true, label: '' });
      this.renderEditProviderEndpoints();
      const inputs = document.querySelectorAll('#editProviderEndpointsList .edit-provider-endpoint-url');
      inputs[inputs.length - 1]?.focus();
    },

    _collectEditProviderEndpoints() {
      const rows = [...document.querySelectorAll('#editProviderEndpointsList [data-edit-endpoint-index]')];
      const items = [];
      for (const row of rows) {
        const url = (row.querySelector('.edit-provider-endpoint-url')?.value || '').trim();
        if (!url) continue;
        items.push({
          url,
          format: row.querySelector('.edit-provider-endpoint-format')?.value || 'openai',
          label: (row.querySelector('.edit-provider-endpoint-label')?.value || '').trim(),
          enabled: !row.classList.contains('is-disabled'),
        });
      }
      return items;
    },

    async pingUserProvider(providerId) {
      const display = document.getElementById(`user-ping-${providerId}`);
      const pageDisplay = document.getElementById(`user-ping-page-${providerId}`);
      const libDisplays = document.querySelectorAll(`.lib-ping[data-provider-id="${providerId}"]`);
      const pingHtml = inlineLoadingHtml(t('检测中...'), 'sm');
      if (display) setHTML(display, pingHtml);
      if (pageDisplay) setHTML(pageDisplay, pingHtml);
      libDisplays.forEach(el => setHTML(el, pingHtml));

      try {
        const resp = await fetch(`/api/user/providers/${providerId}/ping`);
        const data = await resp.json();
        const resultHtml = data.ok
          ? `<span style="color:${data.latency_ms <= 300 ? 'var(--success)' : data.latency_ms <= 1000 ? 'var(--warning)' : 'var(--destructive)'};font-weight:500;">${data.latency_ms}ms</span>`
          : `<span style="color:var(--destructive);" title="${escapeHtml(data.error || '')}">${t('失败')}</span>`;
        const provider = (this._myProviders || []).find(item => String(item.id) === String(providerId));
        if (provider) {
          provider.last_ping = data.ok ? { ok: true, latency_ms: data.latency_ms } : { ok: false };
          this.renderMyProviderStats(this._myProviders);
        }
        if (display) setHTML(display, resultHtml);
        if (pageDisplay) setHTML(pageDisplay, resultHtml);
        libDisplays.forEach(el => setHTML(el, resultHtml));
      } catch (e) {
        const errHtml = '<span style="color:var(--destructive);">' + t('错误') + '</span>';
        if (display) setHTML(display, errHtml);
        if (pageDisplay) setHTML(pageDisplay, errHtml);
        libDisplays.forEach(el => setHTML(el, errHtml));
      }
    },

    pingLibraryProvider(providerId) {
      this.pingUserProvider(providerId);
    },

    async pingAllLibraryProviders() {
      if (this._libraryPingingAll) return;
      this._libraryPingingAll = true;
      this._renderLibraryHeaderMoreMenu();

      try {
        const pingBtns = document.querySelectorAll('.lib-ping[data-provider-id]');
        const providerIds = [...new Set(Array.from(pingBtns).map(el => el.dataset.providerId))];

        if (!providerIds.length) {
          this.showToast(t('暂无可检测的供应商，请先展开列表'), 'info');
        } else {
          await Promise.allSettled(providerIds.map(id => this.pingUserProvider(id)));
          this.showToast(`${t('已检测')}${providerIds.length}${t('个供应商')}`, 'success');
        }
      } finally {
        this._libraryPingingAll = false;
        this._renderLibraryHeaderMoreMenu();
      }
    },

    async deleteMyProvider(providerId) {
      if (!await confirm(t('确定要删除此供应商吗？关联的模型也会被删除。'))) return;

      try {
        const res = await fetch(`/api/user/providers/${providerId}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || t('删除失败'));
          return;
        }
        this.showToast(t('供应商已删除'), 'success');
        await Promise.all([this.loadMyProvidersPage(), this.loadMyTeamModels(), this.loadModelLibrary()]);
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    async refreshProviderModels(providerId) {
      try {
        this.showToast(t('正在获取模型列表...'), 'info');
        const res = await fetch(`/api/user/providers/${providerId}/refresh-models`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || t('刷新失败'));
          return;
        }
        this.showToast(`${t('已添加')}${data.added}${t('个新模型（共')}${data.total}${t('个）')}`, 'success');
        await Promise.all([this.loadMyProvidersPage(), this.loadMyTeamModels(), this.loadModelLibrary()]);
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    // 管理模型功能
    async showManageModelsModal(providerId) {
      this._currentManageProviderId = providerId;
      this._currentManageModels = [];

      // 显示模态框
      document.getElementById('manageModelsTitle').textContent = t('管理模型');
      setBloraState('manageModelsLoading', 'loading');
      setBloraState('manageModelsError', 'idle');
      document.getElementById('manageModelsLoading').style.display = 'block';
      document.getElementById('manageModelsError').style.display = 'none';
      document.getElementById('manageModelsContent').style.display = 'none';
      document.getElementById('manageModelsFooter').style.display = 'none';
      this.showModal('manageModelsModal');

      try {
        const res = await fetch(`/api/user/providers/${providerId}/models`);
        if (!res.ok) throw new Error(t('获取模型列表失败'));
        const models = await res.json();
        if (!Array.isArray(models)) throw new Error(t('获取模型列表失败'));
        this._currentManageModels = models;
        setBloraState('manageModelsContent', models.length ? 'success' : 'empty');

        this.renderManageModels(models);
      } catch (error) {
        setBloraState('manageModelsContent', 'error');
        setBloraState('manageModelsLoading', 'idle');
        setBloraState('manageModelsError', 'error');
        document.getElementById('manageModelsLoading').style.display = 'none';
        document.getElementById('manageModelsError').style.display = 'block';
        document.getElementById('manageModelsError').textContent = error.message;
      }
    },

    renderManageModels(models) {
      setBloraState('manageModelsLoading', 'idle');
      setBloraState('manageModelsError', 'idle');
      document.getElementById('manageModelsLoading').style.display = 'none';
      document.getElementById('manageModelsContent').style.display = 'block';
      document.getElementById('manageModelsFooter').style.display = 'flex';
      document.getElementById('manageModelsSearch').value = '';

      this._renderManageModelsList(models);
    },

    _renderManageModelsList(models) {
      const container = document.getElementById('manageModelsList');
      setBloraState('manageModelsContent', models.length ? 'success' : 'empty');
      const countEl = document.getElementById('manageModelsCount');
      const selectAll = document.getElementById('selectAllManageModels');
      if (selectAll) selectAll.checked = false;

      const total = this._currentManageModels.length;
      countEl.textContent = models.length === total
        ? `${t('共')}${total}${t('个模型')}`
        : `${t('匹配')}${models.length}${t('个 · 共')}${total}${t('个')}`;

      if (models.length === 0) {
        setHTML(container, `
          <div style="text-align:center;padding:40px;color:var(--muted-foreground);">
            <p>${t('暂无模型')}</p>
            <p style="font-size:13px;">${t('点击')}${t('刷新列表')}${t('从供应商获取模型')}</p>
          </div>
        `);
        return;
      }

      setHTML(container, models.map((model, index) => `
        <div class="blora-card model-check-item" data-model-id="${escapeHtml(String(model.id))}" data-model-name="${escapeHtml(model.name || '')}">
          <input type="checkbox" class="blora-input manage-model-checkbox" id="manageModel_${index}" value="${escapeHtml(String(model.id))}" onchange="app._updateManageModelsBatchBar()">
          <label for="manageModel_${index}" style="flex:1;cursor:pointer;">
            <span class="manage-model-title">${window.ModelIcon?.modelIconHtml(model, { className: 'manage-model-series-icon', escape: escapeHtml }) || (safeHttpUrl(model.series_icon_url) ? `<img class="manage-model-series-icon" src="${escapeHtml(safeHttpUrl(model.series_icon_url))}" alt="" onerror="window.ModelIcon&&window.ModelIcon.handleImageError?window.ModelIcon.handleImageError(this):this.remove()">` : '')}<span style="font-weight:500;">${escapeHtml(model.name || model.id)}</span></span>
            ${model.name && model.name !== model.id ? `<span style="font-size:12px;color:var(--muted-foreground);margin-left:8px;">${escapeHtml(model.id)}</span>` : ''}
            ${model.series ? `<span style="font-size:11px;background:var(--muted);padding:2px 6px;border-radius:4px;margin-left:8px;">${escapeHtml(model.series)}</span>` : ''}
            ${model.enabled === false ? '<span style="font-size:11px;color:var(--destructive);margin-left:8px;">' + t('已禁用') + '</span>' : ''}
          </label>
        </div>
      `).join(''));

      this._updateManageModelsBatchBar();
    },

    filterManageModels(keyword) {
      const kw = keyword.toLowerCase();
      const filtered = this._currentManageModels.filter(m =>
        (m.name || '').toLowerCase().includes(kw) ||
        (m.id || '').toLowerCase().includes(kw) ||
        (m.series || '').toLowerCase().includes(kw) ||
        (m.provider_name || '').toLowerCase().includes(kw)
      );
      this._renderManageModelsList(filtered);
    },

    toggleSelectAllManageModels(checked) {
      document.querySelectorAll('.manage-model-checkbox').forEach(cb => {
        cb.checked = checked;
      });
      this._updateManageModelsBatchBar();
    },

    async refreshProviderModelsForManage() {
      const providerId = this._currentManageProviderId;
      if (!providerId) return;

      try {
        this.showToast(t('正在刷新模型列表...'), 'info');
        const res = await fetch(`/api/user/providers/${providerId}/refresh-models`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || t('刷新失败'));
          return;
        }
        this.showToast(`${t('已添加')}${data.added}${t('个新模型')}`, 'success');
        await Promise.all([this.loadMyProvidersPage(), this.loadMyTeamModels(), this.loadModelLibrary()]);
        await this.showManageModelsModal(providerId);
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    async saveManagedModels() {
      const checked = document.querySelectorAll('.manage-model-checkbox:checked');
      const modelIds = Array.from(checked).map(cb => cb.value);

      if (!modelIds.length) {
        this.closeModals();
        return;
      }

      if (!await confirm(`${t('确定要删除选中的')}${modelIds.length}${t('个模型吗？')}`)) return;

      const providerId = this._currentManageProviderId;
      try {
        const res = await fetch(`/api/user/providers/${providerId}/models/batch-delete`, {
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
        this.closeModals();
        await Promise.all([this.loadMyProvidersPage(), this.loadMyTeamModels(), this.loadModelLibrary()]);
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    // 批量操作函数
    _updateManageModelsBatchBar() {
      const checked = document.querySelectorAll('.manage-model-checkbox:checked');
      const count = checked.length;
      const batchBar = document.getElementById('manageModelsBatchBar');
      const countEl = document.getElementById('manageModelsSelectedCount');

      if (batchBar) {
        batchBar.style.display = count > 0 ? 'flex' : 'none';
      }
      if (countEl) {
        countEl.textContent = count;
      }
    },

    async batchEnableModels(enabled) {
      const checked = document.querySelectorAll('.manage-model-checkbox:checked');
      const modelIds = Array.from(checked).map(cb => cb.value);

      if (!modelIds.length) return;

      const action = enabled ? t('启用') : t('禁用');
      if (!await confirm(`${t('确定要')}${action}${t('选中的')}${modelIds.length}${t('个模型吗？')}`)) return;

      const providerId = this._currentManageProviderId;
      try {
        const res = await fetch(`/api/user/providers/${providerId}/models/batch-update`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds, updates: { enabled } })
        });

        const data = await res.json();
        if (!res.ok) {
          alert(data.error || `${action}${t('失败')}`);
          return;
        }

        this.showToast(`${t('已')}${action} ${data.updated}${t('个模型')}`, 'success');
        await Promise.all([this.loadMyTeamModels(), this.loadModelLibrary()]);
        await this.showManageModelsModal(providerId);
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    async batchDeleteManagedModels() {
      const checked = document.querySelectorAll('.manage-model-checkbox:checked');
      const modelIds = Array.from(checked).map(cb => cb.value);

      if (!modelIds.length) return;
      if (!await confirm(`${t('确定要删除选中的')}${modelIds.length}${t('个模型吗？')}`)) return;

      const providerId = this._currentManageProviderId;
      try {
        const res = await fetch(`/api/user/providers/${providerId}/models/batch-delete`, {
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
        await Promise.all([this.loadMyProvidersPage(), this.loadMyTeamModels(), this.loadModelLibrary()]);
        await this.showManageModelsModal(providerId);
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    },

    showBatchPriceDialog() {
      document.getElementById('batchInputPrice').value = '';
      document.getElementById('batchOutputPrice').value = '';
      document.getElementById('batchCachedPrice').value = '';
      this.showModal('batchPriceModal');
    },

    async executeBatchSetPrices() {
      const checked = document.querySelectorAll('.manage-model-checkbox:checked');
      const modelIds = Array.from(checked).map(cb => cb.value);

      if (!modelIds.length) return;

      const inputPrice = document.getElementById('batchInputPrice').value;
      const outputPrice = document.getElementById('batchOutputPrice').value;
      const cachedPrice = document.getElementById('batchCachedPrice').value;

      const updates = {};
      if (inputPrice !== '') updates.input_price_per_1k_tokens = parseFloat(inputPrice);
      if (outputPrice !== '') updates.output_price_per_1k_tokens = parseFloat(outputPrice);
      if (cachedPrice !== '') updates.cached_output_price_per_1k_tokens = parseFloat(cachedPrice);

      if (Object.keys(updates).length === 0) {
        alert(t('请至少填写一项价格'));
        return;
      }

      const providerId = this._currentManageProviderId;
      try {
        const res = await fetch(`/api/user/providers/${providerId}/models/batch-update`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds, updates })
        });

        const data = await res.json();
        if (!res.ok) {
          alert(data.error || t('设置失败'));
          return;
        }

        this.showToast(`${t('已更新')}${data.updated}${t('个模型的价格')}`, 'success');
        this.closeModals();
        await Promise.all([this.loadMyTeamModels(), this.loadModelLibrary()]);
        await this.showManageModelsModal(providerId);
      } catch (error) {
        alert(t('网络错误，请重试'));
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
