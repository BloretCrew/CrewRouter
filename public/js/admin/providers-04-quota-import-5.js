// public/js/admin/providers-04-quota-import.js — extracted quota-import methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
handleProviderCodexConfigFileUpload(event) {
      const file = event.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (e) => { document.getElementById('providerCodexConfigText').value = e.target.result; };
      reader.readAsText(file);
    },

    async bindCodexQuotaToProvider() {
      const providerId = document.getElementById('providerId')?.value.trim();
      const text = document.getElementById('providerCodexConfigText')?.value.trim();
      const mode = document.getElementById('providerQuotaMode')?.value;
      const isGrok = mode === 'grok_billing';
      if (!providerId) { alert(`${t('请先保存供应商，再绑定')}${isGrok ? 'SuperGrok' : 'Codex'} OAuth`); return; }
      if (!text) { alert(t('请输入或上传 auth.json')); return; }
      let config;
      try { config = JSON.parse(text); } catch (error) { alert(t('JSON 格式错误: ') + error.message); return; }
      try {
        const response = await fetch(isGrok ? '/api/admin/import-grok' : '/api/admin/import-codex', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId, config })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) { alert(result.error || t('绑定失败')); return; }
        alert(`${isGrok ? 'SuperGrok' : 'Codex'}${t('OAuth 已绑定到当前供应商')}`);
        document.getElementById('providerCodexConfigText').value = '';
        document.getElementById('providerCodexConfigFile').value = '';
      } catch (error) { alert(t('绑定失败: ') + error.message); }
    },

    // OpenCode 配置导入

    showImportOpenCodeModal() {
      document.getElementById('openCodeConfigText').value = '';
      document.getElementById('openCodeConfigFile').value = '';
      document.getElementById('importPreview').style.display = 'none';
      clearChildren(document.getElementById('importPreviewContent'));
      this._ensurePluginProviderExtensions?.();
      const importerEl = document.getElementById('importCredentialImporter');
      if (importerEl) importerEl.value = '';

      this.showModal('importOpenCodeModal');
    },

    handleConfigFileUpload(event) {
      const file = event.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = (e) => {
        const content = e.target.result;
        document.getElementById('openCodeConfigText').value = content;
        this.previewConfig(content);
      };
      reader.readAsText(file);
    },

    previewConfig(content) {
      try {
        const config = JSON.parse(content);
        const preview = document.getElementById('importPreview');
        const previewContent = document.getElementById('importPreviewContent');

        let html = '';

        // Claude Code 格式（有 env 字段）
        if (config.env && typeof config.env === 'object') {
          const env = config.env;
          const key = env.ANTHROPIC_AUTH_TOKEN;
          const baseUrl = env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';

          html += `<p style="color: var(--foreground); margin-bottom: 8px;"><strong>${t('Claude Code 配置')}</strong></p>`;
          html += `<div style="margin-left: 12px; margin-bottom: 4px;">
            <span style="color: var(--success);">anthropic</span>
            <span style="color: var(--muted-foreground);"> — ${baseUrl}</span>
            ${key ? `<span style="color: var(--success);"> (${key.substring(0, 8)}****)</span>` : '<span style="color: var(--destructive);">' + t('(无 Key)') + '</span>'}
          </div>`;

          // 显示模型
          const modelKeys = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL'];
          const modelNames = [t('默认'), 'Haiku', 'Sonnet', 'Opus'];
          for (let i = 0; i < modelKeys.length; i++) {
            const modelId = env[modelKeys[i]];
            if (modelId) {
              html += `<div style="margin-left: 24px; color: var(--muted-foreground); font-size: 12px;">→ ${modelId} (${modelNames[i]})</div>`;
            }
          }
        } else {
          // OpenCode auth.json 格式
          html += '<p style="color: var(--foreground); margin-bottom: 8px;"><strong>OpenCode auth.json</strong></p>';
          let count = 0;
          for (const [id, entry] of Object.entries(config)) {
            if (entry && entry.key) {
              const masked = entry.key.substring(0, 8) + '****';
              html += `<div style="margin-left: 12px; margin-bottom: 4px;">
                <span style="color: var(--success);">${id}</span>
                <span style="color: var(--muted-foreground);"> — ${masked}</span>
              </div>`;
              count++;
            }
          }
          if (count === 0) {
            html += '<p style="color: var(--muted-foreground); margin-left: 12px;">' + t('未找到有效的 API Key') + '</p>';
          }
        }

        setHTML(previewContent, html);
        preview.style.display = 'block';
      } catch (error) {
        document.getElementById('importPreview').style.display = 'none';
      }
    },

    async importOpenCodeConfig() {
      const providerName = document.getElementById('importProviderName').value.trim();
      const text = document.getElementById('openCodeConfigText').value.trim();

      if (!providerName) { alert(t('请输入供应商名称')); return; }
      if (!text) { alert(t('请输入或上传配置内容')); return; }

      let config;
      try {
        config = JSON.parse(text);
      } catch (error) {
        alert(t('JSON 格式错误: ') + error.message);
        return;
      }

      // 验证格式
      const isClaudeCode = config.env && typeof config.env === 'object';
      const isOpenCode = Object.values(config).some(e => e && e.key);

      if (!isClaudeCode && !isOpenCode) {
        alert(t('未识别的配置格式'));
        return;
      }

      try {
        const credentialImporter = document.getElementById('importCredentialImporter')?.value || '';
        const response = await fetch('/api/admin/import-opencode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerName, config, ...(credentialImporter ? { credential_importer: credentialImporter } : {}) })
        });

        if (response.ok) {
          const result = await response.json();
          const { created, updated, models } = result.imported;
          let msg = `${t('导入成功!')}`;
          if (created > 0) msg += `${t('；新增: ')}${created}${t('个供应商')}`;
          if (updated > 0) msg += `${t('；更新: ')}${updated}${t('个供应商')}`;
          if (models > 0) msg += `${t('；模型: ')}${models}${t('个')}`;
          alert(msg);
          this.closeModals();
          this.loadProviders();
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('导入失败'));
        }
      } catch (error) {
        console.error(t('导入 OpenCode 配置失败:'), error);
        alert(t('导入失败'));
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
