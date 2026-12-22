// public/js/admin/providers-04-quota-import.js — extracted quota-import methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
async resetQuotaScript() {
      const providerId = this._quotaProviderId;
      if (!providerId || !this._quotaScriptMode) return;
      if (this._quotaScriptMode === 'cpa') {
        document.getElementById('quotaScriptText').value = '{"plugin_id":"","auth_index":""}';
        return;
      }
      if (this._getPluginQuotaMode(this._quotaScriptMode)) {
        document.getElementById('quotaScriptText').value = '{}';
        return;
      }

      try {
        const res = await fetch(`/api/admin/providers/${providerId}/quota-script`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ script: '' })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('重置失败: '));
        // 重新加载默认脚本
        this.editQuotaScript();
      } catch (e) {
        alert(t('重置失败: ') + e.message);
      }
    },

    toggleArkQuotaConfig() {
      const mode = document.getElementById('providerQuotaMode')?.value;
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const section = document.getElementById('arkQuotaConfigSection');
      if (section) section.style.display = quotaOn && (mode === 'ark_inference' || mode === 'ark_afp') ? 'block' : 'none';
    },

    toggleCodexQuotaImport() {
      const mode = document.getElementById('providerQuotaMode')?.value;
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const cpaSection = document.getElementById('cpaQuotaConfigSection');
      if (cpaSection) cpaSection.style.display = quotaOn && mode === 'cpa' ? 'block' : 'none';
      const magpieSection = document.getElementById('magpieQuotaConfigSection');
      if (magpieSection) magpieSection.style.display = quotaOn && mode === 'magpie' ? 'block' : 'none';
      const section = document.getElementById('codexQuotaImportSection');
      const hint = document.getElementById('providerQuotaModeHint');
      const label = document.getElementById('providerQuotaAuthLabel');
      const authHint = document.getElementById('providerQuotaAuthHint');
      const textarea = document.getElementById('providerCodexConfigText');
      const isCodex = mode === 'codex_wham';
      const isGrok = mode === 'grok_billing';
      if (section) section.style.display = quotaOn && (isCodex || isGrok) ? 'block' : 'none';
      if (hint) {
        const hints = {
          cpa: this._cpaQuotaConfigHint(),
          magpie: t('通过 Magpie 网关 GET /v1/magpie/quotas?kept=1&holds=0 读取缓存额度；跨机器需开启局域网共享并使用有权限的网关 Key。'),
          grok_billing: t('SuperGrok 使用 ~/.grok/auth.json 查询订阅周池、按需额度和 prepaid credits，接口为非公开接口，字段可能变化'),
          commandcode: t('Command Code 使用供应商 API Key 调用 /alpha/* 接口查询 5 小时、每周与月度额度，Base URL 只取域名（官方为 https://api.commandcode.ai）；Go 套餐不含 API 权限，四个端点全部 404'),
          newapi: t('new-api / one-api 系站点使用令牌 Key 调用 /dashboard/billing/subscription 与 /usage 合并计算总额度与已用，Base URL 只取域名'),
          deepseek: t('DeepSeek 开放平台使用供应商 API Key 调用 /user/balance 查询账户余额，Base URL 只取域名（官方为 https://api.deepseek.com）。接口只返回当前余额，不返回历史用量'),
          openrouter: t('OpenRouter 先查账户 Credits（需要 Management Key），失败后回退 /api/v1/key 普通推理 Key；Base URL 只取域名（官方为 https://openrouter.ai）'),
          moonshot: t('Moonshot / Kimi 使用供应商 API Key 调用 /v1/users/me/balance 查询可用余额；国内站 api.moonshot.cn 为 CNY，国际站 api.moonshot.ai 为 USD'),
          siliconflow: t('SiliconFlow 使用供应商 API Key 调用 /v1/user/info 查询 totalBalance（充值 + 赠送）；国内站 api.siliconflow.cn 为 CNY，国际站 api.siliconflow.com 为 USD'),
          cursor: t('Cursor Pro 使用 User API Key（crsr_）兑换 accessToken，再查 api2.cursor.sh 的 GetCurrentPeriodUsage。套餐字段缺失时改用按模型花费汇总。接口非公开，与聊天 Base URL 无关'),
        };
        const pluginMode = this._getPluginQuotaMode(mode);
        hint.textContent = pluginMode
          ? (pluginMode.description || (t('由插件提供的供应商额度查询方式（插件：') + pluginMode.pluginId + '）'))
          : (hints[mode] || t('Codex WHAM 使用导入的 OAuth Token 查询 ChatGPT Codex 的 5 小时与 7 天窗口，接口为非公开接口，字段可能变化'));
      }
      if (label) label.textContent = isGrok ? 'SuperGrok auth.json' : 'Codex auth.json';
      if (authHint) authHint.innerHTML = isGrok
        ? t('文件通常位于') + ' <code>~/.grok/auth.json</code>' + t('，即 Linux/macOS 下的') + '<code>' + t('/home/你的用户名/.grok/auth.json') + '</code>' + t('。Token 会保存到当前供应商，请勿上传给第三方。')
        : t('文件通常位于') + ' <code>~/.codex/auth.json</code>' + t('，即 Linux/macOS 下的') + '<code>' + t('/home/你的用户名/.codex/auth.json') + '</code>' + t('。Token 会保存到当前供应商，请勿上传给第三方。');
      if (textarea) textarea.placeholder = isGrok ? '{"access_token":"...","user_id":"..."}' : '{"tokens":{"access_token":"...","refresh_token":"..."}}';
    },

    // 插件额度配置字段：显示在供应商编辑弹窗内（providerPluginQuotaFields）。
    _renderPluginQuotaConfigFields(mode, values = {}) {
      const container = document.getElementById('providerPluginQuotaFields');
      if (!container) return;
      const pluginMode = this._getPluginQuotaMode(mode);
      const fields = Array.isArray(pluginMode?.configFields) ? pluginMode.configFields : [];
      if (!pluginMode || !fields.length) {
        container.style.display = 'none';
        setHTML(container, '');
        return;
      }
      let parsed = values && typeof values === 'object' && !Array.isArray(values) ? values : {};
      if (typeof values === 'string') {
        try { parsed = JSON.parse(values) || {}; } catch (_) { parsed = {}; }
      }
      container.style.display = 'block';
      const html = fields.map(field => {
        const key = `pluginQuota_${field.key}`;
        const current = parsed[field.key] !== undefined ? parsed[field.key] : (field.default !== undefined ? field.default : '');
        const label = escapeHtml(field.label || field.key) + (field.required ? ' *' : '');
        const desc = field.description ? `<small style="display:block;color:var(--muted-foreground);margin-top:4px;">${escapeHtml(field.description)}</small>` : '';
        if (field.options && field.options.length) {
          const opts = field.options.map(opt => {
            const val = opt && typeof opt === 'object' ? opt.value : opt;
            const text = opt && typeof opt === 'object' ? (opt.label ?? opt.value) : opt;
            return `<option value="${escapeHtml(String(val))}" ${String(current) === String(val) ? 'selected' : ''}>${escapeHtml(String(text))}</option>`;
          }).join('');
          return `<div class="form-group" data-plugin-quota-field="${escapeHtml(field.key)}"><label for="${key}">${label}</label><select class="select" id="${key}"><option value=""></option>${opts}</select>${desc}</div>`;
        }
        if (field.type === 'boolean') {
          return `<div class="form-group" data-plugin-quota-field="${escapeHtml(field.key)}"><label for="${key}">${label}</label><select class="select" id="${key}"><option value="true" ${current === true ? 'selected' : ''}>${t('启用')}</option><option value="false" ${current !== true ? 'selected' : ''}>${t('停用')}</option></select>${desc}</div>`;
        }
        if (field.type === 'textarea' || field.type === 'json' || field.type === 'array') {
          const text = field.type === 'string' ? String(current ?? '') : (typeof current === 'string' ? current : JSON.stringify(current ?? (field.type === 'array' ? [] : {}), null, 2));
          return `<div class="form-group" data-plugin-quota-field="${escapeHtml(field.key)}"><label for="${key}">${label}</label><textarea class="textarea textarea-mono" id="${key}" rows="4">${escapeHtml(text)}</textarea>${desc}</div>`;
        }
        const inputType = field.type === 'number' || field.type === 'integer' ? 'number' : (field.type === 'secret' ? 'password' : 'text');
        const attrs = [
          field.min !== undefined && (field.type === 'number' || field.type === 'integer') ? `min="${field.min}"` : '',
          field.max !== undefined && (field.type === 'number' || field.type === 'integer') ? `max="${field.max}"` : '',
          field.type === 'integer' ? 'step="1"' : (field.type === 'number' ? 'step="any"' : ''),
        ].filter(Boolean).join(' ');
        return `<div class="form-group" data-plugin-quota-field="${escapeHtml(field.key)}"><label for="${key}">${label}</label><input class="input" type="${inputType}" id="${key}" value="${escapeHtml(String(current ?? ''))}" ${attrs}>${desc}</div>`;
      }).join('');
      setHTML(container, `<div style="font-size:13px;font-weight:600;margin:12px 0 8px;">${escapeHtml(t('插件额度配置'))}</div>${html}`);
    },

    _collectPluginQuotaConfigFields(mode) {
      const pluginMode = this._getPluginQuotaMode(mode);
      const fields = Array.isArray(pluginMode?.configFields) ? pluginMode.configFields : [];
      if (!pluginMode || !fields.length) return undefined;
      const config = {};
      for (const field of fields) {
        const el = document.getElementById(`pluginQuota_${field.key}`);
        if (!el) continue;
        let value = el.value;
        if (field.type === 'number') {
          if (value === '') continue;
          value = Number(value);
        } else if (field.type === 'integer') {
          if (value === '') continue;
          value = parseInt(value, 10);
        } else if (field.type === 'boolean') {
          value = value === 'true';
        } else if (field.type === 'json' || field.type === 'array') {
          if (value.trim() === '') continue;
          try { value = JSON.parse(value); } catch (e) { throw new Error(`${field.label || field.key}: ${t('JSON 格式错误')}`); }
        }
        if (field.required && (value === '' || value === undefined || value === null)) {
          throw new Error(`${field.label || field.key}: ${t('必填项')}`);
        }
        config[field.key] = value;
      }
      return config;
    },

    togglePluginQuotaFields() {
      const mode = document.getElementById('providerQuotaMode')?.value;
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      if (!quotaOn) {
        const container = document.getElementById('providerPluginQuotaFields');
        if (container) container.style.display = 'none';
        return;
      }
      const existing = document.getElementById('providerPluginQuotaConfig')?.value;
      this._renderPluginQuotaConfigFields(mode, existing || '{}');
    },

    toggleQuotaScheduleFields() {
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const scheduleOn = document.getElementById('providerQuotaScheduleEnabled')?.value === 'true';
      const scheduleGroup = document.getElementById('providerQuotaScheduleGroup');
      const intervalGroup = document.getElementById('providerQuotaScheduleIntervalGroup');
      const modeGroup = document.getElementById('providerQuotaModeGroup');
      const meta = document.getElementById('providerQuotaScheduleMeta');
      if (scheduleGroup) scheduleGroup.style.display = quotaOn ? 'block' : 'none';
      if (intervalGroup) intervalGroup.style.display = quotaOn && scheduleOn ? 'block' : 'none';
      if (modeGroup) modeGroup.hidden = !quotaOn;
      if (meta) meta.style.display = quotaOn && meta.dataset.hasMeta === '1' ? 'block' : 'none';
    },

    _setProviderQuotaScheduleMeta(provider) {
      const meta = document.getElementById('providerQuotaScheduleMeta');
      if (!meta) return;
      if (!provider || !provider.quota_last_checked_at) {
        meta.textContent = '';
        meta.dataset.hasMeta = '';
        meta.style.display = 'none';
        return;
      }
      const checkedAt = new Date(provider.quota_last_checked_at);
      const timeText = Number.isNaN(checkedAt.getTime())
        ? String(provider.quota_last_checked_at)
        : CRTime.formatTime(checkedAt);
      if (provider.quota_last_ok) {
        const remaining = provider.quota_last_result?.remaining;
        meta.textContent = remaining != null
          ? `${t('上次定时查询：')}${timeText}${t('，剩余')}${remaining}`
          : `${t('上次定时查询：')}${timeText}${t('，成功')}`;
      } else {
        meta.textContent = `${t('上次定时查询：')}${timeText}${t('，失败')}${provider.quota_last_error ? ' — ' + provider.quota_last_error : ''}`;
      }
      meta.dataset.hasMeta = '1';
    },

    toggleProviderModelSyncFields() {
      const enabled = document.getElementById('providerModelSyncEnabled')?.value === 'true';
      const idGroup = document.getElementById('providerModelsDevIdGroup');
      const meta = document.getElementById('providerModelSyncMeta');
      if (idGroup) idGroup.style.display = enabled ? 'block' : 'none';
      if (meta) meta.style.display = enabled && meta.dataset.hasMeta === '1' ? 'block' : 'none';
    },

    _setProviderModelSyncMeta(provider) {
      const meta = document.getElementById('providerModelSyncMeta');
      if (!meta) return;
      if (!provider || !provider.model_sync_last_checked_at) {
        meta.textContent = '';
        meta.dataset.hasMeta = '';
        meta.style.display = 'none';
        return;
      }
      const checkedAt = new Date(provider.model_sync_last_checked_at);
      const timeText = Number.isNaN(checkedAt.getTime())
        ? String(provider.model_sync_last_checked_at)
        : CRTime.formatTime(checkedAt);
      if (provider.model_sync_last_ok) {
        const result = provider.model_sync_last_result || {};
        meta.textContent = `${t('上次自动同步：')}${timeText}${t('，新增 ')}${result.added || 0}${t('，禁用 ')}${result.disabled || 0}${t('，上游 ')}${result.upstream_count || 0}`;
      } else {
        meta.textContent = `${t('上次自动同步：')}${timeText}${t('，失败')}${provider.model_sync_last_error ? ' — ' + provider.model_sync_last_error : ''}`;
      }
      meta.dataset.hasMeta = '1';
    },

    _formatProviderModelSyncStatus(provider) {
      if (!provider?.model_sync_enabled) {
        return `<span style="color:var(--muted-foreground);font-size:12px;">${t('未开启')}</span>`;
      }
      const parts = [t('已开启')];
      if (provider.model_sync_last_checked_at) {
        const checkedAt = new Date(provider.model_sync_last_checked_at);
        parts.push(Number.isNaN(checkedAt.getTime()) ? String(provider.model_sync_last_checked_at) : CRTime.formatTime(checkedAt));
        if (provider.model_sync_last_ok === false) parts.push(t('失败'));
      }
      const color = provider.model_sync_last_ok === false ? 'var(--destructive)' : 'var(--success)';
      const title = provider.model_sync_last_error ? escapeHtml(provider.model_sync_last_error).replace(/"/g, '&quot;') : '';
      return `<span style="color:${color};font-size:12px;" title="${title}">${parts.join(' · ')}</span>`;
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
