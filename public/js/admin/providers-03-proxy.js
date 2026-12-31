// public/js/admin/providers-03-proxy.js — extracted provider admin methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _pluginQuotaModes: null,
    _pluginProviderExtensions: null,
    _pluginFormatOptions: null,

    async loadPluginQuotaModes() {
      try {
        const res = await fetch('/api/plugins/quota-modes');
        if (!res.ok) return;
        const data = await res.json().catch(() => ({}));
        this._pluginQuotaModes = Array.isArray(data.modes) ? data.modes : [];
        this._renderPluginQuotaModeOptions();
      } catch (_) { /* 插件服务未启用时静默 */ }
    },

    _renderPluginQuotaModeOptions() {
      const select = document.getElementById('providerQuotaMode');
      if (!select) return;
      const modes = Array.isArray(this._pluginQuotaModes) ? this._pluginQuotaModes : [];
      select.querySelectorAll('blora-option[data-plugin-quota-mode]').forEach(el => el.remove());
      for (const mode of modes) {
        if (!mode || !mode.value) continue;
        const option = document.createElement('blora-option');
        option.setAttribute('value', mode.value);
        option.setAttribute('data-plugin-quota-mode', mode.pluginId || 'plugin');
        option.textContent = mode.label || mode.value;
        select.appendChild(option);
      }
    },

    _ensurePluginQuotaModes() {
      this._renderPluginQuotaModeOptions();
      if (this._pluginQuotaModes === null) {
        this.loadPluginQuotaModes();
      }
    },

    _getPluginQuotaMode(mode) {
      if (!mode || !Array.isArray(this._pluginQuotaModes)) return null;
      return this._pluginQuotaModes.find(item => item.value === mode) || null;
    },

    async loadPluginProviderExtensions() {
      try {
        const res = await fetch('/api/plugins/provider-extensions');
        if (!res.ok) return;
        const data = await res.json().catch(() => ({}));
        this._pluginProviderExtensions = {
          formats: Array.isArray(data.formats) ? data.formats : [],
          keyModes: Array.isArray(data.keyModes) ? data.keyModes : [],
          modelSources: Array.isArray(data.modelSources) ? data.modelSources : [],
          billingRateParsers: Array.isArray(data.billingRateParsers) ? data.billingRateParsers : [],
          proxyResolvers: Array.isArray(data.proxyResolvers) ? data.proxyResolvers : [],
          credentialImporters: Array.isArray(data.credentialImporters) ? data.credentialImporters : []
        };
        this._pluginFormatOptions = this._pluginProviderExtensions.formats;
        this._renderPluginProviderExtensionOptions();
      } catch (_) { /* 插件服务未启用时静默 */ }
    },

    _renderPluginProviderExtensionOptions() {
      const ext = this._pluginProviderExtensions;
      if (!ext) return;
      const targets = [
        ['providerFormat', ext.formats, 'plugin-format'],
        ['providerKeyMode', ext.keyModes, 'plugin-key-mode'],
        ['providerModelSource', ext.modelSources, 'plugin-model-source'],
        ['providerBillingRatesParser', ext.billingRateParsers, 'plugin-billing-rate-parser'],
        ['providerProxyResolver', ext.proxyResolvers, 'plugin-proxy-resolver'],
        ['importCredentialImporter', ext.credentialImporters, 'plugin-credential-importer']
      ];
      for (const [id, list, attr] of targets) {
        const select = document.getElementById(id);
        if (!select) continue;
        select.querySelectorAll(`blora-option[data-${attr}]`).forEach(el => el.remove());
        for (const item of list || []) {
          if (!item || !item.value) continue;
          const option = document.createElement('blora-option');
          option.setAttribute('value', item.value);
          option.setAttribute(attr, item.pluginId || 'plugin');
          option.textContent = item.label || item.value;
          select.appendChild(option);
        }
      }
      const pending = this._pendingProviderFormValues;
      if (pending) {
        for (const [id, value] of Object.entries(pending)) {
          const el = document.getElementById(id);
          if (el && value) el.value = value;
        }
        this._pendingProviderFormValues = null;
        this._syncEndpointFormatOptions();
      }
    },

    _ensurePluginProviderExtensions() {
      this._renderPluginProviderExtensionOptions();
      if (this._pluginProviderExtensions === null) {
        this.loadPluginProviderExtensions();
      }
      if (Array.isArray(this._pluginFormatOptions)) {
        this._syncEndpointFormatOptions();
      }
    },

    _pluginFormatValues() {
      const builtins = ['openai', 'anthropic', 'responses', 'gemini'];
      const pluginFormats = (this._pluginProviderExtensions?.formats || [])
        .map(item => String(item.value || '').toLowerCase())
        .filter(Boolean);
      return [...builtins, ...pluginFormats.filter(v => !builtins.includes(v))];
    },

    _getProviderExtensionValues() {
      return {
        model_source: document.getElementById('providerModelSource')?.value || '',
        billing_rates_parser: document.getElementById('providerBillingRatesParser')?.value || '',
        proxy_resolver: document.getElementById('providerProxyResolver')?.value || ''
      };
    },

    _syncEndpointFormatOptions() {
      const select = document.getElementById('providerFormat');
      if (!select) return;
      const primaryFormat = select.value || 'openai';
      if (typeof this._renderProviderEndpointRows === 'function') {
        this._renderProviderEndpointRows();
      }
      if (select.value !== primaryFormat) select.value = primaryFormat;
      this._syncProviderEndpointPrimaryRow?.();
    },

    _providerKeyModeLabel(mode) {
      if (!mode || mode === 'fixed') return t('固定密钥（传统模式）');
      if (mode === 'script') return t('脚本刷新（动态密钥）');
      const entry = (this._pluginProviderExtensions?.keyModes || []).find(item => item.value === mode);
      return entry?.label || mode;
    },

    _isDynamicKeyMode(mode) {
      if (!mode || mode === 'fixed') return false;
      if (mode === 'script') return true;
      return (this._pluginProviderExtensions?.keyModes || []).some(item => item.value === mode);
    },

    _clearProviderEditorErrors() {
      this._providerEditorErrors = [];
      this._renderProviderEditorAlert();
      document.querySelectorAll('#addProviderModal .is-invalid').forEach(field => {
        field.classList.remove('is-invalid');
        field.removeAttribute('aria-invalid');
      });
    },

    _clearProviderFieldError(target) {
      const id = target?.id;
      if (!id || !this._providerEditorErrors.length) return;
      const remaining = this._providerEditorErrors.filter(error => error.field !== id);
      if (remaining.length === this._providerEditorErrors.length) return;
      this._providerEditorErrors = remaining;
      target.classList.remove('is-invalid');
      target.removeAttribute('aria-invalid');
      this._renderProviderEditorAlert();
    },

    _showProviderSaveError(message) {
      this._providerEditorErrors = [];
      const alert = document.getElementById('providerEditorAlert');
      if (alert) {
        alert.hidden = false;
        alert.innerHTML = `<strong>${escapeHtml(t('保存失败'))}</strong><p>${escapeHtml(message || t('请稍后重试'))}</p>`;
        const body = document.querySelector('#addProviderModal .provider-editor-body');
        if (body) body.scrollTop = 0;
      }
      this.showToast(message || t('保存失败'), 'error');
    },

    _isHttpUrl(value) {
      try {
        const url = new URL(String(value || ''));
        return url.protocol === 'http:' || url.protocol === 'https:';
      } catch (_) { return false; }
    },

    _isProxyUrl(value) {
      try {
        const url = new URL(String(value || ''));
        return ['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol);
      } catch (_) { return false; }
    },

    _validateProviderForm({ isCreate = false } = {}) {
      const errors = [];
      const add = (field, page, message) => errors.push({ field, page, message });
      const name = document.getElementById('providerName')?.value.trim() || '';
      const baseUrl = document.getElementById('providerBaseUrl')?.value.trim() || '';
      const modelsUrl = document.getElementById('providerModelsUrl')?.value.trim() || '';
      if (!name) add('providerName', 0, t('请填写供应商名称'));
      if (!baseUrl) add('providerBaseUrl', 0, t('请填写 Base URL'));
      else if (!this._isHttpUrl(baseUrl)) add('providerBaseUrl', 0, t('Base URL 需以 http:// 或 https:// 开头'));
      if (modelsUrl && !modelsUrl.startsWith('/') && !this._isHttpUrl(modelsUrl)) add('providerModelsUrl', 2, t('模型列表 URL 需为完整地址或以 / 开头'));
      const promoRules = this._readProviderMultiplierRulesFromDom();
      for (let i = 0; i < promoRules.length; i++) {
        const r = promoRules[i];
        const factor = Number(r.factor);
        if (r.factor === '' || !Number.isFinite(factor) || factor < 0.01 || factor > 100) {
          add('providerMultiplierRulesList', 0, t('临时倍率的系数须在 0.01–100 之间'));
          break;
        }
        const startDate = String(r.start_date || '').trim();
        const endDate = String(r.end_date || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
          add('providerMultiplierRulesList', 0, t('请填写完整的临时倍率起止日期'));
          break;
        }
        if (endDate < startDate) {
          add('providerMultiplierRulesList', 0, t('临时倍率的结束日期不能早于开始日期'));
          break;
        }
      }

      // 附加端点校验
      const primaryFormat = document.getElementById('providerFormat')?.value || 'openai';
      const seenEndpointKeys = new Set();
      if (baseUrl) seenEndpointKeys.add(`${baseUrl.replace(/\/+$/, '').toLowerCase()}\u0000${primaryFormat}`);
      const endpointRows = [...document.querySelectorAll('#providerEndpointsList .provider-api-key-row[data-endpoint-index]')];
      for (const row of endpointRows) {
        const index = Number(row.dataset.endpointIndex);
        const url = (row.querySelector('.provider-endpoint-url')?.value || '').trim();
        if (!url) {
          add(`providerEndpointUrl-${index}`, 7, t('请填写端点 URL'));
          continue;
        }
        if (!this._isHttpUrl(url)) {
          add(`providerEndpointUrl-${index}`, 7, t('端点 URL 需以 http:// 或 https:// 开头'));
          continue;
        }
        const fmt = row.querySelector('.provider-endpoint-format')?.value || 'openai';
        const key = `${url.replace(/\/+$/, '').toLowerCase()}\u0000${fmt}`;
        if (seenEndpointKeys.has(key)) {
          add(`providerEndpointUrl-${index}`, 7, t('端点与主端点或其他端点重复'));
          continue;
        }
        seenEndpointKeys.add(key);
      }

      const keyMode = document.getElementById('providerKeyMode')?.value || 'fixed';
      const keyScript = document.getElementById('providerKeyScript')?.value || '';
      const keyInterval = parseInt(document.getElementById('providerKeyRefreshInterval')?.value, 10);
      if (keyMode === 'script' && !keyScript.trim()) add('providerKeyScript', 1, t('脚本模式下必须填写密钥刷新脚本'));
      if (this._isDynamicKeyMode(keyMode) && (!Number.isFinite(keyInterval) || keyInterval < 60)) add('providerKeyRefreshInterval', 1, t('刷新间隔不能少于 60 秒'));

      const quotaEnabled = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const quotaMode = document.getElementById('providerQuotaMode')?.value || 'script';
      if (quotaEnabled && quotaMode === 'cpa') {
        const managementUrl = document.getElementById('providerCpaManagementUrl')?.value.trim() || '';
        const managementKey = document.getElementById('providerCpaManagementKey')?.value.trim() || '';
        const authIndex = document.getElementById('providerCpaAuthIndex')?.value.trim() || '';
        const pluginId = document.getElementById('providerCpaPluginId')?.value.trim() || '';
        if (!managementUrl) add('providerCpaManagementUrl', 2, t('请填写 CPA 管理地址'));
        else if (!this._isHttpUrl(managementUrl)) add('providerCpaManagementUrl', 2, t('CPA 管理地址需以 http:// 或 https:// 开头'));
        if (!managementKey && !this._hasCpaManagementKey) add('providerCpaManagementKey', 2, t('请填写 CPA 管理密钥'));
        if (!authIndex) add('providerCpaAuthIndex', 2, t('请选择 CPA 账号'));
        if (['.', '..'].includes(pluginId)) add('providerCpaPluginId', 2, t('CPA 插件 ID 无效'));
      }
      if (quotaEnabled && quotaMode === 'magpie') {
        const url = document.getElementById('providerMagpieGatewayUrl')?.value.trim() || '';
        const key = document.getElementById('providerMagpieGatewayKey')?.value.trim() || '';
        if (!url) add('providerMagpieGatewayUrl', 2, t('请填写 Magpie 网关地址'));
        else if (!this._isHttpUrl(url)) add('providerMagpieGatewayUrl', 2, t('Magpie 网关地址需以 http:// 或 https:// 开头'));
        if (!key && !this._hasMagpieGatewayKey) add('providerMagpieGatewayKey', 2, t('请填写 Magpie 网关 Key'));
      }
      if (quotaEnabled && this._getPluginQuotaMode(quotaMode)) {
        try { this._collectPluginQuotaConfigFields(quotaMode); } catch (error) {
          add('providerPluginQuotaFields', 2, error.message);
        }
      }
      if (quotaEnabled && (quotaMode === 'ark_inference' || quotaMode === 'ark_afp')) {
        const accessKey = document.getElementById('providerArkAccessKey')?.value.trim() || '';
        const secretKey = document.getElementById('providerArkSecretKey')?.value.trim() || '';
        const region = document.getElementById('providerArkRegion')?.value.trim() || '';
        const service = document.getElementById('providerArkService')?.value.trim() || '';
        const action = document.getElementById('providerArkAction')?.value.trim() || '';
        const params = document.getElementById('providerArkParams')?.value.trim() || '{}';
        if (!accessKey) add('providerArkAccessKey', 2, t('请填写火山方舟 Access Key'));
        if (isCreate && !secretKey) add('providerArkSecretKey', 2, t('请填写火山方舟 Secret Key'));
        if (!region) add('providerArkRegion', 2, t('请填写火山方舟 Region'));
        if (!service) add('providerArkService', 2, t('请填写火山方舟 Service'));
        if (!action) add('providerArkAction', 2, t('请填写火山方舟 Action'));
        try { JSON.parse(params || '{}'); } catch (_) { add('providerArkParams', 2, t('火山方舟请求参数需为有效 JSON')); }
      }

      const proxy = this._collectProviderProxyFromForm();
      if (proxy.proxy_enabled && proxy.proxy_mode === 'single' && !proxy.proxy_use_system) {
        if (!proxy.proxy_url) add('providerProxyUrl', 3, t('请填写自定义代理地址'));
        else if (!this._isProxyUrl(proxy.proxy_url)) add('providerProxyUrl', 3, t('代理地址格式无效'));
      }

      return errors.sort((a, b) => a.page - b.page);
    },

    _applyProviderGatewayLock(provider) {
      const locked = !!(provider && provider.gateway_id);
      this._providerEditorGatewayLocked = locked;
      const gatewayName = provider?.gateway_name || '';
      const notice = document.getElementById('providerGatewayLockNotice');
      if (notice) {
        notice.hidden = !locked;
        notice.textContent = locked
          ? `${t('来自网关')}${gatewayName ? '：' + gatewayName : ''} · ${t('连接与密钥配置由网关统一管理，此处仅可修改本地名称、启用状态与备注')}`
          : '';
      }
      const lockedIds = ['providerBaseUrl', 'providerFormat', 'providerModelsUrl', 'providerBillingRatesUrl', 'providerKeyMode', 'providerKeyScript', 'providerKeyRefreshInterval', 'providerMacro_placeholder'];
      for (const id of lockedIds) {
        const el = document.getElementById(id);
        if (!el) continue;
        if (locked) {
          el.setAttribute('disabled', '');
          if ('disabled' in el) el.disabled = true;
        } else {
          el.removeAttribute('disabled');
          if ('disabled' in el) el.disabled = false;
        }
      }
      const lookupBtn = document.getElementById('lookupProviderBtn');
      if (lookupBtn) lookupBtn.hidden = locked;
      const keysList = document.getElementById('providerApiKeysList');
      if (keysList) {
        keysList.querySelectorAll('input, button, blora-switch').forEach(el => {
          if (locked) { el.setAttribute('disabled', ''); if ('disabled' in el) el.disabled = true; }
          else { el.removeAttribute('disabled'); if ('disabled' in el) el.disabled = false; }
        });
      }
      const addKeyBtn = document.getElementById('addProviderApiKeyBtn');
      if (addKeyBtn) addKeyBtn.hidden = locked;
      const addEndpointBtn = document.getElementById('addProviderEndpointBtn');
      if (addEndpointBtn) addEndpointBtn.hidden = locked;
      const addRuleBtn = document.getElementById('addProviderMultiplierRuleBtn');
      if (addRuleBtn) addRuleBtn.disabled = locked;
      const rulesList = document.getElementById('providerMultiplierRulesList');
      if (rulesList) {
        rulesList.querySelectorAll('input, button').forEach(el => {
          if (locked) { el.setAttribute('disabled', ''); if ('disabled' in el) el.disabled = true; }
          else { el.removeAttribute('disabled'); if ('disabled' in el) el.disabled = false; }
        });
      }
      const endpointsList = document.getElementById('providerEndpointsList');
      if (endpointsList) {
        endpointsList.querySelectorAll('input, button, blora-switch').forEach(el => {
          if (locked) { el.setAttribute('disabled', ''); if ('disabled' in el) el.disabled = true; }
          else { el.removeAttribute('disabled'); if ('disabled' in el) el.disabled = false; }
        });
      }
      // 启用状态与计费方式属于本地设置，始终允许修改
      for (const id of ['providerEnabled', 'providerBillingKind']) {
        const el = document.getElementById(id);
        if (!el) continue;
        el.removeAttribute('disabled');
        if ('disabled' in el) el.disabled = false;
      }
    },

    renderProviderMultiplierRules(rules = []) {
      const host = document.getElementById('providerMultiplierRulesList');
      if (!host) return;
      const list = Array.isArray(rules) ? rules : [];
      host.innerHTML = list.length ? list.map((item, index) => `
        <div data-provider-rule-index="${index}" style="display:flex;flex-wrap:wrap;align-items:flex-end;gap:8px;margin-bottom:8px;">
          <label style="display:flex;flex-direction:column;gap:4px;"><span style="font-size:12px;color:var(--muted-foreground);">${t('系数')}</span><input type="number" step="0.05" min="0.01" max="100" class="input provider-rule-factor" value="${escapeHtml(String(item.factor ?? '0.5'))}" placeholder="0.5" style="width:92px;"></label>
          <label style="display:flex;flex-direction:column;gap:4px;"><span style="font-size:12px;color:var(--muted-foreground);">${t('开始日期')}</span><input type="date" class="input provider-rule-start" value="${escapeHtml(String(item.start_date || '').slice(0, 10))}"></label>
          <label style="display:flex;flex-direction:column;gap:4px;"><span style="font-size:12px;color:var(--muted-foreground);">${t('结束日期')}</span><input type="date" class="input provider-rule-end" value="${escapeHtml(String(item.end_date || '').slice(0, 10))}"></label>
          <label style="display:flex;flex-direction:column;gap:4px;flex:1 1 150px;"><span style="font-size:12px;color:var(--muted-foreground);">${t('说明（可选）')}</span><input type="text" maxlength="120" class="input provider-rule-note" value="${escapeHtml(item.note || '')}" placeholder="${t('如：限时优惠')}"></label>
          <button type="button" class="blora-button" data-variant="ghost" data-size="sm" onclick="adminApp.removeProviderMultiplierRuleRow(${index})" aria-label="${t('删除')}">×</button>
        </div>`).join('') : `<div style="font-size:12px;color:var(--muted-foreground);">${t('未设置临时倍率')}</div>`;
    },

    _readProviderMultiplierRulesFromDom() {
      return [...document.querySelectorAll('#providerMultiplierRulesList [data-provider-rule-index]')].map(row => ({
        factor: (row.querySelector('.provider-rule-factor')?.value || '').trim(),
        start_date: row.querySelector('.provider-rule-start')?.value || '',
        end_date: row.querySelector('.provider-rule-end')?.value || '',
        note: (row.querySelector('.provider-rule-note')?.value || '').trim(),
      }));
    },

    addProviderMultiplierRuleRow() {
      const rules = this._readProviderMultiplierRulesFromDom();
      if (rules.length >= 50) return;
      const now = new Date();
      const pad = n => String(n).padStart(2, '0');
      const day = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      rules.push({ factor: '0.5', start_date: day(now), end_date: day(new Date(now.getTime() + 86400000)), note: '' });
      this.renderProviderMultiplierRules(rules);
      this._markProviderEditorDirty?.();
    },

    removeProviderMultiplierRuleRow(index) {
      const rules = this._readProviderMultiplierRulesFromDom();
      rules.splice(Number(index), 1);
      this.renderProviderMultiplierRules(rules);
      this._markProviderEditorDirty?.();
    },

    showAddProviderModal(source = 'panel') {
      this._initProviderEditorSession(source);
      this._ensurePluginQuotaModes();
      this._ensurePluginProviderExtensions();
      this._applyProviderGatewayLock(null);
      document.getElementById('providerModalTitle').textContent = t('添加供应商');
      document.getElementById('providerId').value = '';
      document.getElementById('providerName').value = '';
      document.getElementById('providerBaseUrl').value = '';
      document.getElementById('providerApiKey').value = '';
      document.getElementById('providerModelsUrl').value = '';
      document.getElementById('providerFormat').value = 'openai';
      const billingKindReset = document.getElementById('providerBillingKind');
      if (billingKindReset) billingKindReset.value = '';
      this._pendingProviderFormValues = null;
      document.getElementById('providerEnabled').value = 'true';
      const quotaEl = document.getElementById('providerQuotaEnabled');
      if (quotaEl) quotaEl.value = 'false';
      const quotaModeEl = document.getElementById('providerQuotaMode');
      if (quotaModeEl) quotaModeEl.value = 'script';
      const pluginQuotaConfigEl = document.getElementById('providerPluginQuotaConfig');
      if (pluginQuotaConfigEl) pluginQuotaConfigEl.value = '{}';
      this.togglePluginQuotaFields?.();
      document.getElementById('providerMagpieGatewayUrl').value = '';
      document.getElementById('providerMagpieGatewayKey').value = '';
      document.getElementById('providerMagpieKeyStatus').textContent = '';
      this._hasMagpieGatewayKey = false;
      document.getElementById('providerCpaManagementUrl').value = '';
      document.getElementById('providerCpaManagementKey').value = '';
      document.getElementById('providerCpaKeyStatus').textContent = '';
      this._hasCpaManagementKey = false;
      document.getElementById('providerCpaPluginId').value = '';
      this._resetCpaAccounts('');
      const scheduleEl = document.getElementById('providerQuotaScheduleEnabled');
      if (scheduleEl) scheduleEl.value = 'false';
      const scheduleIntervalEl = document.getElementById('providerQuotaScheduleInterval');
      if (scheduleIntervalEl) scheduleIntervalEl.value = '3600';
      this._setProviderQuotaScheduleMeta(null);
      this.toggleQuotaScheduleFields();
      const modelSyncEl = document.getElementById('providerModelSyncEnabled');
      if (modelSyncEl) modelSyncEl.value = 'false';
      const modelsDevIdEl = document.getElementById('providerModelsDevProviderId');
      if (modelsDevIdEl) modelsDevIdEl.value = '';
      this._setProviderModelSyncMeta(null);
      this.toggleProviderModelSyncFields();
      this.toggleArkQuotaConfig();
      const arkAccessEl = document.getElementById('providerArkAccessKey');
      if (arkAccessEl) arkAccessEl.value = '';
      const arkSecretEl = document.getElementById('providerArkSecretKey');
      if (arkSecretEl) arkSecretEl.value = '';
      const arkRegionEl = document.getElementById('providerArkRegion');
      if (arkRegionEl) arkRegionEl.value = 'cn-north-1';
      const arkServiceEl = document.getElementById('providerArkService');
      if (arkServiceEl) arkServiceEl.value = 'ark';
      const arkActionEl = document.getElementById('providerArkAction');
      if (arkActionEl) arkActionEl.value = 'GetInferenceUsage';
      const arkParamsEl = document.getElementById('providerArkParams');
      if (arkParamsEl) arkParamsEl.value = '{}';
      const codexConfigText = document.getElementById('providerCodexConfigText');
      if (codexConfigText) codexConfigText.value = '';
      const codexConfigFile = document.getElementById('providerCodexConfigFile');
      if (codexConfigFile) codexConfigFile.value = '';
      const codexImportSection = document.getElementById('codexQuotaImportSection');
      if (codexImportSection) codexImportSection.style.display = 'none';
      const notesEl = document.getElementById('providerNotes');
      if (notesEl) notesEl.value = '';
      const keyModeEl = document.getElementById('providerKeyMode');
      if (keyModeEl) keyModeEl.value = 'fixed';
      const keyScriptEl = document.getElementById('providerKeyScript');
      if (keyScriptEl) keyScriptEl.value = '';
      const keyIntervalEl = document.getElementById('providerKeyRefreshInterval');
      if (keyIntervalEl) keyIntervalEl.value = '3600';
      this._setProviderKeySelectMode('order');
      this.renderProviderApiKeysEditor([{ key: '', weight: 1, label: this._defaultKeyLabel(0) }]);
      this.renderProviderEndpointsEditor([]);
      this.renderProviderMultiplierRules([]);
      this.toggleKeyMode();
      for (const id of ['providerModelSource', 'providerBillingRatesParser', 'providerProxyResolver']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
      }

      this._setProviderProxyForm({
        proxy_enabled: false,
        proxy_mode: 'single',
        proxy_url: '',
        proxy_use_system: false
      });

      const ctModeEl = document.getElementById('providerContentTypeMode');
      if (ctModeEl) ctModeEl.value = 'hardcoded';
      const fwdHeadersEl = document.getElementById('providerForwardHeaders');
      if (fwdHeadersEl) fwdHeadersEl.value = 'true';
      const testUaEl = document.getElementById('providerTestUserAgent');
      if (testUaEl) testUaEl.value = '';

      this.toggleCodexQuotaImport();

      // 新建时初始化标签分配，避免脏状态
      this.renderProviderTagAssignment([]);
      this._setProviderFormSectionsOpen({});

      this.setProviderEditorPage(0);
      this.showModal('addProviderModal');
      this._updateProviderEditorSummary();
      this._focusProviderEditorFirstField();
      window.CrewPluginRuntime?.renderSlotsFor?.('admin-providers');
    },

    async lookupProviderInfo() {
      const providerName = document.getElementById('providerName').value.trim();
      if (!providerName) {
        this.showToast(t('请先输入供应商名称，再点击查询'), 'error');
        return;
      }

      try {
        const response = await fetch(`/api/admin/providers/lookup/${encodeURIComponent(providerName)}`);
        if (response.ok) {
          const info = await response.json();
          document.getElementById('providerName').value = info.name || providerName;
          if (info.base_url) document.getElementById('providerBaseUrl').value = info.base_url;
          document.getElementById('providerFormat').value = info.format || 'openai';
          this.showToast(t('已填充供应商信息'), 'success');
        } else {
          this.showToast(t('未在 models.dev 中找到该供应商，可手动填写'), 'info');
        }
      } catch (error) {
        console.error(t('查询供应商信息失败:'), error);
        this.showToast(t('查询失败'), 'error');
      }
    },

    editProvider(provider, source = 'panel') {
      this._initProviderEditorSession(source);
      this._ensurePluginQuotaModes();
      this._ensurePluginProviderExtensions();
      document.getElementById('providerModalTitle').textContent = t('编辑供应商');
      document.getElementById('providerId').value = provider.id;
      document.getElementById('providerName').value = provider.name;
      document.getElementById('providerBaseUrl').value = provider.base_url;
      document.getElementById('providerApiKey').value = '';
      document.getElementById('providerModelsUrl').value = provider.models_url || '';
      document.getElementById('providerBillingRatesUrl').value = provider.billing_rates_url || '';
      this.renderProviderMultiplierRules(provider.multiplier_rules || []);
      const billingKindEl = document.getElementById('providerBillingKind');
      if (billingKindEl) billingKindEl.value = provider.billing_kind || '';
      const modelSourceEl = document.getElementById('providerModelSource');
      if (modelSourceEl) modelSourceEl.value = provider.model_source || '';
      const billingParserEl = document.getElementById('providerBillingRatesParser');
      if (billingParserEl) billingParserEl.value = provider.billing_rates_parser || '';
      const proxyResolverEl = document.getElementById('providerProxyResolver');
      if (proxyResolverEl) proxyResolverEl.value = provider.proxy_resolver || '';
      document.getElementById('providerFormat').value = provider.format;
      this._pendingProviderFormValues = {
        providerFormat: provider.format || 'openai',
        providerKeyMode: provider.key_mode || 'fixed',
        providerModelSource: provider.model_source || '',
        providerBillingRatesParser: provider.billing_rates_parser || '',
        providerProxyResolver: provider.proxy_resolver || ''
      };
      document.getElementById('providerEnabled').value = provider.enabled.toString();
      const quotaEl = document.getElementById('providerQuotaEnabled');
      if (quotaEl) quotaEl.value = (provider.quota_enabled || false).toString();
      const quotaModeEl = document.getElementById('providerQuotaMode');
      if (quotaModeEl) quotaModeEl.value = provider.quota_mode || 'script';
      const pluginQuotaMode = this._getPluginQuotaMode(provider.quota_mode || 'script');
      const pluginQuotaConfigEl = document.getElementById('providerPluginQuotaConfig');
      if (pluginQuotaConfigEl && pluginQuotaMode) pluginQuotaConfigEl.value = provider.quota_script || '{}';
      document.getElementById('providerCpaManagementUrl').value = provider.cpa_management_url || '';
      document.getElementById('providerCpaManagementKey').value = '';
      const magpieUrl = document.getElementById('providerMagpieGatewayUrl');
      const magpieKey = document.getElementById('providerMagpieGatewayKey');
      if (magpieUrl) magpieUrl.value = provider.magpie_gateway_url || '';
      if (magpieKey) magpieKey.value = '';
      this._hasMagpieGatewayKey = !!provider.has_magpie_gateway_key;
      const magpieStatus = document.getElementById('providerMagpieKeyStatus');
      if (magpieStatus) magpieStatus.textContent = provider.has_magpie_gateway_key ? t('已配置，留空保留原值') : t('尚未配置');
      this._hasCpaManagementKey = !!provider.has_cpa_management_key;
      document.getElementById('providerCpaKeyStatus').textContent = this._hasCpaManagementKey ? t('已配置，留空保留原值') : t('尚未配置');
      let cpaConfig = {};
      if (provider.quota_mode === 'cpa') {
        try { cpaConfig = JSON.parse(provider.quota_script || '{}') || {}; } catch (_) { /* 保存时校验配置。 */ }
      }
      document.getElementById('providerCpaPluginId').value = typeof cpaConfig.plugin_id === 'string' ? cpaConfig.plugin_id : '';
      this._resetCpaAccounts(typeof cpaConfig.auth_index === 'string' ? cpaConfig.auth_index : '');
      const scheduleEl = document.getElementById('providerQuotaScheduleEnabled');
      if (scheduleEl) scheduleEl.value = (provider.quota_schedule_enabled || false).toString();
      const scheduleIntervalEl = document.getElementById('providerQuotaScheduleInterval');
      if (scheduleIntervalEl) scheduleIntervalEl.value = String(provider.quota_schedule_interval || 3600);
      this._setProviderQuotaScheduleMeta(provider);
      this.toggleQuotaScheduleFields();
      this.togglePluginQuotaFields?.();
      const modelSyncEl = document.getElementById('providerModelSyncEnabled');
      if (modelSyncEl) modelSyncEl.value = (provider.model_sync_enabled || false).toString();
      const modelsDevIdEl = document.getElementById('providerModelsDevProviderId');
      if (modelsDevIdEl) modelsDevIdEl.value = provider.models_dev_provider_id || '';
      this._setProviderModelSyncMeta(provider);
      this.toggleProviderModelSyncFields();
      const arkAccessEl = document.getElementById('providerArkAccessKey');
      if (arkAccessEl) arkAccessEl.value = provider.ark_access_key || '';
      const arkSecretEl = document.getElementById('providerArkSecretKey');
      if (arkSecretEl) arkSecretEl.value = '';
      const arkRegionEl = document.getElementById('providerArkRegion');
      if (arkRegionEl) arkRegionEl.value = provider.ark_region || 'cn-north-1';
      const arkServiceEl = document.getElementById('providerArkService');
      if (arkServiceEl) arkServiceEl.value = provider.ark_service || 'ark';
      const arkActionEl = document.getElementById('providerArkAction');
      if (arkActionEl) arkActionEl.value = provider.ark_usage_action || (provider.quota_mode === 'ark_afp' ? 'GetAFPUsage' : 'GetInferenceUsage');
      const arkParamsEl = document.getElementById('providerArkParams');
      if (arkParamsEl) arkParamsEl.value = typeof provider.ark_usage_params === 'string' ? provider.ark_usage_params : JSON.stringify(provider.ark_usage_params || {}, null, 2);
      this.toggleArkQuotaConfig();
      this.toggleCodexQuotaImport();
      const notesEl = document.getElementById('providerNotes');
      if (notesEl) notesEl.value = provider.notes || '';

      const keyModeEl = document.getElementById('providerKeyMode');
      if (keyModeEl) keyModeEl.value = provider.key_mode || 'fixed';
      const keyScriptEl = document.getElementById('providerKeyScript');
      if (keyScriptEl) keyScriptEl.value = provider.key_script || '';
      const keyIntervalEl = document.getElementById('providerKeyRefreshInterval');
      if (keyIntervalEl) keyIntervalEl.value = provider.key_refresh_interval || 3600;

      // 多 Key：详情接口返回完整列表；列表回退时只有 has_api_key
      this._setProviderKeySelectMode(provider.api_key_select_mode || 'order');
      let keyEntries = Array.isArray(provider.api_keys) ? provider.api_keys : null;
      if (!keyEntries || keyEntries.length === 0) {
        if (provider.api_key) {
          keyEntries = [{ key: provider.api_key, weight: 1, label: 'Key 1' }];
        } else if (provider.has_api_key) {
          // 无明文时放空占位，保存时若不填则后端保留原值
          keyEntries = [{ key: '', weight: 1, label: 'Key 1' }];
        } else {
          keyEntries = [{ key: '', weight: 1, label: 'Key 1' }];
        }
      }
      this.renderProviderApiKeysEditor(keyEntries);
      this.renderProviderEndpointsEditor(Array.isArray(provider.endpoints) ? provider.endpoints : []);
      this.toggleKeyMode();

      this._setProviderProxyForm(provider);

      const ctModeEl = document.getElementById('providerContentTypeMode');
      if (ctModeEl) ctModeEl.value = provider.content_type_mode || 'hardcoded';
      const fwdHeadersEl = document.getElementById('providerForwardHeaders');
      if (fwdHeadersEl) fwdHeadersEl.value = (provider.forward_headers !== false).toString();
      const testUaEl = document.getElementById('providerTestUserAgent');
      if (testUaEl) testUaEl.value = provider.test_user_agent || '';

      this.renderProviderTagAssignment(provider.tags || []);
      this._setProviderFormSectionsOpen({});
      this._applyProviderGatewayLock(provider);

      this.setProviderEditorPage(0);
      this.showModal('addProviderModal');
      this._updateProviderEditorSummary();
      this._focusProviderEditorFirstField();
      window.CrewPluginRuntime?.renderSlotsFor?.('admin-providers');
    },

    async saveProvider() {
      const idField = document.getElementById('providerId');
      const id = idField.value.trim();
      const name = document.getElementById('providerName').value;
      const base_url = document.getElementById('providerBaseUrl').value;
      const models_url = document.getElementById('providerModelsUrl').value;
      const format = document.getElementById('providerFormat').value;
      const enabled = document.getElementById('providerEnabled').value === 'true';
      const quota_enabled = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const quota_mode = document.getElementById('providerQuotaMode')?.value || 'script';
      const cpaManagementUrl = document.getElementById('providerCpaManagementUrl').value.trim();
      const cpaManagementKey = document.getElementById('providerCpaManagementKey').value.trim();
      const magpieGatewayUrl = document.getElementById('providerMagpieGatewayUrl')?.value.trim() || '';
      const magpieGatewayKey = document.getElementById('providerMagpieGatewayKey')?.value.trim() || '';
      const cpaConfig = quota_mode === 'cpa' ? {
        plugin_id: document.getElementById('providerCpaPluginId').value.trim(),
        auth_index: document.getElementById('providerCpaAuthIndex').value.trim()
      } : null;
      let pluginQuotaConfig;
      if (quota_mode !== 'cpa' && this._getPluginQuotaMode(quota_mode)) {
        try { pluginQuotaConfig = this._collectPluginQuotaConfigFields(quota_mode); } catch (error) {
          this.showToast(error.message, 'error');
          return;
        }
      }
      const quota_schedule_enabled = document.getElementById('providerQuotaScheduleEnabled')?.value === 'true';
      const quota_schedule_interval = parseInt(document.getElementById('providerQuotaScheduleInterval')?.value, 10) || 3600;
      const model_sync_enabled = document.getElementById('providerModelSyncEnabled')?.value === 'true';
      const models_dev_provider_id = (document.getElementById('providerModelsDevProviderId')?.value || '').trim();
      const notes = document.getElementById('providerNotes')?.value || '';
      const key_mode = document.getElementById('providerKeyMode')?.value || 'fixed';
      const key_script = document.getElementById('providerKeyScript')?.value || '';
      const key_refresh_interval = parseInt(document.getElementById('providerKeyRefreshInterval')?.value) || 3600;
      const extensionFields = this._getProviderExtensionValues();
      const proxyFields = this._collectProviderProxyFromForm();
      const content_type_mode = document.getElementById('providerContentTypeMode')?.value || 'hardcoded';
      const forward_headers = document.getElementById('providerForwardHeaders')?.value !== 'false';
      const test_user_agent = document.getElementById('providerTestUserAgent')?.value || '';
      const api_key_select_mode = this._getProviderKeySelectMode();
      const collectedKeys = this._collectProviderApiKeysFromForm();
      const isCreate = !id;

      const validationErrors = this._validateProviderForm({ isCreate });
      if (validationErrors.length) {
        this._showProviderEditorErrors(validationErrors);
        return;
      }

      const source = this._providerEditorSource || 'panel';
      const saveButton = document.getElementById('saveProviderBtn');
      this._providerEditorSaving = true;
      if (saveButton) {
        saveButton.disabled = true;
        setButtonLoading(saveButton, t('保存中...'));
      }

      try {
        const existingGatewayLocked = !!this._providerEditorGatewayLocked;
        const body = {
          name, base_url, format, enabled, quota_enabled, quota_mode, notes, key_mode, key_script,
          key_refresh_interval, content_type_mode, forward_headers, test_user_agent,
          quota_schedule_enabled, quota_schedule_interval,
          model_sync_enabled, models_dev_provider_id,
          api_key_select_mode,
          ark_access_key: document.getElementById('providerArkAccessKey')?.value.trim() || '',
          ark_secret_key: document.getElementById('providerArkSecretKey')?.value || '',
          ark_region: document.getElementById('providerArkRegion')?.value.trim() || 'cn-north-1',
          ark_service: document.getElementById('providerArkService')?.value.trim() || 'ark',
          ark_usage_action: document.getElementById('providerArkAction')?.value.trim() || (quota_mode === 'ark_afp' ? 'GetAFPUsage' : 'GetInferenceUsage'),
          ark_usage_params: document.getElementById('providerArkParams')?.value.trim() || '{}',
          ...extensionFields,
          ...proxyFields
        };
        if (cpaConfig) {
          body.quota_script = JSON.stringify(cpaConfig);
          body.cpa_management_url = cpaManagementUrl;
          if (cpaManagementKey) body.cpa_management_key = cpaManagementKey;
        }
        if (pluginQuotaConfig) {
          body.quota_script = JSON.stringify(pluginQuotaConfig || {});
        }
        if (quota_mode === 'magpie') {
          if (magpieGatewayUrl) body.magpie_gateway_url = magpieGatewayUrl;
          if (magpieGatewayKey) body.magpie_gateway_key = magpieGatewayKey;
        }
        if (id) body.id = id;
        body.models_url = models_url || '';
        body.billing_rates_url = document.getElementById('providerBillingRatesUrl')?.value.trim() || '';
        body.billing_kind = document.getElementById('providerBillingKind')?.value || '';
        if (!existingGatewayLocked) {
          body.multiplier_rules = this._readProviderMultiplierRulesFromDom().map(r => ({ factor: Number(r.factor), start_date: r.start_date, end_date: r.end_date, note: r.note }));
        }

        // 端点：只有实际改动过才提交，避免覆盖其他会话的并发修改；显式 [] 表示清空附加端点
        if (!existingGatewayLocked) {
          const collectedEndpoints = this._collectProviderEndpointsFromForm();
          const endpointsSignature = JSON.stringify(collectedEndpoints.map(this._endpointSignature));
          if (this._providerEndpointsTouched || endpointsSignature !== this._providerEndpointsBaseline) {
            body.endpoints = collectedEndpoints;
          }
          if (collectedKeys.length > 0) {
            body.api_keys = collectedKeys;
            body.api_key = collectedKeys[0].key;
          }
        }
        // 编辑时若全部 Key 留空：不传 api_keys，后端保留原密钥

        const response = await fetch('/api/admin/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

        if (response.ok) {
          const data = await response.json().catch(() => ({}));
          const providerId = id || data.id;
          if (providerId) {
            const tagIds = this._getSelectedProviderTagIds();
            try { await fetch(`/api/admin/providers/${providerId}/tags`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tagIds }) }); } catch (_) {}
          }
          const cached = (this._providerOptionsCache || []).find(p => String(p.id) === String(providerId));
          if (cached) cached.test_user_agent = test_user_agent;
          this._providerEditorDirty = false;
          this._updateProviderEditorDirty(false);
          this._providerEditorSaving = false;
          if (saveButton) {
            saveButton.disabled = false;
            clearButtonLoading(saveButton, t('保存'));
          }
          this._allowProviderClose = true;
          this.closeModals();
          this._allowProviderClose = false;
          if (source === 'library') {
            this.modelLibrary?.catalogChanged({ teams: true });
          } else {
            await this.loadProviders();
          }
          if (isCreate) {
            this.showProviderAddedSuccess(providerId, name);
          } else {
            const refresh = data.billing_rates_refresh;
            const refreshMessage = refresh?.failedSources?.length
              ? ' · 价格抓取失败'
              : refresh?.error
                ? ' · 价格抓取失败'
                : refresh?.updatedSources?.length
                  ? ' · 已刷新价格报价'
                  : '';
            this.showToast(t('供应商已保存') + refreshMessage, refresh?.error || refresh?.failedSources?.length ? 'warning' : 'success');
          }
        } else {
          const err = await response.json().catch(() => ({}));
          this._showProviderSaveError(err.error || t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存供应商失败:'), error);
        this._showProviderSaveError(error.message || t('保存失败'));
      } finally {
        this._providerEditorSaving = false;
        if (saveButton) {
          saveButton.disabled = false;
          clearButtonLoading(saveButton, t('保存'));
        }
      }
    },

    // 切换密钥模式显示/隐藏

    toggleKeyMode() {
      const mode = document.getElementById('providerKeyMode')?.value || 'fixed';
      const section = document.getElementById('keyScriptSection');
      if (section) {
        section.style.display = mode === 'script' ? 'block' : 'none';
      }
      const dynamic = this._isDynamicKeyMode(mode);
      const fixedSection = document.getElementById('providerFixedKeysSection');
      if (fixedSection) {
        fixedSection.style.opacity = dynamic ? '0.65' : '1';
      }
      const selectMode = document.getElementById('providerKeySelectModeWrap');
      if (selectMode) {
        selectMode.style.display = dynamic ? 'none' : 'flex';
      }
    },

    // 供应商代理表单：填充

    _setProviderProxyForm(provider = {}) {
      const enabled = !!(provider.proxy_enabled);
      // 历史数据仅有 proxy_enabled 时默认 pool；新建默认 single
      const mode = (provider.proxy_mode || (provider.proxy_enabled ? 'pool' : 'single')).toLowerCase() === 'pool'
        ? 'pool' : 'single';
      const useSystem = !!(provider.proxy_use_system);
      const url = provider.proxy_url || '';

      const proxyEnabledEl = document.getElementById('providerProxyEnabled');
      if (proxyEnabledEl) proxyEnabledEl.checked = enabled;

      document.querySelectorAll('input[name="providerProxyMode"]').forEach(r => {
        r.checked = r.value === mode;
      });

      const useSystemEl = document.getElementById('providerProxyUseSystem');
      if (useSystemEl) useSystemEl.checked = useSystem;

      const urlEl = document.getElementById('providerProxyUrl');
      if (urlEl) urlEl.value = url;

      this.toggleProviderProxyOptions();
    },

    // 供应商代理表单：收集

    _collectProviderProxyFromForm() {
      const proxy_enabled = document.getElementById('providerProxyEnabled')?.checked || false;
      const modeRadio = document.querySelector('input[name="providerProxyMode"]:checked');
      const proxy_mode = modeRadio?.value === 'pool' ? 'pool' : 'single';
      const proxy_use_system = document.getElementById('providerProxyUseSystem')?.checked || false;
      const proxy_url = document.getElementById('providerProxyUrl')?.value?.trim() || '';
      return { proxy_enabled, proxy_mode, proxy_use_system, proxy_url };
    },

    toggleProviderProxyOptions() {
      const enabled = document.getElementById('providerProxyEnabled')?.checked || false;
      const opts = document.getElementById('providerProxyOptions');
      if (opts) opts.style.display = enabled ? 'block' : 'none';
      if (enabled) this.toggleProviderProxyMode();
    },

    toggleProviderProxyMode() {
      const modeRadio = document.querySelector('input[name="providerProxyMode"]:checked');
      const mode = modeRadio?.value === 'pool' ? 'pool' : 'single';
      const single = document.getElementById('providerProxySingleOptions');
      const poolHint = document.getElementById('providerProxyPoolHint');
      if (single) single.style.display = mode === 'single' ? 'block' : 'none';
      if (poolHint) poolHint.style.display = mode === 'pool' ? 'block' : 'none';
      if (mode === 'single') this.toggleProviderProxyUseSystem();
    },

    toggleProviderProxyUseSystem() {
      const useSystem = document.getElementById('providerProxyUseSystem')?.checked || false;
      const urlGroup = document.getElementById('providerProxyUrlGroup');
      if (urlGroup) urlGroup.style.display = useSystem ? 'none' : 'block';
    },

    // 主端点行随顶部 Base URL / 格式同步

    onProviderPrimaryEndpointFieldChange() {
      this._syncProviderEndpointPrimaryRow();
    },

    // 列表/卡片：代理状态展示

    _formatProviderProxyDisplay(provider) {
      if (!provider.proxy_enabled) {
        return '<span style="color:var(--muted-foreground);font-size:12px;">' + t('关闭') + '</span>';
      }
      const mode = (provider.proxy_mode || 'pool').toLowerCase();
      if (mode === 'single') {
        if (provider.proxy_use_system) {
          return '<span style="font-size:12px;color:var(--purple);" title="' + t('使用系统设置中的代理') + '">' + t('🌐 系统代理') + '</span>';
        }
        const url = (provider.proxy_url || '').trim();
        if (!url) {
          return '<span style="color:var(--muted-foreground);font-size:12px;">' + t('未配置') + '</span>';
        }
        const short = url.length > 28 ? url.slice(0, 25) + '…' : url;
        return `<span style="font-size:12px;" title="${escapeHtml(url)}">🔗 ${escapeHtml(short)}</span>`;
      }
      // 代理池
      const proxyPool = this.parseProxyPool(provider.proxy_pool);
      const hasSubscription = !!(provider.proxy_subscription_url || '').trim();
      if (proxyPool.length === 0 && !hasSubscription) {
        return '<span style="font-size:12px;color:var(--info);" title="' + t('使用系统全局代理池') + '">' + t('🔄 全局池') + '</span>';
      }
      const tags = [];
      if (proxyPool.length > 0) {
        const healthyCount = proxyPool.filter(p => p.healthy !== false).length;
        tags.push(`${'<span title="' + t('手动添加的代理') + '">' + t('🔄')}${healthyCount}/${proxyPool.length}</span>`);
      }
      if (hasSubscription) {
        tags.push(`<span style="color:var(--info);" title="${escapeHtml(provider.proxy_subscription_url)}">${t('📡 订阅')}</span>`);
      }
      return `<span style="font-size:12px;">${tags.join(' ')}</span>`;
    },

    // 解析代理池 JSON

    parseProxyPool(proxyPool) {
      try {
        if (Array.isArray(proxyPool)) return proxyPool;
        if (typeof proxyPool === 'string') return JSON.parse(proxyPool);
        return [];
      } catch {
        return [];
      }
    },

    // ========== 系统代理 / 全局代理池管理 ==========

    async saveSystemProxy(e) {
      e.preventDefault();
      const applyAll = document.getElementById('systemProxyEnabled')?.checked || false;
      const url = document.getElementById('systemProxyUrl')?.value?.trim() || '';
      if (applyAll && !url) {
        alert(t('开启「为所有连接使用代理」时请填写代理地址'));
        return;
      }
      if (url && !/^(https?|socks4|socks5h?):\/\//i.test(url)) {
        alert(t('代理地址需以 http://、https://、socks4://、socks5:// 或 socks5h:// 开头'));
        return;
      }
      try {
        const res = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            // 语义：为所有连接使用代理（非「是否允许使用系统代理地址」）
            system_proxy_enabled: applyAll,
            system_proxy_url: url
          })
        });
        if (res.ok) {
          alert(t('代理设置已保存'));
        } else {
          alert(t('保存失败'));
        }
      } catch (err) {
        console.error(t('保存系统代理失败:'), err);
        alert(t('保存失败'));
      }
    },

    // 加载全局代理池设置

    async loadGlobalProxyPool() {
      try {
        const res = await fetch('/api/admin/settings');
        if (!res.ok) return;
        const settings = await res.json();

        const subUrl = settings['proxy_pool_subscription_url'] || '';
        const manualProxies = settings['proxy_pool_manual_proxies'] || [];

        document.getElementById('globalProxySubUrl').value = subUrl;
        this._globalProxyPool = manualProxies;
        this.renderGlobalProxyPoolList();
        this.checkGlobalProxyPoolStatus();

        // 系统单代理
        const sysEnabledEl = document.getElementById('systemProxyEnabled');
        if (sysEnabledEl) sysEnabledEl.checked = !!settings['system_proxy_enabled'];
        const sysUrlEl = document.getElementById('systemProxyUrl');
        if (sysUrlEl) sysUrlEl.value = settings['system_proxy_url'] || '';
      } catch (e) {
        console.error(t('加载全局代理池设置失败:'), e);
      }
    },

    // 保存全局代理池设置

    async saveGlobalProxyPool(e) {
      e.preventDefault();
      const subUrl = document.getElementById('globalProxySubUrl')?.value?.trim() || '';
      const manualProxies = this._globalProxyPool || [];

      try {
        const res = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            'proxy_pool_subscription_url': subUrl,
            'proxy_pool_manual_proxies': manualProxies
          })
        });
        if (res.ok) {
          alert(t('代理池设置已保存'));
          this.checkGlobalProxyPoolStatus();
        } else {
          alert(t('保存失败'));
        }
      } catch (e) {
        console.error(t('保存全局代理池设置失败:'), e);
        alert(t('保存失败'));
      }
    },

    // 渲染全局手动代理列表
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
