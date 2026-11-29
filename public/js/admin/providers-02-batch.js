// public/js/admin/providers-02-batch.js — extracted provider admin methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _endpointSignature(e) {
      return JSON.stringify([String(e?.url || '').trim().replace(/\/+$/, ''), e?.format || 'openai', e?.enabled !== false, String(e?.label || '').trim()]);
    },

    _syncProviderEndpointPrimaryRow() {
      const row = document.querySelector('#providerEndpointsList .provider-endpoint-primary');
      if (!row) return;
      const urlEl = row.querySelector('.provider-endpoint-primary-url');
      const fmtEl = row.querySelector('.provider-endpoint-primary-format');
      if (urlEl) urlEl.textContent = document.getElementById('providerBaseUrl')?.value.trim() || t('未填写 Base URL');
      if (fmtEl) fmtEl.textContent = document.getElementById('providerFormat')?.value || 'openai';
    },

    _renderProviderEndpointRows() {
      const list = document.getElementById('providerEndpointsList');
      if (!list) return;
      const items = Array.isArray(this._providerEndpointEditorItems) ? this._providerEndpointEditorItems : [];
      const multi = items.length > 1;
      const primaryUrl = document.getElementById('providerBaseUrl')?.value.trim() || t('未填写 Base URL');
      const primaryFormat = document.getElementById('providerFormat')?.value || 'openai';
      const formatOptions = (selected) => ['openai', 'anthropic', 'responses', 'gemini'].map(f =>
        `<option value="${f}"${f === selected ? ' selected' : ''}>${f}</option>`).join('');

      const primaryRow = `
        <div class="provider-api-key-row provider-endpoint-primary is-disabled">
          <span class="provider-api-key-drag" aria-hidden="true">—</span>
          <div class="provider-api-key-label-wrap">
            <label>${t('名称')}</label>
            <div class="input provider-endpoint-primary-label" style="display:flex;align-items:center;">${t('主端点')}</div>
          </div>
          <div class="provider-api-key-input-wrap">
            <div class="input provider-endpoint-primary-url" style="display:flex;align-items:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(primaryUrl)}</div>
          </div>
          <div class="provider-api-key-main-badge-wrap"><span class="provider-api-key-main-badge">${t('主端点')}</span></div>
          <div class="provider-api-key-weight-wrap">
            <label>${t('格式')}</label>
            <div class="input provider-endpoint-primary-format" style="display:flex;align-items:center;">${escapeHtml(primaryFormat)}</div>
          </div>
        </div>`;

      const rows = items.map((item, index) => {
        const enabled = item.enabled !== false;
        return `
          <div class="provider-api-key-row${enabled ? '' : ' is-disabled'}" data-endpoint-index="${index}" draggable="${multi && enabled ? 'true' : 'false'}">
            <span class="provider-api-key-drag" title="${multi ? t('拖动排序') : t('仅 1 个端点时无需排序')}" aria-hidden="true">⋮⋮</span>
            <div class="provider-api-key-label-wrap">
              <label>${t('名称')}</label>
              <input type="text" class="input provider-endpoint-label" data-endpoint-index="${index}"
                value="${escapeHtml(item.label)}" placeholder="${escapeHtml(this._defaultEndpointLabel(index))}"
                maxlength="50" autocomplete="off" spellcheck="false"
                oninput="adminApp.onProviderEndpointLabelInput(${index}, this.value)">
            </div>
            <div class="provider-api-key-input-wrap">
              <input type="text" class="input provider-endpoint-url" id="providerEndpointUrl-${index}" data-endpoint-index="${index}"
                value="${escapeHtml(item.url)}" placeholder="https://api.example.com/v1"
                autocomplete="off" spellcheck="false"
                oninput="adminApp.onProviderEndpointUrlInput(${index}, this.value)">
            </div>
            <div class="provider-api-key-weight-wrap">
              <label>${t('格式')}</label>
              <select class="input provider-endpoint-format" data-endpoint-index="${index}" onchange="adminApp.onProviderEndpointFormatChange(${index}, this.value)">
                ${formatOptions(item.format)}
              </select>
            </div>
            <button type="button" class="provider-api-key-disable ${enabled ? '' : 'is-on'}" data-endpoint-index="${index}"
              onclick="adminApp.toggleProviderEndpointEnabled(${index})" title="${enabled ? t('禁用此端点') : t('启用此端点')}">
              ${enabled ? t('禁用') : t('已禁用')}</button>
            <button type="button" class="provider-api-key-delete" data-endpoint-index="${index}"
              onclick="adminApp.removeProviderEndpointRow(${index})" title="${t('删除端点')}">&times;</button>
          </div>`;
      }).join('');

      setHTML(list, primaryRow + rows);
      this._bindProviderEndpointDrag();
      this._syncProviderEndpointPrimaryRow();
    },

    onProviderEndpointUrlInput(index, value) {
      const item = this._providerEndpointEditorItems?.[index];
      if (!item) return;
      item.url = value;
      this._markProviderEndpointsTouched();
    },

    onProviderEndpointLabelInput(index, value) {
      const item = this._providerEndpointEditorItems?.[index];
      if (!item) return;
      item.label = value;
      this._markProviderEndpointsTouched();
    },

    onProviderEndpointFormatChange(index, value) {
      const item = this._providerEndpointEditorItems?.[index];
      if (!item) return;
      item.format = value;
      this._markProviderEndpointsTouched();
    },

    toggleProviderEndpointEnabled(index) {
      const item = this._providerEndpointEditorItems?.[index];
      if (!item) return;
      item.enabled = item.enabled === false;
      this._markProviderEndpointsTouched();
      this._renderProviderEndpointRows();
    },

    addProviderEndpointRow() {
      if (!Array.isArray(this._providerEndpointEditorItems)) this._providerEndpointEditorItems = [];
      if (this._providerEndpointEditorItems.length >= 16) {
        this.showToast?.(t('最多配置 16 个附加端点'), 'error');
        return;
      }
      const index = this._providerEndpointEditorItems.length;
      this._providerEndpointEditorItems.push({
        url: '',
        format: 'openai',
        enabled: true,
        label: this._defaultEndpointLabel(index),
      });
      this._markProviderEndpointsTouched();
      this._renderProviderEndpointRows();
      const inputs = document.querySelectorAll('#providerEndpointsList .provider-endpoint-url');
      inputs[inputs.length - 1]?.focus();
    },

    removeProviderEndpointRow(index) {
      if (!Array.isArray(this._providerEndpointEditorItems)) return;
      this._providerEndpointEditorItems.splice(index, 1);
      this._markProviderEndpointsTouched();
      this._renderProviderEndpointRows();
    },

    _markProviderEndpointsTouched() {
      this._providerEndpointsTouched = true;
    },

    _bindProviderEndpointDrag() {
      const rows = [...document.querySelectorAll('#providerEndpointsList .provider-api-key-row[data-endpoint-index]')];
      rows.forEach(row => {
        if (row.dataset.dragBound === 'true') return;
        row.dataset.dragBound = 'true';
        row.addEventListener('dragstart', event => {
          if (row.getAttribute('draggable') !== 'true') { event.preventDefault(); return; }
          row.classList.add('provider-key-dragging');
          event.dataTransfer.effectAllowed = 'move';
          try { event.dataTransfer.setData('text/plain', row.dataset.endpointIndex); } catch (_) { /* ignore */ }
        });
        row.addEventListener('dragover', event => {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          rows.forEach(r => { if (r !== row) r.classList.remove('provider-key-drag-over'); });
          row.classList.add('provider-key-drag-over');
        });
        row.addEventListener('dragleave', () => row.classList.remove('provider-key-drag-over'));
        row.addEventListener('drop', event => {
          event.preventDefault();
          row.classList.remove('provider-key-drag-over');
          const list = [...document.querySelectorAll('#providerEndpointsList .provider-api-key-row[data-endpoint-index]')];
          const source = list.findIndex(r => r.classList.contains('provider-key-dragging'));
          const target = Number(row.dataset.endpointIndex);
          list.forEach(r => r.classList.remove('provider-key-dragging'));
          const items = this._providerEndpointEditorItems;
          if (!Array.isArray(items) || source < 0 || !Number.isInteger(target)) return;
          const [moved] = items.splice(source, 1);
          items.splice(target, 0, moved);
          this._markProviderEndpointsTouched();
          this._renderProviderEndpointRows();
        });
        row.addEventListener('dragend', () => {
          row.classList.remove('provider-key-dragging');
          rows.forEach(r => r.classList.remove('provider-key-drag-over'));
        });
      });
    },

    _collectProviderEndpointsFromForm() {
      const rows = [...document.querySelectorAll('#providerEndpointsList .provider-api-key-row[data-endpoint-index]')];
      const items = [];
      for (const row of rows) {
        const url = (row.querySelector('.provider-endpoint-url')?.value || '').trim();
        if (!url) continue;
        const format = row.querySelector('.provider-endpoint-format')?.value || 'openai';
        const label = (row.querySelector('.provider-endpoint-label')?.value || '').trim();
        items.push({ url, format, label, enabled: !row.classList.contains('is-disabled') });
      }
      return items;
    },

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
          const lastError = provider.key_last_error;
          const hasError = isScriptKey && lastError && lastError.trim();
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
                    <div class="admin-card-title">${escapeHtml(provider.name)}</div>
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
                  <span class="admin-card-row-label">密钥模式</span>
                  <span class="admin-card-row-value">
                    ${isScriptKey
                      ? `${'<span style="color:var(--warning);">' + t('⚡ 脚本')}${hasError ? ` <span style="color:var(--destructive);cursor:pointer;font-size:11px;" title="${escapeHtml(lastError).replace(/"/g, '&quot;')}">⚠️</span>` : ''}</span>`
                      : ((provider.api_key_count || 0) > 1
                        ? `${'<span>' + t('固定 ·')}${provider.api_key_count} Key${provider.api_key_select_mode === 'weight' ? t(' · 权重') : ''}</span>`
                        : '<span style="color:var(--muted-foreground);">' + t('固定') + '</span>')}
                  </span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">代理</span>
                  <span class="admin-card-row-value">${this._formatProviderProxyDisplay(provider)}</span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">额度查询</span>
                  <span class="admin-card-row-value" id="quota-display-card-${provider.id}">${provider.quota_enabled ? '<span style="color:var(--success);">' + t('已启用') + '</span>' : '<span style="color:var(--muted-foreground);">' + t('未启用') + '</span>'}</span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">格式</span>
                  <span class="admin-card-row-value">${escapeHtml(formatDisplayName(provider.format))}</span>
                </div>
                <div id="ping-display-card-${provider.id}" class="admin-card-ping" style="margin-top:6px;font-size:12px;color:var(--muted-foreground);">延迟: -</div>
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
            <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${this._unifiedProviders ? t('供应商') : t('全局供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">(本页 ${globalPage.total})</span></h3>
            ${renderCardList(globalPage.items)}
          </div>
        ` : ''}
        ${userPage.total > 0 ? `
          <div>
            <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${t('用户供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">(本页 ${userPage.total})</span></h3>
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
          将依次从上游拉取模型列表并同步到本地，共 <strong>${items.length}</strong> 个${scopeLabel}供应商。
        </p>
        <div class="batch-sync-options">
          <label>
            <input type="checkbox" id="batchSyncEnableNew" class="checkbox" checked>
            <span>新增上游模型默认<strong>启用</strong></span>
          </label>
          <label>
            <input type="checkbox" id="batchSyncDisableStale" class="checkbox">
            <span>上游已下架的模型自动<strong>禁用</strong>（默认保留）</span>
          </label>
        </div>
        <div id="batchSyncProgressMeta" style="font-size:13px;color:var(--muted-foreground);margin-top:4px;">准备就绪，点击开始</div>
        <div style="margin-top:8px;height:6px;background:var(--muted);border-radius:3px;overflow:hidden;">
          <div id="batchSyncProgressBar" style="height:100%;width:0%;background:var(--brand-blue);transition:width .25s;"></div>
        </div>
        <div class="batch-sync-progress-list" id="batchSyncProgressList">
          ${items.map((it, i) => `
            <div class="batch-sync-row" data-batch-sync-id="${escapeHtml(it.id)}">
              <span style="color:var(--muted-foreground);width:28px;">${i + 1}.</span>
              <span class="batch-sync-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>
              <span class="batch-sync-status" data-status>等待</span>
            </div>
          `).join('')}
        </div>
      `;

      const footer = `
        <button type="button" class="dialog-btn dialog-btn-cancel" id="batchSyncCancelBtn">关闭</button>
        <button type="button" class="dialog-btn dialog-btn-primary" id="batchSyncStartBtn">开始同步</button>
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
    },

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
          <p style="color:var(--muted-foreground);font-size:13px;margin:0 0 8px;">从常用列表选择，或自定义添加。完成后可立即同步模型。</p>
          <input type="text" class="wizard-search" id="wizardSearch" placeholder="${t('搜索供应商名称或 Base URL...')}">
          <div class="wizard-provider-list" id="wizardProviderList">
            <div class="wizard-empty"><div class="page-loading page-loading-compact" style="min-height:100px;padding:20px 12px;"><div class="loading-spinner md" role="status" aria-label="${t('加载中')}"></div><div class="page-loading-text">正在加载供应商列表...</div></div></div>
          </div>
        `,
        width: 480
      });

      const searchInput = document.getElementById('wizardSearch');
      const listContainer = document.getElementById('wizardProviderList');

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
              <button type="button" class="blora-button" id="wizardRetryBtn" data-variant="secondary" data-size="sm">重试</button>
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
              <div class="wizard-provider-name">自定义添加（列表中没有）</div>
              <div class="wizard-provider-id">手动填写名称、Base URL 和密钥</div>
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
            供应商: <strong>${escapeHtml(provider.name)}</strong><br>
            API 地址: ${escapeHtml(provider.base_url || '')}
          </p>
          <label style="font-size:13px;font-weight:500;display:block;margin-bottom:6px;">API Key <span style="font-weight:400;color:var(--muted-foreground);">（可稍后填写）</span></label>
          <input type="password" class="wizard-apikey-input" id="wizardApiKey" placeholder="${t('输入 API Key，可留空稍后编辑补全')}">
        `,
        footer: `
          <button class="wizard-back-btn" id="wizardBackBtn">← 返回</button>
          <div style="flex:1"></div>
          <button class="dialog-btn dialog-btn-primary" id="wizardSaveBtn">添加</button>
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
          <p style="font-size:14px;margin:0 0 8px;"><strong>${escapeHtml(name)}</strong> 已创建成功。</p>
          <p style="color:var(--muted-foreground);font-size:13px;margin:0;">建议下一步同步模型列表，导入后即可在模型管理中启用。</p>
        `,
        footer: `
          <button class="dialog-btn dialog-btn-cancel" id="providerSuccessLater">稍后再说</button>
          <button class="dialog-btn dialog-btn-cancel" id="providerSuccessPing" ${providerId ? '' : 'disabled'}>检测连通性</button>
          <button class="dialog-btn dialog-btn-primary" id="providerSuccessSync" ${providerId ? '' : 'disabled'}>同步模型</button>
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
    },

    _bindProviderEditorEvents() {
      const dialog = document.getElementById('addProviderModal');
      if (!dialog || dialog.dataset.editorBound === 'true') return;
      dialog.dataset.editorBound = 'true';
      dialog.addEventListener('blora-before-close', event => {
        if (this._allowProviderClose || this._providerEditorSaving || !this._providerEditorDirty) return;
        event.preventDefault();
        this._confirmDiscardProviderChanges();
      });
      dialog.addEventListener('blora-close', () => {
        this._providerEditorDirty = false;
        this._updateProviderEditorDirty(false);
        this._providerEditorSource = null;
      });
      const markFormChange = event => {
        const target = event.target;
        if (!target?.closest?.('#addProviderModal')) return;
        // 自定义组件（blora-select / blora-switch 等）也会向上冒泡 input/change，
        // 但只处理真正的表单控件，避免查询/导航等按钮动作误标记为未保存。
        if (!target.matches?.('input, textarea, select, blora-select, blora-switch, blora-checkbox')) return;
        this._markProviderEditorDirty();
        this._clearProviderFieldError(target);
        this._updateProviderEditorSummary();
      };
      dialog.addEventListener('input', markFormChange);
      dialog.addEventListener('change', markFormChange);
      dialog.querySelector('.provider-editor-header .modal-close')?.addEventListener('click', () => this.requestCloseProviderEditor());
      document.getElementById('providerEditorCancel')?.addEventListener('click', () => this.requestCloseProviderEditor());
    },

    _initProviderEditorSession(source = 'panel') {
      this._providerEditorSource = source || 'panel';
      this._providerEditorDirty = false;
      this._providerEditorSaving = false;
      this._allowProviderClose = false;
      this._providerEditorErrors = [];
      this._providerDiscardPrompt = false;
      this._providerEditorPage = 0;
      this._clearProviderEditorErrors();
      this._updateProviderEditorDirty(false);
    },

    _markProviderEditorDirty() {
      if (this._providerEditorSaving) return;
      this._updateProviderEditorDirty(true);
    },

    _updateProviderEditorDirty(dirty) {
      this._providerEditorDirty = !!dirty;
      const indicator = document.getElementById('providerEditorDirty');
      if (indicator) indicator.hidden = !this._providerEditorDirty;
    },

    _updateProviderEditorSummary() {
      const host = document.getElementById('providerEditorSummary');
      if (!host) return;
      const name = document.getElementById('providerName')?.value.trim() || '';
      const format = document.getElementById('providerFormat')?.value || 'openai';
      const enabled = document.getElementById('providerEnabled')?.value !== 'false';
      const keyMode = document.getElementById('providerKeyMode')?.value || 'fixed';
      host.innerHTML = `${name ? `<strong>${escapeHtml(name)}</strong>` : `<span>${t('新供应商')}</span>`}<span class="blora-badge" data-variant="${enabled ? 'success' : 'danger'}">${t(enabled ? '启用' : '禁用')}</span><span>${escapeHtml(formatDisplayName(format))}</span><span>${keyMode === 'script' ? t('脚本刷新（动态密钥）') : t('固定密钥（传统模式）')}</span>`;
    },

    _focusProviderEditorFirstField() {
      requestAnimationFrame(() => document.getElementById('providerName')?.focus());
    },

    requestCloseProviderEditor() {
      if (this._providerEditorSaving) return;
      if (this._providerEditorDirty) {
        this._confirmDiscardProviderChanges();
        return;
      }
      this._closeProviderEditor();
    },

    _closeProviderEditor() {
      const dialog = document.getElementById('addProviderModal');
      this._allowProviderClose = true;
      try {
        if (typeof dialog?.close === 'function') dialog.close('api');
        else dialog?.removeAttribute('open');
      } finally {
        this._allowProviderClose = false;
      }
    },

    _confirmDiscardProviderChanges() {
      if (this._providerDiscardPrompt) return;
      this._providerDiscardPrompt = true;
      Dialog.confirm(
        t('放弃未保存的修改？'),
        t('当前供应商配置尚未保存，关闭后修改会丢失。'),
        { confirmText: t('放弃修改'), cancelText: t('继续编辑'), danger: true }
      ).then(ok => {
        this._providerDiscardPrompt = false;
        if (!ok) return;
        this._providerEditorDirty = false;
        this._updateProviderEditorDirty(false);
        this._closeProviderEditor();
      });
    },

    _renderProviderEditorAlert() {
      const alert = document.getElementById('providerEditorAlert');
      if (!alert) return;
      if (!this._providerEditorErrors.length) {
        alert.hidden = true;
        alert.innerHTML = '';
        return;
      }
      alert.hidden = false;
      alert.innerHTML = `<strong>${escapeHtml(t('请检查以下配置'))}</strong><ul>${this._providerEditorErrors.map(error => `<li>${escapeHtml(error.message)}</li>`).join('')}</ul>`;
    },

    _showProviderEditorErrors(errors) {
      document.querySelectorAll('#addProviderModal .is-invalid').forEach(field => {
        field.classList.remove('is-invalid');
        field.removeAttribute('aria-invalid');
      });
      this._providerEditorErrors = Array.isArray(errors) ? errors : [];
      for (const error of this._providerEditorErrors) {
        const field = document.getElementById(error.field);
        if (field) {
          field.classList.add('is-invalid');
          field.setAttribute('aria-invalid', 'true');
        }
      }
      this._renderProviderEditorAlert();
      const first = this._providerEditorErrors[0];
      if (!first) return;
      this.setProviderEditorPage(first.page || 0);
      const target = document.getElementById(first.field);
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      this.showToast(first.message, 'error');
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
