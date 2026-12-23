// public/js/admin/providers-02-batch.js — extracted batch methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
setProviderView(mode) {
      this.providerViewMode = mode;
      document.getElementById('providerViewTableBtn').className = mode === 'table' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-secondary';
      document.getElementById('providerViewCardBtn').className = mode === 'card' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-secondary';
      this.renderProviders();
    },

    _renderProviderCards(container, globalPage, userPage, paginationHtml = '', selectAllBar = '') {
      const renderCardList = (providers) => {
        if (providers.length === 0) return '<p style="text-align:center;color:var(--muted-foreground);padding:12px;font-size:13px;">' + t('暂无') + '</p>';
        return `<div class="admin-card-grid">${providers.map(provider => {
          const pid = provider.id;
          const selected = this.selectedProviders.has(pid);
          const isScriptKey = (provider.key_mode || 'fixed') === 'script';
          const isDynamicKey = typeof this._isDynamicKeyMode === 'function' ? this._isDynamicKeyMode(provider.key_mode || 'fixed') : isScriptKey;
          const lastError = provider.key_last_error;
          const hasError = isDynamicKey && lastError && lastError.trim();
          const safePid = String(pid).replace(/'/g, "\\'");

          const hasTags = Array.isArray(provider.tags) && provider.tags.length > 0;
          return `
            <div class="admin-card has-provider-select provider-drop-target"
                 data-provider-id="${escapeHtml(pid)}"
                 ondragover="adminApp.handleProviderDragOver(event)"
                 ondragleave="adminApp.handleProviderDragLeave(event)"
                 ondrop="adminApp.handleProviderDrop(event, '${safePid}')">
              <label class="provider-card-select" title="${t('选择')}" onclick="event.stopPropagation()">
                <blora-checkbox class="provider-select-cb" aria-label="选择供应商" data-provider-id="${escapeHtml(pid)}"
                  ${selected ? 'checked' : ''}
                  onchange="adminApp.toggleProviderSelection('${safePid}', this.checked)"></blora-checkbox>
              </label>
              <div class="admin-card-header">
                <div style="flex:1;min-width:0;">
                  <div class="admin-card-title-row">
                    <div class="admin-card-title">${escapeHtml(provider.name)}${provider.gateway_id ? ` <span class="blora-badge" data-variant="info" title="${escapeHtml(provider.gateway_name || t('来自网关'))}">${t('来自网关')}</span>` : ''}</div>
                    <span class="blora-badge" data-variant="${provider.enabled ? 'success' : 'danger'}">${provider.enabled ? t('启用') : t('禁用')}</span>
                  </div>
                  <div class="admin-card-subtitle" title="${escapeHtml(provider.base_url || '')}">${escapeHtml(provider.base_url || '-')}</div>
                  <div class="admin-card-header-tags ${hasTags ? 'has-tags' : ''}" title="${t('拖拽标签到卡片可分配')}">
                    ${this._renderProviderTagChips(provider.tags, pid)}
                  </div>
                </div>
              </div>
              <div class="admin-card-body">
                <div class="admin-card-row">
                  <span class="admin-card-row-label">${t('密钥模式')}</span>
                  <span class="admin-card-row-value">
                    ${isDynamicKey
                      ? `${'<span style="color:var(--warning);"><span data-fluent-icon="flash-16-regular" data-fluent-size="16" aria-hidden="true"></span> ' + escapeHtml(isScriptKey ? t('脚本') : (this._providerKeyModeLabel?.(provider.key_mode) || provider.key_mode))}${hasError ? ` <span style="color:var(--destructive);cursor:pointer;font-size:11px;" title="${escapeHtml(lastError).replace(/"/g, '&quot;')}" data-fluent-icon="warning-16-regular" data-fluent-size="16" aria-hidden="true"></span>` : ''}</span>`
                      : ((provider.api_key_count || 0) > 1
                        ? `${'<span>' + t('固定 ·')}${provider.api_key_count} Key${provider.api_key_select_mode === 'weight' ? t(' · 权重') : ''}</span>`
                        : '<span style="color:var(--muted-foreground);">' + t('固定') + '</span>')}
                  </span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">${t('代理')}</span>
                  <span class="admin-card-row-value">${this._formatProviderProxyDisplay(provider)}</span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">${t('额度查询')}</span>
                  <span class="admin-card-row-value" id="quota-display-card-${provider.id}">${provider.quota_enabled ? '<span style="color:var(--success);">' + t('已启用') + '</span>' : '<span style="color:var(--muted-foreground);">' + t('未启用') + '</span>'}</span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">${t('模型同步')}</span>
                  <span class="admin-card-row-value">${this._formatProviderModelSyncStatus(provider)}</span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">${t('格式')}</span>
                  <span class="admin-card-row-value">${escapeHtml(formatDisplayName(provider.format))}</span>
                </div>
                <div id="ping-display-card-${provider.id}" class="admin-card-ping" style="margin-top:6px;font-size:12px;color:var(--muted-foreground);">${t('延迟: -')}</div>
              </div>
              <div class="admin-card-footer">
                ${this._renderProviderRowActions(provider, { isCard: true })}
              </div>
            </div>
          `;
        }).join('')}</div>`;
      };

      setHTML(container, `
        ${selectAllBar || ''}
        ${globalPage.total > 0 ? `
          <div style="margin-bottom:24px;">
            <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${this._unifiedProviders ? t('供应商') : t('全局供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">${t('(本页')} ${globalPage.total})</span></h3>
            ${renderCardList(globalPage.items)}
          </div>
        ` : ''}
        ${userPage.total > 0 ? `
          <div>
            <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${t('用户供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">${t('(本页')} ${userPage.total})</span></h3>
            ${renderCardList(userPage.items)}
          </div>
        ` : ''}
        ${paginationHtml || ''}
      `);
    },

    // ========== 供应商多选 / 批量同步模型 ==========

    toggleProviderSelection(providerId, checked) {
      const id = String(providerId);
      if (!this._selectedProviderNames) this._selectedProviderNames = new Map();
      if (checked) {
        this.selectedProviders.add(id);
        const p = (this.providersData || []).find(x => String(x.id) === id);
        if (p) this._selectedProviderNames.set(id, p.name || id);
      } else {
        this.selectedProviders.delete(id);
        this._selectedProviderNames.delete(id);
      }
      this.updateProviderBatchBar();
      // 同步全选本页复选框
      const pageIds = (this.providersData || []).map(p => String(p.id));
      const allPageSelected = pageIds.length > 0 && pageIds.every(pid => this.selectedProviders.has(pid));
      const selectAll = document.getElementById('providerSelectAllPage');
      if (selectAll) selectAll.checked = allPageSelected;
    },

    toggleSelectAllProvidersOnPage(checked) {
      if (!this._selectedProviderNames) this._selectedProviderNames = new Map();
      const pageIds = (this.providersData || []).map(p => String(p.id));
      for (const p of (this.providersData || [])) {
        const id = String(p.id);
        if (checked) {
          this.selectedProviders.add(id);
          this._selectedProviderNames.set(id, p.name || id);
        } else {
          this.selectedProviders.delete(id);
          this._selectedProviderNames.delete(id);
        }
      }
      document.querySelectorAll('.provider-select-cb').forEach(cb => {
        cb.checked = !!checked;
      });
      this.updateProviderBatchBar();
    },

    clearProviderSelection() {
      this.selectedProviders.clear();
      if (this._selectedProviderNames) this._selectedProviderNames.clear();
      document.querySelectorAll('.provider-select-cb').forEach(cb => { cb.checked = false; });
      const selectAll = document.getElementById('providerSelectAllPage');
      if (selectAll) selectAll.checked = false;
      this.updateProviderBatchBar();
    },

    updateProviderBatchBar() {
      const bar = document.getElementById('providerBatchBar');
      const countEl = document.getElementById('providerSelectedCount');
      const n = this.selectedProviders.size;
      if (countEl) countEl.textContent = `${t('已选')}${n}${t('个')}`;
      if (bar) bar.style.display = n > 0 ? 'inline-flex' : 'none';
    },

    _computeBatchSyncEnabledIds(data, options = {}) {
      const enableNew = options.enableNew !== false;
      const disableStale = options.disableStale === true;
      const models = data.models || [];
      const existingById = data.existingById || {};
      const existingModels = data.existingModels || [];
      const upstreamIds = new Set(models.map(m => m.id));
      const enabled = new Set();

      for (const m of models) {
        const ex = existingById[m.id];
        if (ex?.enabled) {
          enabled.add(m.id);
        } else if (!ex && enableNew) {
          // 上游新模型 → 默认启用
          enabled.add(m.id);
        }
        // 本地已禁用的保持禁用（不加入）
      }

      // 上游已下架但仍启用的：默认保留启用，避免批量误伤
      if (!disableStale) {
        for (const em of existingModels) {
          if (em.enabled && !upstreamIds.has(em.id)) {
            enabled.add(em.id);
          }
        }
      }

      return [...enabled];
    },

    batchSyncPageProviders() {
      const ids = (this.providersData || []).map(p => String(p.id));
      if (!ids.length) {
        this.showToast(t('当前页没有供应商'), 'info');
        return;
      }
      this._startBatchSyncProviders(ids, t('本页'));
    },

    batchSyncSelectedProviders() {
      const ids = [...this.selectedProviders];
      if (!ids.length) {
        // 无选中时退化为同步本页
        this.batchSyncPageProviders();
        return;
      }
      this._startBatchSyncProviders(ids, t('选中'));
    },

    async _startBatchSyncProviders(providerIds, scopeLabel = t('选中')) {
      if (this._providerBatchSyncing) {
        this.showToast(t('已有批量同步任务进行中'), 'info');
        return;
      }
      if (!providerIds.length) return;

      const providersById = new Map((this.providersData || []).map(p => [String(p.id), p]));
      const nameCache = this._selectedProviderNames || new Map();
      // 选中的可能跨页：当前页名 → 选择时缓存名 → id
      const items = providerIds.map(id => ({
        id,
        name: providersById.get(id)?.name || nameCache.get(id) || id
      }));

      const content = `
        <p style="margin:0 0 8px;font-size:13px;color:var(--muted-foreground);">
          ${t('将依次从上游拉取模型列表并同步到本地，共')} <strong>${items.length}</strong> ${t('个')}${scopeLabel}${t('供应商。')}
        </p>
        <div class="batch-sync-options">
          <label>
            <input type="checkbox" id="batchSyncEnableNew" class="checkbox" checked>
            <span>${t('新增上游模型默认')}<strong>${t('启用')}</strong></span>
          </label>
          <label>
            <input type="checkbox" id="batchSyncDisableStale" class="checkbox">
            <span>${t('上游已下架的模型自动')}<strong>${t('禁用')}</strong>${t('（默认保留）')}</span>
          </label>
        </div>
        <div id="batchSyncProgressMeta" style="font-size:13px;color:var(--muted-foreground);margin-top:4px;">${t('准备就绪，点击开始')}</div>
        <div style="margin-top:8px;height:6px;background:var(--muted);border-radius:3px;overflow:hidden;">
          <div id="batchSyncProgressBar" style="height:100%;width:0%;background:var(--brand-blue);transition:width .25s;"></div>
        </div>
        <div class="batch-sync-progress-list" id="batchSyncProgressList">
          ${items.map((it, i) => `
            <div class="batch-sync-row" data-batch-sync-id="${escapeHtml(it.id)}">
              <span style="color:var(--muted-foreground);width:28px;">${i + 1}.</span>
              <span class="batch-sync-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>
              <span class="batch-sync-status" data-status>${t('等待')}</span>
            </div>
          `).join('')}
        </div>
      `;

      const footer = `
        <button type="button" class="dialog-btn dialog-btn-cancel" id="batchSyncCancelBtn">${t('关闭')}</button>
        <button type="button" class="dialog-btn dialog-btn-primary" id="batchSyncStartBtn">${t('开始同步')}</button>
      `;

      const modal = Dialog.showModal({
        title: t('批量同步模型'),
        content,
        footer,
        width: 520
      });

      const startBtn = document.getElementById('batchSyncStartBtn');
      const cancelBtn = document.getElementById('batchSyncCancelBtn');
      cancelBtn?.addEventListener('click', () => {
        if (this._providerBatchSyncing) {
          this._providerBatchSyncAbort = true;
          if (cancelBtn) cancelBtn.textContent = t('正在停止…');
        } else {
          modal?.close?.();
        }
      });

      startBtn?.addEventListener('click', async () => {
        if (this._providerBatchSyncing) return;
        const enableNew = !!document.getElementById('batchSyncEnableNew')?.checked;
        const disableStale = !!document.getElementById('batchSyncDisableStale')?.checked;
        // 锁定选项
        ['batchSyncEnableNew', 'batchSyncDisableStale'].forEach(id => {
          const el = document.getElementById(id);
          if (el) el.disabled = true;
        });
        if (startBtn) {
          startBtn.disabled = true;
          setHTML(startBtn, inlineLoadingHtml(t('同步中...'), 'sm'));
        }
        await this._runBatchSyncProviders(items, { enableNew, disableStale });
        if (startBtn) {
          startBtn.disabled = false;
          startBtn.textContent = t('再次同步');
        }
        if (cancelBtn) cancelBtn.textContent = t('关闭');
      });
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
