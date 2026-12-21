// public/js/admin/providers-02-batch.js — extracted batch methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
_bindProviderEditorEvents() {
      const dialog = document.getElementById('addProviderModal');
      if (!dialog || dialog.dataset.editorBound === 'true') return;
      dialog.dataset.editorBound = 'true';
      dialog.querySelectorAll('blora-select').forEach(select => {
        select.dataset.providerEditorValue = select.value;
      });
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
        // Opening/closing a custom select can emit input/change; only its value change is an edit.
        if (target.matches('blora-select')) {
          if (event.type === 'input') return;
          if (event.type === 'change' && target.value === target.dataset.providerEditorValue) return;
          target.dataset.providerEditorValue = target.value;
        }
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
      host.innerHTML = `${name ? `<strong>${escapeHtml(name)}</strong>` : `<span>${t('新供应商')}</span>`}<span class="blora-badge" data-variant="${enabled ? 'success' : 'danger'}">${t(enabled ? t('启用') : t('禁用'))}</span><span>${escapeHtml(formatDisplayName(format))}</span><span>${keyMode === 'script' ? t('脚本刷新（动态密钥）') : t('固定密钥（传统模式）')}</span>`;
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
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
