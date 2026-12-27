// public/js/app/api-keys-04-members.js — extracted API key methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    toggleKeySignatureMode() {
      // 开关继承和模板继承相互独立：inherit + 自定义模板仍然有效。
      this._updateKeySignaturePreview();
    },

    _updateKeySignaturePreview() {
      const preview = document.getElementById('keySignaturePreview');
      if (!preview) return;
      const mode = document.getElementById('keySignatureMode').value;
      const inherited = this._keySignatureInherited || { enabled: false, template: '' };
      const enabled = mode === 'inherit' ? inherited.enabled === true : mode === 'enable';
      const template = document.getElementById('keySignatureTemplate').value.trim() || inherited.template;
      if (!this._keySignatureUserEnabled && mode !== 'disable') {
        preview.textContent = mode === 'enable'
          ? t('预览：Key 强制开启，但用户总开关关闭，因此不会注入签名。')
          : t('预览：用户默认签名已关闭，不会注入签名；需要先在用户设置中开启。');
        return;
      }
      preview.textContent = this._signaturePreviewText(enabled, template);
    },

    async saveKeySignature() {
      if (this._currentSignatureKeyId == null || this._keySignatureSaving) return;
      const mode = document.getElementById('keySignatureMode').value;
      const template = document.getElementById('keySignatureTemplate').value.trim();
      const status = document.getElementById('keySignatureSaveStatus');
      if (template.length > 2000) {
        status.textContent = t('签名模板不能超过 2000 个字符');
        return;
      }
      const enabled = mode === 'inherit' ? null : mode === 'enable';
      const keyId = this._currentSignatureKeyId;
      this._keySignatureSaving = true;
      const button = document.querySelector('[onclick="app.saveKeySignature()"]');
      button.disabled = true;
      status.textContent = t('保存中...');
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/signature`, {
          method: 'PUT',
          headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ enabled, template: template || null })
        });
        const data = await res.json();
        if (!res.ok || data.success !== true || data.error) throw new Error(data.error || t('保存失败'));
        if (this._currentSignatureKeyId === keyId) this.closeModals();
        this.loadApiKeys();
      } catch (error) {
        status.textContent = error.message || t('保存失败，请稍后重试');
      } finally {
        this._keySignatureSaving = false;
        button.disabled = false;
      }
    },

    async toggleKeySwallowImages(keyId, swallowImages) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/swallow-images`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ swallow_images: !!swallowImages })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || t('操作失败'));
        }
        this.showToast(
          swallowImages
            ? t('已启用吞图：请求中的图片不会转发给上游供应商')
            : t('已关闭吞图'),
          'success'
        );
        await this.loadApiKeys();
      } catch (err) {
        console.error(t('切换吞图失败:'), err);
        this.showToast(err.message || t('切换吞图失败'), 'error');
      }
    },

    showKeyOptions(keyId) {
      const key = (this._lastApiKeys || []).find(item => Number(item.id) === Number(keyId));
      if (!key) return;
      this._currentOptionsKeyId = keyId;
      this._currentOptionsIsOwner = key.is_owner !== false;
      const oidcBlock = document.getElementById('keyOptionGithubOidcBlock');
      if (oidcBlock) oidcBlock.style.display = this._currentOptionsIsOwner ? '' : 'none';
      const oidcSwitch = document.getElementById('keyOptionGithubOidc');
      if (oidcSwitch) oidcSwitch.checked = key.github_oidc_enabled === true;
      const oidcRepos = document.getElementById('keyOptionGithubOidcRepos');
      if (oidcRepos) oidcRepos.value = Array.isArray(key.github_oidc_repositories) ? key.github_oidc_repositories.join(', ') : '';
      this.toggleGithubOidcFields('keyOptionGithubOidc', 'keyOptionGithubOidcReposWrap');
      const warning = document.getElementById('keyOptionQuotaWarning');
      const swallow = document.getElementById('keyOptionSwallowImages');
      const commands = document.getElementById('keyOptionCrewRouterCommands');
      if (warning) warning.checked = key.quota_warning_enabled === true;
      if (swallow) swallow.checked = key.swallow_images === true;
      if (commands) commands.checked = key.crewrouter_commands === true;
      const maskMode = key.mask_mode === 'on' || key.mask_mode === 'off' ? key.mask_mode : 'inherit';
      const maskSelect = document.getElementById('keyOptionMaskMode');
      if (maskSelect) maskSelect.value = maskMode;
      this._updateKeyMaskModeNote();
      this.showModal('keyOptionsModal');
    },

    async loadMaskingStatus() {
      if (this._maskingStatus !== undefined) return this._maskingStatus;
      try {
        const res = await fetch('/api/user/masking-status', { credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        this._maskingStatus = {
          enabled: res.ok && data.enabled === true,
          personalized: res.ok && data.personalized === true
        };
      } catch (_) {
        this._maskingStatus = { enabled: false, personalized: false };
      }
      return this._maskingStatus;
    },

    async _updateKeyMaskModeNote() {
      const note = document.getElementById('keyOptionMaskModeNote');
      if (!note) return;
      const mode = document.getElementById('keyOptionMaskMode')?.value || 'inherit';
      const status = await this.loadMaskingStatus();
      let text;
      if (mode === 'on') {
        text = t('强制启用：即使默认设置关闭，此 Key 的请求也会脱敏');
      } else if (mode === 'off') {
        text = t('强制关闭：即使默认设置开启，此 Key 的请求也按原文发送');
      } else {
        const source = status.personalized ? t('按我的个人设置') : t('按系统默认设置');
        text = `${t('当前默认设置')}（${source}）：${status.enabled ? t('开启') : t('关闭')}`;
      }
      note.textContent = text;
    },

    async saveKeyOptions() {
      const keyId = this._currentOptionsKeyId;
      if (!keyId) return;
      const settings = [
        ['quota-warning', 'quota_warning_enabled', document.getElementById('keyOptionQuotaWarning')?.checked === true],
        ['swallow-images', 'swallow_images', document.getElementById('keyOptionSwallowImages')?.checked === true],
        ['crewrouter-commands', 'crewrouter_commands', document.getElementById('keyOptionCrewRouterCommands')?.checked === true]
      ];
      try {
        for (const [endpoint, field, value] of settings) {
          const res = await fetch(`/api/user/api-keys/${keyId}/${endpoint}`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: value })
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.error || t('保存失败'));
          }
        }
        const maskMode = document.getElementById('keyOptionMaskMode')?.value || 'inherit';
        {
          const res = await fetch(`/api/user/api-keys/${keyId}/mask-mode`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mask_mode: maskMode })
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.error || t('保存失败'));
          }
        }
        if (this._currentOptionsIsOwner !== false) {
          const githubOidcEnabled = document.getElementById('keyOptionGithubOidc')?.checked === true;
          const repositories = document.getElementById('keyOptionGithubOidcRepos')?.value || '';
          const oidcRes = await fetch(`/api/user/api-keys/${keyId}/github-oidc`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: githubOidcEnabled, repositories })
          });
          if (!oidcRes.ok) {
            const oidcData = await oidcRes.json().catch(() => ({}));
            throw new Error(oidcData.error || t('保存失败'));
          }
        }
        this.closeModals();
        this.showToast(t('API Key 选项已保存'), 'success');
        await this.loadApiKeys();
      } catch (err) {
        this.showToast(err.message || t('保存 API Key 选项失败'), 'error');
      }
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
