/* Pure provider editor / quick-add form logic. Shared by browser UI and Node tests. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ProviderEditorLogic = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const BUILTIN_FORMATS = ['openai', 'anthropic', 'responses', 'gemini'];

  function normalizeBaseUrl(value) {
    return String(value == null ? '' : value).trim().replace(/\/+$/, '');
  }

  function isHttpUrl(value) {
    try {
      const url = new URL(String(value || '').trim());
      return (url.protocol === 'http:' || url.protocol === 'https:') && !!url.hostname;
    } catch (_) {
      return false;
    }
  }

  function toBool(value) {
    if (typeof value === 'boolean') return value;
    return String(value == null ? '' : value).toLowerCase() === 'true' || value === '1' || value === 'on';
  }

  function normalizeKeyEntries(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.map(entry => {
      if (typeof entry === 'string') return { key: entry.trim(), weight: 1 };
      if (!entry || typeof entry !== 'object') return null;
      const key = String(entry.key == null ? '' : entry.key).trim();
      const weight = Number(entry.weight);
      return {
        key,
        weight: Number.isFinite(weight) && weight > 0 ? weight : 1,
      };
    }).filter(entry => entry && entry.key);
  }

  function normalizeEndpoints(entries) {
    if (!Array.isArray(entries)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const url = normalizeBaseUrl(entry.url);
      if (!url) continue;
      const format = String(entry.format || 'openai').trim().toLowerCase() || 'openai';
      const label = String(entry.label || '').trim().slice(0, 50);
      const enabled = entry.enabled !== false;
      const signature = `${url}|${format}|${enabled}|${label}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      out.push({ url, format, enabled, label });
    }
    return out.slice(0, 16);
  }

  function normalizeMultiplierRulesInput(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.slice(0, 50).map(entry => ({
      factor: entry?.factor === '' || entry?.factor === null || entry?.factor === undefined ? '' : String(entry.factor),
      start_date: String(entry?.start_date || '').slice(0, 10),
      end_date: String(entry?.end_date || '').slice(0, 10),
      note: String(entry?.note || '').slice(0, 120),
    }));
  }

  function normalizeRulesForPayload(rules) {
    return normalizeMultiplierRulesInput(rules).map(rule => ({
      factor: Number(rule.factor),
      start_date: rule.start_date,
      end_date: rule.end_date,
      note: String(rule.note || '').trim(),
    }));
  }

  function defaultFormValues() {
    return {
      id: '',
      name: '',
      base_url: '',
      format: 'openai',
      billing_kind: '',
      enabled: true,
      notes: '',
      models_url: '',
      billing_rates_url: '',
      key_mode: 'fixed',
      key_script: '',
      key_refresh_interval: 3600,
      api_key_select_mode: 'order',
      api_keys: [{ key: '', weight: 1 }],
      model_sync_enabled: false,
      models_dev_provider_id: '',
      model_source: '',
      billing_rates_parser: '',
      quota_enabled: false,
      quota_mode: 'script',
      quota_script: '',
      quota_schedule_enabled: false,
      quota_schedule_interval: 3600,
      cpa_management_url: '',
      cpa_management_key: '',
      cpa_plugin_id: '',
      cpa_auth_index: '',
      magpie_gateway_url: '',
      magpie_gateway_key: '',
      ark_access_key: '',
      ark_secret_key: '',
      ark_region: 'cn-north-1',
      ark_service: 'ark',
      ark_usage_action: 'GetInferenceUsage',
      ark_usage_params: '{}',
      proxy_enabled: false,
      proxy_mode: 'pool',
      proxy_url: '',
      proxy_use_system: false,
      proxy_resolver: '',
      test_user_agent: '',
      content_type_mode: 'hardcoded',
      forward_headers: true,
      endpoints: [],
      tags: [],
      multiplier_rules: [],
    };
  }

  function draftToFormValues(draft) {
    const values = defaultFormValues();
    if (!draft || typeof draft !== 'object') return values;
    values.name = String(draft.name || '');
    values.base_url = normalizeBaseUrl(draft.base_url || '');
    values.format = String(draft.format || 'openai').trim().toLowerCase() || 'openai';
    values.billing_kind = ['plan', 'payg'].includes(String(draft.billing_kind || '').toLowerCase()) ? String(draft.billing_kind).toLowerCase() : '';
    values.notes = String(draft.notes || '');
    values.models_url = String(draft.models_url || '');
    values.billing_rates_url = String(draft.billing_rates_url || '');
    values.api_keys = [{ key: String(draft.api_key || ''), weight: 1 }];
    values.enabled = draft.enabled !== false;
    if (draft.id) values.id = String(draft.id);
    if (draft.endpoints) values.endpoints = normalizeEndpoints(draft.endpoints);
    if (draft.multiplier_rules) values.multiplier_rules = normalizeMultiplierRulesInput(draft.multiplier_rules);
    if (Array.isArray(draft.tags)) values.tags = draft.tags.map(tag => typeof tag === 'object' ? tag.id : tag).filter(tag => tag != null);
    return values;
  }

  function detailToFormValues(detail) {
    const values = defaultFormValues();
    if (!detail || typeof detail !== 'object') return values;
    values.id = String(detail.id || '');
    values.name = String(detail.name || '');
    values.base_url = normalizeBaseUrl(detail.base_url || '');
    values.format = String(detail.format || 'openai').trim().toLowerCase() || 'openai';
    values.billing_kind = ['plan', 'payg'].includes(String(detail.billing_kind || '').toLowerCase()) ? String(detail.billing_kind).toLowerCase() : '';
    values.enabled = detail.enabled !== false;
    values.notes = String(detail.notes || '');
    values.models_url = String(detail.models_url || '');
    values.billing_rates_url = String(detail.billing_rates_url || '');
    values.key_mode = String(detail.key_mode || 'fixed');
    values.key_script = String(detail.key_script || '');
    values.key_refresh_interval = Number(detail.key_refresh_interval) || 3600;
    values.api_key_select_mode = String(detail.api_key_select_mode || 'order');
    let keys = normalizeKeyEntries(detail.api_keys);
    if (!keys.length) keys = [{ key: '', weight: 1 }];
    values.api_keys = keys;
    values.model_sync_enabled = detail.model_sync_enabled === true;
    values.models_dev_provider_id = String(detail.models_dev_provider_id || '');
    values.model_source = String(detail.model_source || '');
    values.billing_rates_parser = String(detail.billing_rates_parser || '');
    values.quota_enabled = detail.quota_enabled === true;
    values.quota_mode = String(detail.quota_mode || 'script');
    values.quota_script = typeof detail.quota_script === 'string'
      ? detail.quota_script
      : (detail.quota_script && typeof detail.quota_script === 'object' ? JSON.stringify(detail.quota_script, null, 2) : '');
    values.quota_schedule_enabled = detail.quota_schedule_enabled === true;
    values.quota_schedule_interval = Number(detail.quota_schedule_interval) || 3600;
    values.cpa_management_url = String(detail.cpa_management_url || '');
    values.cpa_management_key = '';
    values.magpie_gateway_url = String(detail.magpie_gateway_url || '');
    values.magpie_gateway_key = '';
    values.ark_access_key = String(detail.ark_access_key || '');
    values.ark_secret_key = '';
    values.ark_region = String(detail.ark_region || 'cn-north-1');
    values.ark_service = String(detail.ark_service || 'ark');
    values.ark_usage_action = String(detail.ark_usage_action || 'GetInferenceUsage');
    values.ark_usage_params = typeof detail.ark_usage_params === 'string'
      ? detail.ark_usage_params
      : JSON.stringify(detail.ark_usage_params || {}, null, 2);
    if (detail.quota_mode === 'cpa') {
      try {
        const config = typeof detail.quota_script === 'string' ? JSON.parse(detail.quota_script) : (detail.quota_script || {});
        values.cpa_plugin_id = typeof config.plugin_id === 'string' ? config.plugin_id : '';
        values.cpa_auth_index = typeof config.auth_index === 'string' ? config.auth_index : '';
      } catch (_) { /* keep raw text */ }
    }
    values.proxy_enabled = detail.proxy_enabled === true;
    values.proxy_mode = String(detail.proxy_mode || 'pool');
    values.proxy_url = String(detail.proxy_url || '');
    values.proxy_use_system = detail.proxy_use_system === true;
    values.proxy_resolver = String(detail.proxy_resolver || '');
    values.test_user_agent = String(detail.test_user_agent || '');
    values.content_type_mode = String(detail.content_type_mode || 'hardcoded');
    values.forward_headers = detail.forward_headers !== false;
    values.endpoints = normalizeEndpoints(detail.endpoints);
    values.multiplier_rules = normalizeMultiplierRulesInput(detail.multiplier_rules);
    values.tags = Array.isArray(detail.tags) ? detail.tags.map(tag => typeof tag === 'object' ? tag.id : tag).filter(tag => tag != null) : [];
    return values;
  }

  function validateProviderForm(values, options = {}) {
    const errors = [];
    const name = String(values?.name || '').trim();
    const baseUrl = normalizeBaseUrl(values?.base_url);
    if (!name) errors.push({ field: 'providerName', page: 0, message: '请输入供应商名称' });
    if (!baseUrl) errors.push({ field: 'providerBaseUrl', page: 0, message: '请输入 Base URL' });
    else if (!isHttpUrl(baseUrl)) errors.push({ field: 'providerBaseUrl', page: 0, message: 'Base URL 必须是有效的 HTTP(S) 地址' });
    const supported = new Set([...BUILTIN_FORMATS, ...(Array.isArray(options.extraFormats) ? options.extraFormats : [])]);
    const format = String(values?.format || '').trim().toLowerCase();
    if (!supported.has(format)) errors.push({ field: 'providerFormat', page: 0, message: 'API 格式无效' });
    const ratesUrl = String(values?.billing_rates_url || '').trim();
    if (ratesUrl && !isHttpUrl(ratesUrl)) errors.push({ field: 'providerBillingRatesUrl', page: 2, message: '价格目录 URL 格式无效' });
    const modelsUrl = String(values?.models_url || '').trim();
    if (modelsUrl && /^https?:\/\//i.test(modelsUrl) && !isHttpUrl(modelsUrl)) errors.push({ field: 'providerModelsUrl', page: 2, message: '模型列表 URL 格式无效' });
    for (const [index, endpoint] of (Array.isArray(values?.endpoints) ? values.endpoints : []).entries()) {
      const url = normalizeBaseUrl(endpoint?.url);
      if (url && !isHttpUrl(url)) errors.push({ field: `providerEndpointUrl-${index}`, page: 7, message: '附加端点 URL 格式无效' });
    }
    const quotaMode = String(values?.quota_mode || 'script');
    if (quotaMode !== 'cpa' && values?.quota_script && String(values.quota_script).trim()) {
      try {
        const parsed = JSON.parse(String(values.quota_script));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          errors.push({ field: 'providerQuotaScript', page: 2, message: '额度脚本配置必须是 JSON 对象' });
        }
      } catch (_) {
        // Plain JS script bodies are valid for the built-in script mode.
        if (quotaMode !== 'script') errors.push({ field: 'providerQuotaScript', page: 2, message: '插件额度配置必须是有效 JSON' });
      }
    }
    const rules = Array.isArray(values?.multiplier_rules) ? values.multiplier_rules : [];
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      const factor = Number(rule.factor);
      if (rule.factor === '' || rule.factor === null || !Number.isFinite(factor) || factor < 0.01 || factor > 100) {
        errors.push({ field: 'providerMultiplierFactor', page: 0, message: `第 ${i + 1} 条临时倍率的系数须在 0.01–100 之间` });
        break;
      }
      const startDate = String(rule.start_date || '').trim();
      const endDate = String(rule.end_date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        errors.push({ field: 'providerMultiplierRules', page: 0, message: `第 ${i + 1} 条临时倍率请填写完整的开始与结束日期` });
        break;
      }
      if (endDate < startDate) {
        errors.push({ field: 'providerMultiplierRules', page: 0, message: `第 ${i + 1} 条临时倍率的结束日期不能早于开始日期` });
        break;
      }
      if (String(rule.note || '').trim().length > 120) {
        errors.push({ field: 'providerMultiplierRules', page: 0, message: `第 ${i + 1} 条临时倍率的备注最多 120 个字符` });
        break;
      }
    }
    return errors;
  }

  function buildProviderPayload(values, options = {}) {
    const gatewayLocked = options.gatewayLocked === true;
    const id = String(values?.id || options.id || '').trim();
    const baseUrl = normalizeBaseUrl(values?.base_url);
    const format = String(values?.format || 'openai').trim().toLowerCase() || 'openai';
    const name = String(values?.name || '').trim();
    const body = {
      name,
      enabled: values?.enabled !== false,
      notes: String(values?.notes || ''),
      billing_kind: ['plan', 'payg'].includes(String(values?.billing_kind || '').toLowerCase()) ? String(values.billing_kind).toLowerCase() : '',
    };
    if (id) body.id = id;
    if (gatewayLocked) {
      // Gateway child providers only allow local presentation fields; inherited
      // connection/credential/quota fields must never be submitted as overrides.
      return body;
    }
    body.multiplier_rules = normalizeRulesForPayload(values?.multiplier_rules);
    body.base_url = baseUrl;
    body.format = format;
    body.models_url = String(values?.models_url || '').trim();
    body.billing_rates_url = String(values?.billing_rates_url || '').trim();
    body.key_mode = String(values?.key_mode || 'fixed');
    body.key_script = body.key_mode === 'fixed' ? '' : String(values?.key_script || '');
    body.key_refresh_interval = Math.max(1, parseInt(values?.key_refresh_interval, 10) || 3600);
    body.api_key_select_mode = String(values?.api_key_select_mode || 'order') === 'weight' ? 'weight' : 'order';
    const keys = normalizeKeyEntries(values?.api_keys);
    if (keys.length) {
      body.api_keys = keys;
      body.api_key = keys[0].key;
    }
    body.model_sync_enabled = values?.model_sync_enabled === true;
    body.models_dev_provider_id = String(values?.models_dev_provider_id || '').trim();
    body.model_source = String(values?.model_source || '').trim();
    body.billing_rates_parser = String(values?.billing_rates_parser || '').trim();
    body.quota_enabled = values?.quota_enabled === true;
    body.quota_mode = String(values?.quota_mode || 'script');
    body.quota_schedule_enabled = values?.quota_schedule_enabled === true;
    body.quota_schedule_interval = Math.max(60, parseInt(values?.quota_schedule_interval, 10) || 3600);
    if (body.quota_mode === 'cpa') {
      body.quota_script = JSON.stringify({
        plugin_id: String(values?.cpa_plugin_id || '').trim(),
        auth_index: String(values?.cpa_auth_index || '').trim(),
      });
      body.cpa_management_url = String(values?.cpa_management_url || '').trim();
      const cpaKey = String(values?.cpa_management_key || '').trim();
      if (cpaKey) body.cpa_management_key = cpaKey;
    } else {
      const quotaScript = String(values?.quota_script || '');
      if (quotaScript.trim()) body.quota_script = quotaScript;
    }
    if (body.quota_mode === 'magpie') {
      const magpieUrl = String(values?.magpie_gateway_url || '').trim();
      if (magpieUrl) body.magpie_gateway_url = magpieUrl;
      const magpieKey = String(values?.magpie_gateway_key || '').trim();
      if (magpieKey) body.magpie_gateway_key = magpieKey;
    }
    const arkAccess = String(values?.ark_access_key || '').trim();
    const arkSecret = String(values?.ark_secret_key || '').trim();
    if (arkAccess) body.ark_access_key = arkAccess;
    if (arkSecret) body.ark_secret_key = arkSecret;
    body.ark_region = String(values?.ark_region || 'cn-north-1').trim() || 'cn-north-1';
    body.ark_service = String(values?.ark_service || 'ark').trim() || 'ark';
    body.ark_usage_action = String(values?.ark_usage_action || 'GetInferenceUsage').trim() || 'GetInferenceUsage';
    body.ark_usage_params = String(values?.ark_usage_params || '{}').trim() || '{}';
    body.proxy_enabled = values?.proxy_enabled === true;
    body.proxy_mode = String(values?.proxy_mode || 'pool') === 'single' ? 'single' : 'pool';
    body.proxy_url = String(values?.proxy_url || '').trim();
    body.proxy_use_system = values?.proxy_use_system === true;
    body.proxy_resolver = String(values?.proxy_resolver || '').trim();
    body.test_user_agent = String(values?.test_user_agent || '').trim();
    body.content_type_mode = String(values?.content_type_mode || 'hardcoded') === 'passthrough' ? 'passthrough' : 'hardcoded';
    body.forward_headers = values?.forward_headers !== false;
    body.endpoints = normalizeEndpoints(values?.endpoints);
    return body;
  }

  function buildQuickAddCreateBody(values) {
    const body = {
      name: String(values?.name || '').trim(),
      base_url: normalizeBaseUrl(values?.base_url),
      format: String(values?.format || 'openai').trim().toLowerCase() || 'openai',
      enabled: true,
    };
    const modelsUrl = String(values?.models_url || '').trim();
    if (modelsUrl) body.models_url = modelsUrl;
    const notes = String(values?.notes || '').trim();
    if (notes) body.notes = notes;
    const billingKind = String(values?.billing_kind || '').toLowerCase();
    if (['plan', 'payg'].includes(billingKind)) body.billing_kind = billingKind;
    const key = String(values?.api_key || (Array.isArray(values?.api_keys) ? values.api_keys[0]?.key : '') || '').trim();
    if (key) body.api_key = key;
    return body;
  }

  function findDuplicateProviders(draft, providers) {
    const name = String(draft?.name || '').trim().toLowerCase();
    const baseUrl = normalizeBaseUrl(draft?.base_url).toLowerCase();
    if (!name && !baseUrl) return [];
    return (Array.isArray(providers) ? providers : []).filter(provider => {
      const pName = String(provider?.name || '').trim().toLowerCase();
      const pUrl = normalizeBaseUrl(provider?.base_url).toLowerCase();
      return (name && pName === name) || (baseUrl && pUrl === baseUrl);
    }).slice(0, 5).map(provider => ({
      id: String(provider.id || ''),
      name: String(provider.name || ''),
      base_url: String(provider.base_url || ''),
      format: String(provider.format || 'openai'),
    }));
  }

  return {
    BUILTIN_FORMATS,
    normalizeBaseUrl,
    isHttpUrl,
    toBool,
    normalizeMultiplierRulesInput,
    normalizeRulesForPayload,
    normalizeKeyEntries,
    normalizeEndpoints,
    defaultFormValues,
    draftToFormValues,
    detailToFormValues,
    validateProviderForm,
    buildProviderPayload,
    buildQuickAddCreateBody,
    findDuplicateProviders,
  };
});
