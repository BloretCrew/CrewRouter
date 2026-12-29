// public/js/app/api-keys-06-governance.js — per-key 限额、并发与会话治理弹窗
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async showKeyGovernance(keyId) {
      const container = typeof setBloraState === 'function' ? setBloraState('keyModelsContent', 'loading') : document.getElementById('keyModelsContent');
      if (!container) return;
      this._configureKeyModelsModal({
        title: t('限额与并发'),
        picker: false,
        saveVisible: true,
        saveText: t('保存'),
        cancelText: t('取消')
      });
      this._keyModelPicker = null;
      setHTML(container, pageLoadingHtml(t('加载中...'), { compact: true }));
      this.showModal('keyModelsModal');
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/governance`, { credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '加载失败');
        const limits = Array.isArray(data.limits) ? data.limits : [];
        const rowFor = (limit) => {
          const metric = limit?.metric || 'tokens';
          const window = limit?.window || 'day';
          const value = limit?.limitValue ?? limit?.limit_value ?? '';
          return `<div class="ak-governance-limit" data-limit-row>
            <blora-select class="gc-limit-metric" data-field="metric" style="min-width:110px;">
              ${[['tokens', 'Token'], ['cost', '积分成本'], ['requests', '请求数']].map(([v, l]) => `<blora-option value="${v}" ${metric === v ? 'selected' : ''}>${l}</blora-option>`).join('')}
            </blora-select>
            <blora-select class="gc-limit-window" data-field="window" style="min-width:96px;">
              ${[['day', '每日'], ['week', '每周'], ['month', '每月']].map(([v, l]) => `<blora-option value="${v}" ${window === v ? 'selected' : ''}>${l}</blora-option>`).join('')}
            </blora-select>
            <input type="number" class="blora-input" data-field="limitValue" min="1" step="1" value="${value}" placeholder="${t('限额')}">
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="this.closest('[data-limit-row]').remove()">${t('移除')}</button>
          </div>`;
        };
        const limitRows = limits.length ? limits.map(rowFor).join('') : '';
        const limitUsage = limits.map(limit => `<div class="ak-dialog-note">${escapeHtml(limit.window)} · ${escapeHtml(limit.metric)}：${Number(limit.used || 0).toLocaleString()} / ${Number(limit.limitValue || 0).toLocaleString()}${limit.resetAt ? `（重置 ${escapeHtml(CRTime.formatDateTime ? CRTime.formatDateTime(limit.resetAt) : limit.resetAt)}）` : ''}</div>`).join('');
        setHTML(container, `
          <div class="ak-dialog-stack">
            <p class="ak-dialog-note">${t('每把 API Key 的限额、并发与活跃会话上限彼此独立；留空或 0 表示不限制。')}</p>
            ${limitUsage ? `<div class="ak-governance-usage">${limitUsage}</div>` : ''}
            <div class="blora-field"><label class="blora-field__label">${t('最大并发')}</label><input type="number" id="keyGovMaxConcurrency" class="blora-input" min="0" step="1" value="${data.maxConcurrency || ''}" placeholder="${t('不限制')}"></div>
            <div class="blora-field"><label class="blora-field__label">${t('最大活跃会话')}</label><input type="number" id="keyGovMaxSessions" class="blora-input" min="0" step="1" value="${data.maxSessions || ''}" placeholder="${t('不限制')}"></div>
            <div class="blora-field"><label class="blora-field__label">${t('会话空闲释放（秒）')}</label><input type="number" id="keyGovSessionTtl" class="blora-input" min="30" max="86400" step="1" value="${data.sessionIdleTtlSeconds || 1800}"></div>
            <label class="blora-switch-row" style="display:flex;align-items:center;gap:8px;"><input type="checkbox" id="keyGovNoQueue" ${data.noQueue ? 'checked' : ''}> <span>${t('并发已满时立即拒绝，不排队')}</span></label>
            <div class="blora-field">
              <label class="blora-field__label">${t('窗口限额')}</label>
              <div id="keyGovLimits" style="display:flex;flex-direction:column;gap:8px;">${limitRows}</div>
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="keyGovAddLimit" onclick="app.addKeyGovernanceLimit()">${t('添加限额')}</button>
            </div>
          </div>
        `);
        container._keyGovernanceTemplate = rowFor({ metric: 'tokens', window: 'day', limitValue: '' });
        this._editingKeyModelsId = keyId;
        this._saveKeyModelsOverride = async () => {
          const readSelect = (el) => {
            if (!el) return '';
            const val = el.value || el.getAttribute('value') || el.querySelector('blora-option[selected], blora-option[active]')?.getAttribute('value') || '';
            return val;
          };
          const rows = [...container.querySelectorAll('[data-limit-row]')].map(row => {
            const metric = readSelect(row.querySelector('[data-field="metric"]'));
            const window = readSelect(row.querySelector('[data-field="window"]'));
            const value = Number(row.querySelector('[data-field="limitValue"]')?.value || 0);
            return { metric, window, limitValue: value, modelIds: [] };
          }).filter(item => item.limitValue > 0);
          try {
            const save = await fetch(`/api/user/api-keys/${keyId}/governance`, {
              method: 'PUT',
              headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({
                maxConcurrency: Number(document.getElementById('keyGovMaxConcurrency')?.value || 0) || null,
                maxSessions: Number(document.getElementById('keyGovMaxSessions')?.value || 0) || null,
                sessionIdleTtlSeconds: Number(document.getElementById('keyGovSessionTtl')?.value || 1800) || 1800,
                noQueue: document.getElementById('keyGovNoQueue')?.checked === true,
                limits: rows
              })
            });
            if (save.ok) {
              this.closeModals();
              this._saveKeyModelsOverride = null;
              this.loadApiKeys();
              this.showToast?.(t('保存成功'), 'success');
            } else {
              const err = await save.json().catch(() => ({}));
              alert(err.error || t('保存失败'));
            }
          } catch (error) { alert(error.message || t('保存失败')); }
        };
      } catch (error) {
        setHTML(container, `<p style="color:var(--destructive);text-align:center;padding:20px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    addKeyGovernanceLimit() {
      const box = document.getElementById('keyGovLimits');
      const container = document.getElementById('keyModelsContent');
      if (!box || !container?._keyGovernanceTemplate) return;
      box.insertAdjacentHTML('beforeend', container._keyGovernanceTemplate);
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
