// public/js/admin/providers-02-batch.js — extracted batch methods.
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
      const formats = typeof this._pluginFormatValues === 'function'
        ? this._pluginFormatValues()
        : ['openai', 'anthropic', 'responses', 'gemini'];
      const formatOptions = (selected) => formats.map(f =>
        `<option value="${escapeHtml(f)}"${f === selected ? ' selected' : ''}>${escapeHtml(f)}</option>`).join('');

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
          event.dataTransfer.setData('text/plain', row.dataset.endpointIndex);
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
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
