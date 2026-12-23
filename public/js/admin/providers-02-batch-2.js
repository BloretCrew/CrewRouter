// public/js/admin/providers-02-batch.js — extracted batch methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
async _runBatchSyncProviders(items, options = {}) {
      this._providerBatchSyncing = true;
      this._providerBatchSyncAbort = false;
      const meta = document.getElementById('batchSyncProgressMeta');
      const bar = document.getElementById('batchSyncProgressBar');
      let ok = 0;
      let fail = 0;
      let totalAdded = 0;
      let totalEnabled = 0;
      let totalDisabled = 0;

      const setRow = (id, text, cls) => {
        const row = document.querySelector(`.batch-sync-row[data-batch-sync-id="${CSS.escape(id)}"] [data-status]`);
        if (!row) return;
        row.textContent = text;
        row.className = `batch-sync-status ${cls || ''}`;
      };

      for (let i = 0; i < items.length; i++) {
        if (this._providerBatchSyncAbort) {
          if (meta) meta.textContent = `${t('已停止 · 成功')}${ok}${t('· 失败')}${fail}${t('· 剩余未处理')}${items.length - i}`;
          break;
        }
        const it = items[i];
        setRow(it.id, t('同步中…'), 'run');
        if (meta) meta.textContent = `${t('正在同步')}${i + 1}/${items.length}：${it.name}`;
        if (bar) bar.style.width = `${Math.round((i / items.length) * 100)}%`;

        try {
          const result = await this._syncOneProviderModels(it.id, options);
          totalAdded += result.added || 0;
          totalEnabled += result.enabled || 0;
          totalDisabled += result.disabled || 0;
          const parts = [];
          if (result.added) parts.push(`+${result.added}`);
          if (result.enabled) parts.push(`${t('启')}${result.enabled}`);
          if (result.disabled) parts.push(`${t('禁')}${result.disabled}`);
          if (result.upstreamCount != null) parts.push(`${t('上游')}${result.upstreamCount}`);
          setRow(it.id, parts.length ? parts.join(' · ') : t('无变化'), 'ok');
          ok++;
        } catch (e) {
          console.error(t('[批量同步] 失败'), it.id, e);
          setRow(it.id, e.message || t('失败'), 'fail');
          fail++;
        }

        if (bar) bar.style.width = `${Math.round(((i + 1) / items.length) * 100)}%`;
      }

      this._providerBatchSyncing = false;
      const summary = `${t('完成 · 成功')}${ok}${t('· 失败')}${fail}${t('· 新增')}${totalAdded}${t('· 启用')}${totalEnabled}${t('· 禁用')}${totalDisabled}`;
      if (meta) meta.textContent = summary;
      this.showToast(summary, fail ? 'info' : 'success');
      // 刷新模型列表缓存（若已打开过）
      if (typeof this.loadModels === 'function' && ok > 0) {
        this.loadModels({ resetPage: false }).catch(() => {});
      }
    },

    async _syncOneProviderModels(providerId, options = {}) {
      const fetchRes = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/fetch-models`);
      const fetchData = await fetchRes.json().catch(() => ({}));
      if (!fetchRes.ok) {
        throw new Error(fetchData.error || `${t('获取模型失败 (')}${fetchRes.status})`);
      }
      const models = fetchData.models || [];
      if (!models.length) {
        // 上游无模型：若勾选下架禁用，则把全部现有启用模型禁用
        if (options.disableStale) {
          const syncRes = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/sync-models`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabledModelIds: [] })
          });
          const syncData = await syncRes.json().catch(() => ({}));
          if (!syncRes.ok) throw new Error(syncData.error || t('同步失败'));
          return { ...syncData, upstreamCount: 0 };
        }
        return { added: 0, enabled: 0, disabled: 0, upstreamCount: 0 };
      }

      const enabledModelIds = this._computeBatchSyncEnabledIds(fetchData, options);
      const syncRes = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/sync-models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabledModelIds })
      });
      const syncData = await syncRes.json().catch(() => ({}));
      if (!syncRes.ok) throw new Error(syncData.error || `${t('同步失败 (')}${syncRes.status})`);
      return { ...syncData, upstreamCount: models.length };
    },

    setModelView(mode) {
      // 已统一为模型库风格，保留方法避免旧调用报错
      this.modelViewMode = mode || 'library';
      this.renderModels();
    },

    async showAddProviderWizard(source = 'panel') {
      const self = this;
      this._providerWizardSource = source || 'panel';
      if (source === 'library' && !(self.providersData || []).length) {
        try { await self.loadProviders({ resetPage: true }); } catch (_) { /* 索引仍可单独加载 */ }
      }
      // Step 1: 显示供应商选择列表
      const modal = Dialog.showModal({
        title: t('添加供应商'),
        content: `
          <div class="wizard-provider-item not-in-list" id="wizardGatewayEntry" style="margin-bottom:8px;">
            <div class="wizard-provider-icon">⇄</div>
            <div class="wizard-provider-info">
              <div class="wizard-provider-name">${t('添加网关系统')}</div>
              <div class="wizard-provider-id">${t('接入 Magpie 等网关，自动拆分其上游供应商与模型')}</div>
            </div>
          </div>
          <p style="color:var(--muted-foreground);font-size:13px;margin:0 0 8px;">${t('从常用列表选择，或自定义添加。完成后可立即同步模型。')}</p>
          <input type="text" class="wizard-search" id="wizardSearch" placeholder="${t('搜索供应商名称或 Base URL...')}">
          <div class="wizard-provider-list" id="wizardProviderList">
            <div class="wizard-empty"><div class="page-loading page-loading-compact" style="min-height:100px;padding:20px 12px;"><div class="loading-spinner md" role="status" aria-label="${t('加载中')}"></div><div class="page-loading-text">${t('正在加载供应商列表...')}</div></div></div>
          </div>
        `,
        width: 480
      });

      const searchInput = document.getElementById('wizardSearch');
      const listContainer = document.getElementById('wizardProviderList');
      document.getElementById('wizardGatewayEntry')?.addEventListener('click', () => {
        modal.close();
        self.showAddGatewayWizard?.(source);
      });

      let allProviders = [];
      let loadError = null;
      // 按名称 / Base URL 判断是否已添加（DB 多为 UUID，无法与 models.dev id 直接比对）
      const existingNames = new Set((self.providersData || []).map(p => (p.name || '').trim().toLowerCase()).filter(Boolean));
      const existingUrls = new Set((self.providersData || []).map(p => (p.base_url || '').replace(/\/+$/, '').toLowerCase()).filter(Boolean));

      function isAlreadyAdded(p) {
        const name = (p.name || '').trim().toLowerCase();
        const url = (p.base_url || '').replace(/\/+$/, '').toLowerCase();
        return (name && existingNames.has(name)) || (url && existingUrls.has(url));
      }

      async function loadIndex() {
        loadError = null;
        setHTML(listContainer, '<div class="wizard-empty">' + pageLoadingHtml(t('正在加载供应商列表...'), { size: 'md', compact: true }) + '</div>');
        try {
          const resp = await fetch('/api/admin/providers/lookup-index');
          if (resp.ok) {
            const data = await resp.json();
            allProviders = data.providers || [];
          } else {
            loadError = t('加载失败');
          }
        } catch (e) {
          console.error(t('加载供应商索引失败:'), e);
          loadError = e.message || t('网络错误');
        }
        renderList(searchInput?.value?.trim() || '');
      }

      function renderList(filter = '') {
        if (loadError) {
          setHTML(listContainer, `
            <div class="wizard-empty">
              <p style="color:var(--destructive);margin-bottom:8px;">${escapeHtml(loadError)}</p>
              <button type="button" class="blora-button" id="wizardRetryBtn" data-variant="secondary" data-size="sm">${t('重试')}</button>
              <button type="button" class="blora-button" id="wizardManualFallback" data-variant="primary" data-size="sm">${t('手动添加')}</button>
            </div>`);
          document.getElementById('wizardRetryBtn')?.addEventListener('click', () => loadIndex());
          document.getElementById('wizardManualFallback')?.addEventListener('click', () => { modal.close(); self.showAddProviderModal(source); });
          return;
        }

        const kw = filter.toLowerCase();
        const filtered = kw
          ? allProviders.filter(p =>
              (p.id || '').toLowerCase().includes(kw) ||
              (p.name || '').toLowerCase().includes(kw) ||
              (p.base_url || '').toLowerCase().includes(kw))
          : allProviders;

        let html = `
          <div class="wizard-provider-item not-in-list" data-action="manual">
            <div class="wizard-provider-icon">+</div>
            <div class="wizard-provider-info">
              <div class="wizard-provider-name">${t('自定义添加（列表中没有）')}</div>
              <div class="wizard-provider-id">${t('手动填写名称、Base URL 和密钥')}</div>
            </div>
          </div>
        `;

        if (filtered.length === 0 && kw) {
          html += '<div class="wizard-empty">' + t('未找到匹配的供应商') + '</div>';
        } else {
          for (const p of filtered) {
            const initial = (p.name || '?').charAt(0).toUpperCase();
            const already = isAlreadyAdded(p);
            html += `
              <div class="wizard-provider-item" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}" data-url="${escapeHtml(p.base_url || '')}" data-format="${escapeHtml(p.format || 'openai')}">
                <div class="wizard-provider-icon">${escapeHtml(initial)}</div>
                <div class="wizard-provider-info">
                  <div class="wizard-provider-name">${escapeHtml(p.name)}</div>
                  <div class="wizard-provider-id">${escapeHtml(p.base_url || '')}</div>
                </div>
                ${already ? '<span class="wizard-provider-badge">' + t('已添加') + '</span>' : ''}
              </div>
            `;
          }
        }
        setHTML(listContainer, html);

        listContainer.querySelectorAll('.wizard-provider-item').forEach(item => {
          item.addEventListener('click', () => {
            const action = item.dataset.action;
            if (action === 'manual') {
              modal.close();
              self.showAddProviderModal(source);
              return;
            }
            const provider = {
              id: item.dataset.id,
              name: item.dataset.name,
              base_url: item.dataset.url,
              format: item.dataset.format
            };
            modal.close();
            self.showWizardStep2(provider);
          });
        });
      }

      await loadIndex();

      searchInput.addEventListener('input', () => {
        renderList(searchInput.value.trim());
      });
      setTimeout(() => searchInput.focus(), 100);
    },

    showWizardStep2(provider) {
      const self = this;
      const modal = Dialog.showModal({
        title: `${t('配置')}${provider.name}`,
        content: `
          <p style="color:var(--muted-foreground);font-size:13px;margin-bottom:12px;">
            ${t('供应商:')} <strong>${escapeHtml(provider.name)}</strong><br>
            ${t('API 地址:')} ${escapeHtml(provider.base_url || '')}
          </p>
          <label style="font-size:13px;font-weight:500;display:block;margin-bottom:6px;">API Key <span style="font-weight:400;color:var(--muted-foreground);">${t('（可稍后填写）')}</span></label>
          <input type="password" class="wizard-apikey-input" id="wizardApiKey" placeholder="${t('输入 API Key，可留空稍后编辑补全')}">
        `,
        footer: `
          <button class="wizard-back-btn" id="wizardBackBtn">${t('← 返回')}</button>
          <div style="flex:1"></div>
          <button class="dialog-btn dialog-btn-primary" id="wizardSaveBtn">${t('添加')}</button>
        `,
        width: 420
      });

      const apiKeyInput = document.getElementById('wizardApiKey');
      setTimeout(() => apiKeyInput.focus(), 100);

      document.getElementById('wizardBackBtn').addEventListener('click', () => {
        modal.close();
        self.showAddProviderWizard();
      });

      document.getElementById('wizardSaveBtn').addEventListener('click', async () => {
        const saveBtn = document.getElementById('wizardSaveBtn');
        setButtonLoading(saveBtn, t('添加中...'));

        try {
          const body = {
            name: provider.name,
            base_url: provider.base_url,
            format: provider.format,
            enabled: true
          };
          const apiKey = apiKeyInput.value.trim();
          if (apiKey) body.api_key = apiKey;

          const resp = await fetch('/api/admin/providers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          });

          if (resp.ok) {
            const data = await resp.json().catch(() => ({}));
            const newId = data.id || data.provider?.id;
            modal.close();
            if (!apiKey) {
              self.showToast(t('已添加（未填 API Key，可稍后在编辑中补全）'), 'info');
            }
            if (self._providerWizardSource === 'library') {
              self.modelLibrary?.catalogChanged({ teams: true });
            } else {
              await self.loadProviders();
            }
            self._providerWizardSource = 'panel';
            self.showProviderAddedSuccess(newId, provider.name);
          } else {
            const err = await resp.json().catch(() => ({}));
            clearButtonLoading(saveBtn, t('添加'));
            self.showToast(err.error || t('添加失败'), 'error');
          }
        } catch (e) {
          clearButtonLoading(saveBtn, t('添加'));
          self.showToast(t('添加失败: ') + e.message, 'error');
        }
      });

      apiKeyInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          document.getElementById('wizardSaveBtn').click();
        }
      });
    },

    showProviderAddedSuccess(providerId, providerName) {
      const self = this;
      const name = providerName || t('供应商');
      const modal = Dialog.showModal({
        title: t('供应商已添加'),
        content: `
          <p style="font-size:14px;margin:0 0 8px;"><strong>${escapeHtml(name)}</strong> ${t('已创建成功。')}</p>
          <p style="color:var(--muted-foreground);font-size:13px;margin:0;">${t('建议下一步同步模型列表，导入后即可在模型管理中启用。')}</p>
        `,
        footer: `
          <button class="dialog-btn dialog-btn-cancel" id="providerSuccessLater">${t('稍后再说')}</button>
          <button class="dialog-btn dialog-btn-cancel" id="providerSuccessPing" ${providerId ? '' : 'disabled'}>${t('检测连通性')}</button>
          <button class="dialog-btn dialog-btn-primary" id="providerSuccessSync" ${providerId ? '' : 'disabled'}>${t('同步模型')}</button>
        `,
        width: 440
      });

      document.getElementById('providerSuccessLater')?.addEventListener('click', () => modal.close());
      document.getElementById('providerSuccessPing')?.addEventListener('click', () => {
        modal.close();
        if (providerId) self.pingProvider(providerId);
      });
      document.getElementById('providerSuccessSync')?.addEventListener('click', () => {
        modal.close();
        if (providerId) self.fetchProviderModels(providerId);
      });
    },

    setProviderEditorPage(page = 0) {
      const root = document.getElementById('addProviderModal');
      if (!root) return;
      const sections = [root.querySelector('.provider-form-basics'), ...['KeyMode', 'ModelsQuota', 'Proxy', 'Test', 'Headers', 'Tags', 'Endpoints'].map(name => document.getElementById('providerSection' + name))];
      this._providerEditorPage = Math.max(0, Math.min(sections.length - 1, page));
      sections.forEach((section, index) => {
        if (!section) return;
        section.hidden = index !== this._providerEditorPage;
        if (section.tagName === 'DETAILS') section.open = true;
      });
      root.querySelectorAll('[data-provider-page]').forEach(button => {
        const active = Number(button.dataset.providerPage) === this._providerEditorPage;
        button.setAttribute('aria-current', active ? 'page' : 'false');
        button.dataset.variant = active ? 'primary' : 'ghost';
      });
      document.getElementById('providerEditorPrevious').disabled = this._providerEditorPage === 0;
      document.getElementById('providerEditorNext').disabled = this._providerEditorPage === sections.length - 1;
      document.getElementById('providerEditorPageStatus').textContent = `${this._providerEditorPage + 1} / ${sections.length}`;
      const body = root.querySelector('.provider-editor-body') || root.querySelector('.modal-body');
      if (body) body.scrollTop = 0;
    },

    _setProviderFormSectionsOpen({ keyMode = false, modelsQuota = false, proxy = false, headers = false, tags = false, test = false, endpoints = false } = {}) {
      const map = {
        providerSectionKeyMode: keyMode,
        providerSectionModelsQuota: modelsQuota,
        providerSectionProxy: proxy,
        providerSectionHeaders: headers,
        providerSectionTags: tags,
        providerSectionTest: test,
        providerSectionEndpoints: endpoints
      };
      Object.entries(map).forEach(([id, open]) => {
        const el = document.getElementById(id);
        if (el) el.open = !!open;
      });
      const pageIds = ['providerSectionKeyMode', 'providerSectionModelsQuota', 'providerSectionProxy', 'providerSectionTest', 'providerSectionHeaders', 'providerSectionTags', 'providerSectionEndpoints'];
      const selected = pageIds.findIndex(id => map[id]);
      if (selected >= 0 && document.getElementById('addProviderModal')?.hasAttribute('open')) this.setProviderEditorPage(selected + 1);
      const doc = document.getElementById('keyScriptDocDetails');
      if (doc) doc.open = false;
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
