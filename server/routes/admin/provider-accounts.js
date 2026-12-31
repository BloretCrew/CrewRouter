'use strict';

// 管理端 子路由：provider-accounts

const express = require('express');

const router = express.Router();

const crypto = require('crypto');
const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { normalizeMultiplierRulesInput } = require('../../utils/provider-multiplier-rules');
const keyRefresher = require('../../key-refresher');
const proxyPool = require('../../proxy-pool');
const { validateUrl, validateProviderUrl, upstreamUrl } = require('../../utils/url-validator');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const {
  normalizeProviderKeyEntries,
  getPrimaryApiKey,
  getApiKeySelectMode,
  normalizeKeysInput,
  toStorageFields,
  countProviderApiKeys
} = require('../../utils/provider-keys');
const {
  normalizeProviderEndpoints,
  countProviderEndpoints,
  normalizeEndpointsInput
} = require('../../utils/provider-endpoints');
const { normalizeTestUserAgent } = require('../../utils/model-test');
const { encryptSecret, decryptSecret } = require('../../utils/secret-crypto');
const {
  generateDefaultQuotaScript,
  queryProviderQuota,
  queryProviderQuotaPerKey,
  saveQuotaSnapshot,
  normalizeQuotaScheduleInterval
} = require('../../utils/provider-quota');

const { ensureKeyModeColumn, purgeModelsCompletely } = require('./shared');

/** 探测单个 Base URL：/models 推断路径优先，最后回退到 Base URL 本身 */
async function pingBaseUrl(baseUrl, headers) {
  const clean = baseUrl.replace(/\/+$/, '');
  const candidates = [upstreamUrl(clean, '/models')];
  if (!/\/v\d+(?:[a-z]+\d*)?\/?$/i.test(clean)) {
    candidates.push(`${clean}/models`);
  }

  for (const url of candidates) {
    const start = Date.now();
    try {
      const urlCheck = await validateProviderUrl(url);
      if (!urlCheck.ok) continue;
      const resp = await proxyPool.pinnedFetchValidated(urlCheck, {
        headers,
        signal: AbortSignal.timeout(5000),
        redirect: 'manual'
      });
      const latency = Date.now() - start;
      if (resp.ok) {
        return { ok: true, latency_ms: latency, url };
      }
      // 401/403 也算连通（只是鉴权问题）
      if (resp.status === 401 || resp.status === 403) {
        return { ok: true, latency_ms: latency, url, note: `HTTP ${resp.status} (鉴权)` };
      }
    } catch (e) {
      // 继续尝试下一个候选 URL
    }
  }

  // 所有候选都失败，用 base_url 做 TCP 连通性测试
  const start = Date.now();
  try {
    const urlCheck = await validateProviderUrl(clean);
    if (!urlCheck.ok) {
      return { ok: false, latency_ms: null, error: `Base URL 校验失败: ${urlCheck.error}` };
    }
    const resp = await proxyPool.pinnedFetchValidated(urlCheck, {
      headers,
      signal: AbortSignal.timeout(5000),
      redirect: 'manual'
    });
    const latency = Date.now() - start;
    return { ok: true, latency_ms: latency, url: clean, note: `HTTP ${resp.status}` };
  } catch (e) {
    const latency = Date.now() - start;
    return { ok: false, latency_ms: latency, error: e.message || '连接失败' };
  }
}

// 创建/更新供应商
router.post('/providers', requireAuth, requireProviderManager, auditMiddleware(
  (req) => req.body?.id ? ACTIONS.ADMIN_PROVIDER_UPDATE : ACTIONS.ADMIN_PROVIDER_CREATE,
  {
  resourceType: 'provider',
  resourceIdFrom: (req) => req.providerAuditId || req.body?.id || null,
  descriptionFrom: (req) => `${req.body?.id ? '更新' : '创建'}供应商「${req.body?.name || '-'}」`,
}), async (req, res) => {
  let { id, name, base_url, api_key, api_keys, api_key_select_mode, format, enabled, grp, models_url, billing_rates_url, quota_enabled, quota_mode, notes,
          key_mode, key_script, key_refresh_interval, proxy_enabled, proxy_mode, proxy_url, proxy_use_system,
          content_type_mode, forward_headers, test_user_agent, quota_schedule_enabled, quota_schedule_interval,
          model_sync_enabled, models_dev_provider_id, billing_kind,
          ark_access_key, ark_secret_key, ark_region, ark_service, ark_usage_action, ark_usage_params,
          magpie_gateway_url, magpie_gateway_key, multiplier_rules } = req.body;
  // 网关子供应商：连接与继承字段只读，仅允许改名称/启用/备注/计费方式等本地字段
  let gatewayChild = null;
  if (id) {
    try {
      const gwCheck = await pool.query('SELECT gateway_id FROM providers WHERE id = $1', [id]);
      if (gwCheck.rows[0]?.gateway_id) {
        const full = await pool.query('SELECT * FROM providers WHERE id = $1', [id]);
        gatewayChild = full.rows[0] || null;
      }
    } catch (_) { /* 旧库无 gateway_id 列 */ }
  }
  if (gatewayChild) {
    base_url = gatewayChild.base_url;
    format = gatewayChild.format;
    api_key = '';
    api_keys = null;
    models_url = gatewayChild.models_url || '';
    key_mode = 'fixed';
    key_script = '';
    quota_enabled = false;
    quota_mode = 'script';
    billing_rates_url = '';
    quota_schedule_enabled = false;
    model_sync_enabled = false;
    magpie_gateway_url = '';
    magpie_gateway_key = '';
    ark_access_key = '';
    ark_secret_key = '';
    ark_usage_action = 'GetInferenceUsage';
    ark_usage_params = '{}';
  }
  if (!name || !base_url) {
    return res.status(400).json({ error: '供应商名称和URL不能为空' });
  }
  if (format != null) {
    let supported = ['openai', 'anthropic', 'responses', 'gemini'].includes(String(format).trim().toLowerCase());
    try {
      if (!supported) supported = require('../../utils/provider-extension-registry').isSupportedFormat(format);
    } catch (_) { /* 忽略 */ }
    if (!supported) return res.status(400).json({ error: 'API 格式无效' });
  }
  const normalizedFormat = format != null ? String(format).trim().toLowerCase() : null;
  if (billing_rates_url != null) {
    if (typeof billing_rates_url !== 'string' || billing_rates_url.length > 1000) return res.status(400).json({ error: '价格目录 URL 最多 1000 个字符' });
    if (billing_rates_url.trim()) {
      let parsed;
      try { parsed = new URL(billing_rates_url.trim()); } catch { return res.status(400).json({ error: '价格目录 URL 格式无效' }); }
      if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search) return res.status(400).json({ error: '价格目录 URL 必须使用公共 HTTP(S) 地址，且不能包含用户信息或查询参数' });
      // 供应商价格目录与供应商上游同源，沿用同一私有上游白名单（如 Tailscale 内的 Magpie）。
      const checked = await validateProviderUrl(parsed.toString());
      if (!checked.ok) return res.status(400).json({ error: '价格目录 URL 无效: ' + checked.error });
    }
  }
  try {
    // 确保 key_mode 列存在（兼容迁移未完成的情况）
    await ensureKeyModeColumn();
    try {
      await pool.query("ALTER TABLE providers ADD COLUMN IF NOT EXISTS billing_rates_url VARCHAR(1000) NOT NULL DEFAULT ''");
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS api_keys JSONB DEFAULT NULL`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS api_key_select_mode VARCHAR(20) DEFAULT 'order'`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS endpoints JSONB DEFAULT '[]'::jsonb`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS proxy_mode VARCHAR(20) DEFAULT 'pool'`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS proxy_url TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS proxy_use_system BOOLEAN DEFAULT FALSE`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_mode VARCHAR(32) DEFAULT 'script'`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS magpie_gateway_url TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS magpie_gateway_key TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS cpa_management_url TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS cpa_management_key TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_access_key TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_secret_key TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_region VARCHAR(64) DEFAULT 'cn-north-1'`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_service VARCHAR(64) DEFAULT 'ark'`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_usage_action VARCHAR(64) DEFAULT 'GetInferenceUsage'`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_usage_params JSONB DEFAULT '{}'::jsonb`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS test_user_agent TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_schedule_enabled BOOLEAN DEFAULT FALSE`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_schedule_interval INTEGER DEFAULT 3600`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_last_checked_at TIMESTAMPTZ`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_last_ok BOOLEAN`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_last_result JSONB`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_last_error TEXT`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_enabled BOOLEAN DEFAULT FALSE`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS models_dev_provider_id VARCHAR(200) DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_last_checked_at TIMESTAMPTZ`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_last_ok BOOLEAN`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_last_result JSONB`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_last_error TEXT`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_source VARCHAR(64) DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS billing_rates_parser VARCHAR(64) DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS proxy_resolver VARCHAR(64) DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS billing_kind VARCHAR(16) NOT NULL DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS multiplier_rules JSONB DEFAULT '[]'::jsonb`);
      await pool.query(`ALTER TABLE providers ALTER COLUMN key_mode TYPE VARCHAR(64)`);
    } catch (_) { /* 迁移可能已完成 */ }

    // 有 id → 更新已有供应商；无 id → 生成随机 id 创建新供应商
    const providerId = id || crypto.randomUUID();
    req.providerAuditId = providerId;
    let isRegisteredKeyMode;
    try {
      isRegisteredKeyMode = require('../../utils/provider-extension-registry').isRegisteredKeyMode;
    } catch (_) {
      isRegisteredKeyMode = () => false;
    }
    const rawKeyMode = String(key_mode || 'fixed').trim().toLowerCase();
    const keyMode = rawKeyMode === 'fixed' || rawKeyMode === 'script' || isRegisteredKeyMode(rawKeyMode) ? rawKeyMode : 'fixed';
    const keyScript = keyMode === 'fixed' ? '' : (key_script || '');
    const keyRefreshInterval = parseInt(key_refresh_interval) || 3600;
    const selectMode = String(api_key_select_mode || 'order').toLowerCase() === 'weight' ? 'weight' : 'order';
    const finalProxyMode = String(proxy_mode || 'pool').toLowerCase() === 'single' ? 'single' : 'pool';
    const finalProxyUrl = typeof proxy_url === 'string' ? proxy_url.trim() : '';
    const finalProxyUseSystem = proxy_use_system === true || proxy_use_system === 'true';
    const normalizedQuotaMode = String(quota_mode || 'script').toLowerCase();
    let isKnownQuotaMode;
    try {
      isKnownQuotaMode = require('../../utils/quota-mode-registry').isKnownQuotaMode;
    } catch (_) {
      const builtinQuotaModes = ['opencode_go', 'codex_wham', 'grok_billing', 'ark_inference', 'ark_afp', 'commandcode', 'newapi', 'deepseek', 'openrouter', 'moonshot', 'siliconflow', 'cursor', 'cpa', 'magpie', 'script'];
      isKnownQuotaMode = mode => builtinQuotaModes.includes(mode);
    }
    const finalQuotaMode = isKnownQuotaMode(normalizedQuotaMode) ? normalizedQuotaMode : 'script';
    let pluginQuotaScript = null;
    if (finalQuotaMode !== 'cpa') {
      try {
        const quotaModeEntry = require('../../utils/quota-mode-registry').getQuotaMode(finalQuotaMode);
        if (quotaModeEntry) {
          let parsed = {};
          if (req.body?.quota_script !== undefined && req.body.quota_script !== null && String(req.body.quota_script).trim() !== '') {
            try { parsed = JSON.parse(String(req.body.quota_script)); } catch { return res.status(400).json({ error: '插件额度配置格式错误' }); }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return res.status(400).json({ error: '插件额度配置必须是 JSON 对象' });
          }
          const configError = require('../../utils/quota-mode-registry').validateConfig(parsed, quotaModeEntry.configFields);
          if (configError) return res.status(400).json({ error: configError });
          pluginQuotaScript = JSON.stringify(require('../../utils/quota-mode-registry').applyConfigDefaults(parsed, quotaModeEntry.configFields));
        }
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }
    const magpieUrlProvided = Object.hasOwn(req.body, 'magpie_gateway_url');
    const magpieUrl = typeof magpie_gateway_url === 'string' ? magpie_gateway_url.trim() : '';
    const magpieKey = typeof magpie_gateway_key === 'string' ? magpie_gateway_key.trim() : '';
    const existingMagpie = id ? await pool.query('SELECT magpie_gateway_url, magpie_gateway_key FROM providers WHERE id = $1', [id]) : { rows: [] };
    const savedMagpie = existingMagpie.rows[0] || {};
    const finalMagpieUrl = magpieUrl || savedMagpie.magpie_gateway_url || '';
    if (finalQuotaMode === 'magpie' && (quota_enabled === true || magpieUrl || magpieKey)) {
      let parsedMagpie;
      try { parsedMagpie = new URL(finalMagpieUrl); } catch { return res.status(400).json({ error: '请填写有效的 Magpie 网关地址' }); }
      if (!['http:', 'https:'].includes(parsedMagpie.protocol) || parsedMagpie.username || parsedMagpie.password || parsedMagpie.search || parsedMagpie.hash) {
        return res.status(400).json({ error: 'Magpie 网关地址必须是不带凭据、查询或片段的 HTTP(S) 地址' });
      }
      const checked = await validateProviderUrl(finalMagpieUrl);
      if (!checked.ok) return res.status(400).json({ error: `Magpie 网关地址安全校验失败: ${checked.error}` });
      if (!magpieKey && !savedMagpie.magpie_gateway_key) return res.status(400).json({ error: '请填写 Magpie 网关 Key' });
    }
    const encryptedMagpieKey = magpieKey ? encryptSecret(magpieKey) : '';
    let cpaQuotaScript = null;
    if (finalQuotaMode === 'cpa') {
      try {
        const config = require('../../utils/cpa-usage').parseCpaQuotaConfig(req.body.quota_script);
        cpaQuotaScript = JSON.stringify({ plugin_id: config.pluginId, auth_index: config.authIndex });
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }
    const cpaUrlProvided = Object.hasOwn(req.body, 'cpa_management_url');
    const cpaManagementUrl = typeof req.body.cpa_management_url === 'string' ? req.body.cpa_management_url.trim() : '';
    const cpaManagementKey = typeof req.body.cpa_management_key === 'string' ? req.body.cpa_management_key.trim() : '';
    if (finalQuotaMode === 'cpa') {
      try {
        const urlCheck = await require('../../utils/cpa-usage').validateCpaManagementUrl(cpaManagementUrl);
        if (!urlCheck.ok) return res.status(400).json({ error: `CPA 管理地址安全校验失败: ${urlCheck.error}` });
      } catch (_) { return res.status(400).json({ error: '请填写有效的 CPA HTTP(S) 管理地址' }); }
      const current = id ? await pool.query('SELECT cpa_management_key FROM providers WHERE id = $1', [id]) : { rows: [] };
      if (!cpaManagementKey && !current.rows[0]?.cpa_management_key) return res.status(400).json({ error: '请填写 CPA 管理密钥' });
    }
    const encryptedCpaKey = cpaManagementKey ? encryptSecret(cpaManagementKey) : '';
    const testUaProvided = Object.prototype.hasOwnProperty.call(req.body, 'test_user_agent');
    const finalTestUserAgent = normalizeTestUserAgent(test_user_agent);
    const scheduleProvided = Object.prototype.hasOwnProperty.call(req.body, 'quota_schedule_enabled')
      || Object.prototype.hasOwnProperty.call(req.body, 'quota_schedule_interval');
    const finalScheduleEnabled = quota_schedule_enabled === true || quota_schedule_enabled === 'true';
    const finalScheduleInterval = normalizeQuotaScheduleInterval(quota_schedule_interval);
    const modelSyncProvided = Object.prototype.hasOwnProperty.call(req.body, 'model_sync_enabled');
    const finalModelSyncEnabled = model_sync_enabled === true || model_sync_enabled === 'true';
    const modelsDevIdProvided = Object.prototype.hasOwnProperty.call(req.body, 'models_dev_provider_id');
    const finalModelsDevProviderId = typeof models_dev_provider_id === 'string'
      ? models_dev_provider_id.trim().slice(0, 200)
      : '';
    const billingKindProvided = Object.prototype.hasOwnProperty.call(req.body, 'billing_kind');
    const rawBillingKind = String(billing_kind || '').trim().toLowerCase();
    const finalBillingKind = ['plan', 'payg'].includes(rawBillingKind) ? rawBillingKind : '';

    const multiplierRulesProvided = Object.prototype.hasOwnProperty.call(req.body, 'multiplier_rules');
    let finalMultiplierRules = null;
    if (multiplierRulesProvided) {
      const normalizedRules = normalizeMultiplierRulesInput(req.body.multiplier_rules);
      if (!normalizedRules.ok) {
        return res.status(400).json({ error: normalizedRules.error, errors: normalizedRules.errors });
      }
      finalMultiplierRules = JSON.stringify(normalizedRules.rules);
    }

    // 多端点：仅在请求体显式包含 endpoints 时校验并写入，未触碰则保留原配置
    const endpointsProvided = !gatewayChild && Object.prototype.hasOwnProperty.call(req.body, 'endpoints');
    let finalEndpoints = null;
    if (endpointsProvided) {
      const normalized = normalizeEndpointsInput(req.body.endpoints, { baseUrl: base_url, format: normalizedFormat || 'openai' });
      if (!normalized.ok) {
        return res.status(400).json({ error: '端点配置无效', errors: normalized.errors });
      }
      finalEndpoints = JSON.stringify(normalized.endpoints);
    }

    // 多 Key：优先 api_keys 数组；否则单个 api_key
    const keyEntries = normalizeKeysInput(api_keys, api_key);
    const storage = keyEntries ? toStorageFields(keyEntries) : null;

    // 无新 Key 时保留原值
    const billingRatesUrlProvided = Object.prototype.hasOwnProperty.call(req.body, 'billing_rates_url');
    const billingRatesParserProvided = Object.prototype.hasOwnProperty.call(req.body, 'billing_rates_parser');
    let existing = null;
    if (id && (!storage || !billingRatesUrlProvided)) {
      const er = await pool.query('SELECT api_key, api_keys, enabled, billing_rates_url FROM providers WHERE id = $1', [id]);
      existing = er.rows[0] || null;
    }
    const finalBillingRatesUrl = billingRatesUrlProvided
      ? String(billing_rates_url || '').trim()
      : String(existing?.billing_rates_url || '').trim();
    const finalEnabled = enabled !== false;
    const encryptedStorage = storage && {
      api_key: encryptSecret(storage.api_key),
      api_keys: storage.api_keys?.map((entry) => ({ ...entry, key: encryptSecret(entry.key) })) || null
    };
    const finalApiKey = encryptedStorage
      ? encryptedStorage.api_key
      : (existing?.api_key || '');
    const finalApiKeys = encryptedStorage
      ? (encryptedStorage.api_keys ? JSON.stringify(encryptedStorage.api_keys) : null)
      : (existing?.api_keys != null ? JSON.stringify(normalizeProviderKeyEntries(existing).map((entry) => ({ ...entry, key: encryptSecret(entry.key) }))) : (finalApiKey ? JSON.stringify([{ key: finalApiKey, weight: 1 }]) : null));

    await pool.query(`
      INSERT INTO providers (id, name, base_url, api_key, api_keys, api_key_select_mode, format, enabled, grp, models_url, quota_enabled, quota_mode, notes,
                             key_mode, key_script, key_refresh_interval, proxy_enabled, proxy_mode, proxy_url, proxy_use_system,
                             content_type_mode, forward_headers, test_user_agent, ark_access_key, ark_secret_key, ark_region, ark_service, ark_usage_action, ark_usage_params,
                             quota_schedule_enabled, quota_schedule_interval, quota_script, cpa_management_url, cpa_management_key, endpoints,
                             model_sync_enabled, models_dev_provider_id,billing_rates_url,magpie_gateway_url,magpie_gateway_key,billing_kind,multiplier_rules)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $31, $32, $34, $35, $36, COALESCE($38::jsonb, '[]'::jsonb), $40, $41, $44, $46, $47, $49, COALESCE($51::jsonb, '[]'::jsonb))
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        base_url = EXCLUDED.base_url,
        api_key = CASE
          WHEN EXCLUDED.api_key IS NOT NULL AND EXCLUDED.api_key <> '' THEN EXCLUDED.api_key
          ELSE providers.api_key
        END,
        api_keys = CASE
          WHEN EXCLUDED.api_keys IS NOT NULL THEN EXCLUDED.api_keys
          ELSE providers.api_keys
        END,
        api_key_select_mode = EXCLUDED.api_key_select_mode,
        format = EXCLUDED.format,
        enabled = EXCLUDED.enabled,
        grp = EXCLUDED.grp,
        models_url = COALESCE(NULLIF(EXCLUDED.models_url, ''), providers.models_url),
        quota_enabled = EXCLUDED.quota_enabled,
        quota_mode = EXCLUDED.quota_mode,
        cpa_management_url = CASE WHEN $37 THEN EXCLUDED.cpa_management_url ELSE providers.cpa_management_url END,
        cpa_management_key = CASE WHEN EXCLUDED.cpa_management_key <> '' THEN EXCLUDED.cpa_management_key ELSE providers.cpa_management_key END,
        quota_script = CASE WHEN EXCLUDED.quota_mode = 'cpa' THEN EXCLUDED.quota_script ELSE providers.quota_script END,
        notes = EXCLUDED.notes,
        key_mode = EXCLUDED.key_mode,
        key_script = EXCLUDED.key_script,
        key_refresh_interval = EXCLUDED.key_refresh_interval,
        proxy_enabled = EXCLUDED.proxy_enabled,
        proxy_mode = EXCLUDED.proxy_mode,
        proxy_url = EXCLUDED.proxy_url,
        proxy_use_system = EXCLUDED.proxy_use_system,
        content_type_mode = EXCLUDED.content_type_mode,
        forward_headers = EXCLUDED.forward_headers,
        test_user_agent = CASE WHEN $30 THEN EXCLUDED.test_user_agent ELSE providers.test_user_agent END,
        ark_access_key = COALESCE(NULLIF(EXCLUDED.ark_access_key, ''), providers.ark_access_key),
        ark_secret_key = CASE WHEN EXCLUDED.ark_secret_key <> '' THEN EXCLUDED.ark_secret_key ELSE providers.ark_secret_key END,
        ark_region = EXCLUDED.ark_region,
        ark_service = EXCLUDED.ark_service,
        ark_usage_action = EXCLUDED.ark_usage_action,
        ark_usage_params = EXCLUDED.ark_usage_params,
        quota_schedule_enabled = CASE WHEN $33 THEN EXCLUDED.quota_schedule_enabled ELSE providers.quota_schedule_enabled END,
        quota_schedule_interval = CASE WHEN $33 THEN EXCLUDED.quota_schedule_interval ELSE providers.quota_schedule_interval END,
        model_sync_enabled = CASE WHEN $42 THEN EXCLUDED.model_sync_enabled ELSE providers.model_sync_enabled END,
        models_dev_provider_id = CASE WHEN $43 THEN EXCLUDED.models_dev_provider_id ELSE providers.models_dev_provider_id END,
        billing_rates_url = CASE WHEN $45 THEN EXCLUDED.billing_rates_url ELSE providers.billing_rates_url END,
        magpie_gateway_url = CASE WHEN $48 THEN EXCLUDED.magpie_gateway_url ELSE providers.magpie_gateway_url END,
        magpie_gateway_key = CASE WHEN EXCLUDED.magpie_gateway_key <> '' THEN EXCLUDED.magpie_gateway_key ELSE providers.magpie_gateway_key END,
        endpoints = CASE WHEN $39 THEN EXCLUDED.endpoints ELSE providers.endpoints END,
        billing_kind = CASE WHEN $50 THEN EXCLUDED.billing_kind ELSE providers.billing_kind END,
        multiplier_rules = CASE WHEN $52 THEN EXCLUDED.multiplier_rules ELSE providers.multiplier_rules END
    `, [providerId, name, base_url, finalApiKey || '', finalApiKeys, selectMode, normalizedFormat || 'openai', enabled !== false, grp || '',
        models_url || '', quota_enabled === true, finalQuotaMode, notes || '', keyMode, keyScript, keyRefreshInterval,
        proxy_enabled === true, finalProxyMode, finalProxyUrl, finalProxyUseSystem,
        content_type_mode || 'hardcoded', forward_headers !== false, finalTestUserAgent,
        ark_access_key || '', ark_secret_key || '', ark_region || 'cn-north-1', ark_service || 'ark',
        ark_usage_action || (finalQuotaMode === 'ark_afp' ? 'GetAFPUsage' : 'GetInferenceUsage'), ark_usage_params || '{}',
        testUaProvided, finalScheduleEnabled, finalScheduleInterval, scheduleProvided, cpaQuotaScript, cpaManagementUrl, encryptedCpaKey, cpaUrlProvided,
        finalEndpoints, endpointsProvided, finalModelSyncEnabled, finalModelsDevProviderId, modelSyncProvided, modelsDevIdProvided,
        finalBillingRatesUrl, billingRatesUrlProvided, finalMagpieUrl, encryptedMagpieKey, magpieUrlProvided,
        finalBillingKind, billingKindProvided, finalMultiplierRules, multiplierRulesProvided]);

    if (pluginQuotaScript !== null) {
      await pool.query('UPDATE providers SET quota_script = $1 WHERE id = $2', [pluginQuotaScript, providerId]);
    }

    // 插件供应商扩展字段：模型列表来源 / 价格目录解析 / 代理策略等（仅显式传入时更新）
    let hasExtensionRegistry = false;
    let extensionRegistry = null;
    try {
      extensionRegistry = require('../../utils/provider-extension-registry');
      hasExtensionRegistry = true;
    } catch (_) { /* 注册表不可用时忽略 */ }
    const extensionColumns = [
      ['model_source', name => hasExtensionRegistry && extensionRegistry.isRegisteredModelSource(name)],
      ['billing_rates_parser', name => hasExtensionRegistry && extensionRegistry.isRegisteredBillingRateParser(name)],
      ['proxy_resolver', name => hasExtensionRegistry && extensionRegistry.isRegisteredProxyResolver(name)],
      ['health_check', name => hasExtensionRegistry && extensionRegistry.isRegisteredHealthCheck(name)],
      ['key_check', name => hasExtensionRegistry && extensionRegistry.isRegisteredKeyCheck(name)],
      ['model_normalizer', name => hasExtensionRegistry && extensionRegistry.isRegisteredModelNormalizer(name)],
      ['error_classifier', name => hasExtensionRegistry && extensionRegistry.isRegisteredErrorClassifier(name)],
      ['retry_policy', name => hasExtensionRegistry && extensionRegistry.isRegisteredRetryPolicy(name)],
      ['price_override', name => hasExtensionRegistry && extensionRegistry.isRegisteredPriceOverride(name)],
      ['credential_exporter', name => hasExtensionRegistry && extensionRegistry.isRegisteredCredentialExporter(name)]
    ];
    const extensionColumnNames = extensionColumns.map(([column]) => column);
    try {
      for (const column of extensionColumnNames.slice(3)) {
        await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ${column} VARCHAR(64) DEFAULT ''`);
      }
    } catch (_) { /* 迁移可能已完成 */ }
    const extensionUpdates = [];
    const extensionValues = [];
    let finalBillingRatesParserValue = '';
    for (const [column, isValid] of extensionColumns) {
      if (!Object.hasOwn(req.body, column)) continue;
      const value = String(req.body[column] || '').trim().toLowerCase().slice(0, 64);
      const stored = isValid(value) ? value : '';
      if (column === 'billing_rates_parser') finalBillingRatesParserValue = stored;
      extensionUpdates.push(`${column} = $${extensionValues.length + 1}`);
      extensionValues.push(stored);
    }
    if (!Object.hasOwn(req.body, 'billing_rates_parser')) {
      let parserRow = { rows: [] };
      if (id) {
        try {
          parserRow = await pool.query('SELECT billing_rates_parser FROM providers WHERE id = $1', [id]);
        } catch (_) { /* 旧表结构可能尚未包含该列 */ }
      }
      finalBillingRatesParserValue = String(parserRow.rows[0]?.billing_rates_parser || '').trim().toLowerCase();
    }
    if (extensionUpdates.length) {
      extensionValues.push(providerId);
      try {
        await pool.query(`UPDATE providers SET ${extensionUpdates.join(', ')} WHERE id = $${extensionValues.length}`, extensionValues);
      } catch (extensionError) {
        Logger.warn('[供应商扩展字段] ' + providerId + ' 保存失败: ' + extensionError.message);
      }
    }

    // 注册/更新密钥刷新计划
    keyRefresher.registerProvider({ id: providerId, key_mode: keyMode, key_refresh_interval: keyRefreshInterval });

    let finalBillingRatesParser = String(finalBillingRatesParserValue || '').trim().toLowerCase();
    let billingRatesRefresh = null;
    if (!finalEnabled || (!finalBillingRatesUrl && !finalBillingRatesParser)) {
      try {
        await require('../../utils/automatic-billing-rates').clearProviderPriceSource(pool, providerId);
      } catch (clearError) {
        Logger.warn('[供应商价格目录] ' + providerId + ' 清理旧报价失败: ' + clearError.message);
      }
    } else if (billingRatesUrlProvided || billingRatesParserProvided || (existing?.enabled === false && finalEnabled)) {
      try {
        billingRatesRefresh = await require('../../utils/automatic-billing-rates').refreshConfiguredPriceSources(pool, { providerId });
      } catch (refreshError) {
        Logger.warn('[供应商价格目录] ' + providerId + ' 刷新失败: ' + refreshError.message);
        billingRatesRefresh = { error: refreshError.message };
      }
    }
    res._logBody = { id: providerId };
    res.json({ success: true, id: providerId, billing_rates_refresh: billingRatesRefresh });
  } catch (error) {
    Logger.error('[创建/更新供应商] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除供应商（级联清理该供应商下所有模型及其关联痕迹）
router.delete('/providers/:id', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_PROVIDER_DELETE, {
  resourceType: 'provider',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `删除供应商 #${req.params.id}`,
}), async (req, res) => {
  const providerId = req.params.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let exists;
    try {
      exists = await client.query('SELECT id, name, gateway_id FROM providers WHERE id = $1 FOR UPDATE', [providerId]);
    } catch (_) {
      exists = await client.query('SELECT id, name FROM providers WHERE id = $1 FOR UPDATE', [providerId]);
    }
    if (exists.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '供应商不存在' });
    }
    if (exists.rows[0].gateway_id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '该供应商由网关管理，请到网关中操作或删除整个网关' });
    }

    const modelsResult = await client.query(
      'SELECT id FROM models WHERE provider = $1',
      [providerId]
    );
    const modelIds = modelsResult.rows.map(r => r.id);
    const deletedModels = await purgeModelsCompletely(client, modelIds);

    // 用量记录上的供应商引用
    await client.query(
      'UPDATE usage_records SET provider_id = NULL WHERE provider_id = $1',
      [providerId]
    );

    await require('../../utils/automatic-billing-rates').clearProviderPriceSource(client, providerId);

    // 供应商本身（标签/模型库排序等表多有 ON DELETE CASCADE）
    await client.query('DELETE FROM providers WHERE id = $1', [providerId]);

    await client.query('COMMIT');

    keyRefresher.unregisterProvider(providerId);

    Logger.info(
      `[删除供应商] id=${providerId} name=${exists.rows[0].name}, 清理模型 ${deletedModels} 个`
    );
    res.json({ success: true, deletedModels });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    Logger.error('[删除供应商] 错误:', error);
    res.status(500).json({ error: '服务器错误: ' + error.message });
  } finally {
    client.release();
  }
});

// 手动刷新供应商密钥
router.post('/providers/:id/refresh-key', requireAuth, requireProviderManager, async (req, res) => {
  try {
    await ensureKeyModeColumn();
    // 先检查供应商是否存在及模式
    const check = await pool.query('SELECT id, key_mode, key_script FROM providers WHERE id = $1', [req.params.id]);
    if (check.rows.length === 0) {
      return res.status(404).json({ success: false, error: '供应商不存在' });
    }
    const p = check.rows[0];
    let pluginKeyEntry = null;
    try { pluginKeyEntry = require('../../utils/provider-extension-registry').getKeyMode(p.key_mode); } catch (_) { /* 忽略 */ }
    Logger.info(`[手动刷新密钥] provider=${p.id}, key_mode=${p.key_mode}, has_script=${!!(p.key_script && p.key_script.trim())}`);

    if (p.key_mode !== 'script' && !pluginKeyEntry) {
      return res.status(400).json({ success: false, error: `供应商当前密钥模式为「${p.key_mode || 'fixed'}」，需先在编辑页面切换为「脚本刷新」或插件密钥方式后再刷新` });
    }
    if (p.key_mode === 'script' && (!p.key_script || !p.key_script.trim())) {
      return res.status(400).json({ success: false, error: '密钥脚本为空，请先编辑脚本内容' });
    }

    // 插件 Key 校验方式：供应商配置了 key_check 时执行校验（不阻断刷新失败回退）
    let keyCheckResult = null;
    try {
      const full = (await pool.query('SELECT * FROM providers WHERE id = $1', [req.params.id])).rows[0];
      const ext = require('../../utils/provider-extension-registry');
      const keyCheck = full ? ext.getForProvider('keyChecks', full) : null;
      if (keyCheck) {
        const result = await keyCheck.check(full, {
          apiKey: getPrimaryApiKey(full || {}),
          signal: AbortSignal.timeout(15000),
        });
        keyCheckResult = result && typeof result === 'object'
          ? { ok: result.ok === true, valid: result.valid !== false, remaining: result.remaining ?? null, message: result.message || result.error || '' }
          : null;
      }
    } catch (error) {
      keyCheckResult = { ok: false, valid: true, remaining: null, message: String(error.message || error).slice(0, 300) };
    }
    const result = await keyRefresher.refreshProviderKey(req.params.id);
    if (result.success) {
      res.json({ success: true, expiresAt: result.expiresAt, ...(keyCheckResult ? { key_check: keyCheckResult } : {}) });
    } else {
      res.status(400).json({ success: false, error: result.error, ...(keyCheckResult ? { key_check: keyCheckResult } : {}) });
    }
  } catch (error) {
    Logger.error('[手动刷新密钥] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取所有 script 模式供应商的密钥刷新状态
router.get('/providers/refresh-status', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const status = await keyRefresher.getRefreshStatus();
    res.json(status);
  } catch (error) {
    Logger.error('[获取密钥刷新状态] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取单个供应商详情（含完整 API Keys，仅管理员编辑用）
// 须放在 /providers/refresh-status 等静态路径之后，避免被 :id 吃掉
router.get('/providers/:id', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM providers WHERE id = $1', [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }
    const p = result.rows[0];
    const entries = normalizeProviderKeyEntries(p);
    let tags = [];
    try {
      const tr = await pool.query(
        `SELECT t.id, t.name, t.color FROM provider_tags t
         JOIN provider_tag_assignments m ON m.tag_id = t.id
         WHERE m.provider_id = $1 ORDER BY t.sort_order ASC, t.name`,
        [p.id]
      );
      tags = tr.rows;
    } catch (_) { /* 标签表可能未创建 */ }

    let gatewayName = '';
    let gatewayLocked = false;
    if (p.gateway_id) {
      gatewayLocked = true;
      try {
        const gw = await pool.query('SELECT name FROM gateways WHERE id = $1', [p.gateway_id]);
        gatewayName = gw.rows[0]?.name || '';
      } catch (_) { /* 网关表可能尚未创建 */ }
    }
    const { cpa_management_key, magpie_gateway_key, ...publicProvider } = p;
    res.set('Cache-Control', 'no-store');
    res.json({
      ...publicProvider,
      gateway_locked: gatewayLocked,
      gateway_name: gatewayName,
      endpoints: normalizeProviderEndpoints(p).filter(e => !e.primary).map(({ index, primary, ...entry }) => ({ url: entry.url, format: entry.format, enabled: entry.enabled, label: entry.label })),
      endpoint_count: countProviderEndpoints(p),
      has_cpa_management_key: !!cpa_management_key,
      has_magpie_gateway_key: !!magpie_gateway_key,
      api_keys: entries,
      api_key: entries[0]?.key || p.api_key || '',
      api_key_select_mode: getApiKeySelectMode(p),
      api_key_count: entries.length,
      has_api_key: entries.length > 0,
      tags
    });
  } catch (error) {
    Logger.error('[获取供应商详情] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 切换供应商额度查询开关
router.post('/providers/:id/toggle-quota', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { enabled } = req.body;
    await pool.query('UPDATE providers SET quota_enabled = $1 WHERE id = $2', [!!enabled, req.params.id]);
    res.json({ success: true, quota_enabled: !!enabled });
  } catch (error) {
    Logger.error('[切换额度查询开关] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 切换供应商启用/禁用
router.post('/providers/:id/toggle-enabled', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_PROVIDER_TOGGLE, {
  resourceType: 'provider',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `切换供应商 #${req.params.id} 启用状态`,
  detailsFrom: (req) => ({ enabled: req.body?.enabled }),
}), async (req, res) => {
  try {
    const { enabled } = req.body;
    const nextEnabled = !!enabled;
    const updated = await pool.query('UPDATE providers SET enabled = $1 WHERE id = $2 RETURNING billing_rates_url, billing_rates_parser', [nextEnabled, req.params.id]);
    if (!nextEnabled) {
      try {
        await require('../../utils/automatic-billing-rates').clearProviderPriceSource(pool, req.params.id);
      } catch (clearError) {
        Logger.warn('[切换供应商启用状态] 价格报价清理失败: ' + clearError.message);
      }
    } else if (updated.rows[0]?.billing_rates_url || updated.rows[0]?.billing_rates_parser) {
      try {
        const refresh = await require('../../utils/automatic-billing-rates').refreshConfiguredPriceSources(pool, { providerId: req.params.id });
        res.json({ success: true, enabled: nextEnabled, billing_rates_refresh: refresh });
        return;
      } catch (refreshError) {
        Logger.warn('[切换供应商启用状态] 价格目录刷新失败: ' + refreshError.message);
      }
    }
    res.json({ success: true, enabled: nextEnabled });
  } catch (error) {
    Logger.error('[切换供应商启用状态] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 检测供应商连通性
router.get('/providers/:id/ping', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const providerResult = await pool.query('SELECT base_url, format, api_key, api_keys, api_key_select_mode, endpoints FROM providers WHERE id = $1', [req.params.id]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }
    const provider = providerResult.rows[0];
    const baseUrl = provider.base_url?.replace(/\/+$/, '');
    if (!baseUrl) {
      return res.json({ ok: false, latency_ms: null, error: '未配置 Base URL' });
    }

    const headers = { 'Content-Type': 'application/json' };
    const primaryKey = getPrimaryApiKey(provider);
    if (primaryKey) {
      headers['Authorization'] = `Bearer ${primaryKey}`;
    }

    // 插件健康检查：供应商配置了 health_check 时优先使用插件探测结果
    try {
      const fullProvider = (await pool.query('SELECT * FROM providers WHERE id = $1', [req.params.id])).rows[0] || provider;
      const ext = require('../../utils/provider-extension-registry');
      const pluginCheck = ext.getForProvider('healthChecks', fullProvider);
      if (pluginCheck) {
        try {
          const result = await pluginCheck.check({ ...fullProvider, api_key: primaryKey }, {
            signal: AbortSignal.timeout(15000),
            pingUrl: pingBaseUrl,
            provider: { ...fullProvider, api_key: primaryKey },
          });
          if (result && typeof result === 'object') {
            const healthy = result.ok === true;
            try {
              require('../../plugins/events').publish('provider.health.changed.v1', {
                providerId: fullProvider.id ?? req.params.id,
                health: healthy ? 'healthy' : 'unhealthy',
                statusCode: Number.isInteger(result.status_code) ? result.status_code : (healthy ? 200 : 0),
                observedAt: new Date().toISOString(),
              });
            } catch (_) { /* 事件不可用忽略 */ }
            return res.json({
              ok: healthy,
              latency_ms: Number.isFinite(Number(result.latency_ms)) ? Number(result.latency_ms) : null,
              url: result.url || fullProvider.base_url || null,
              ...(result.note ? { note: String(result.note).slice(0, 300) } : {}),
              ...(result.error ? { error: String(result.error).slice(0, 500) } : {}),
              plugin_health_check: pluginCheck.name,
            });
          }
        } catch (pluginError) {
          try {
            require('../../plugins/events').publish('provider.health.changed.v1', {
              providerId: fullProvider.id ?? req.params.id,
              health: 'unhealthy',
              statusCode: 0,
              observedAt: new Date().toISOString(),
            });
          } catch (_) { /* 事件不可用忽略 */ }
          return res.json({ ok: false, latency_ms: null, error: `插件健康检查失败: ${String(pluginError.message || pluginError).slice(0, 400)}`, plugin_health_check: pluginCheck.name });
        }
      }
    } catch (_) { /* 插件注册表不可用时回退内置探测 */ }

    const endpoints = normalizeProviderEndpoints(provider).filter(e => e.enabled !== false);
    const endpointResults = [];
    // 多端点：逐个端点探测；顶层字段保持与旧版一致（首个成功者）
    for (const endpoint of endpoints) {
      const endpointHeaders = { ...headers };
      if (primaryKey) {
        for (const key of Object.keys(endpointHeaders)) {
          if (key.toLowerCase() === 'authorization') delete endpointHeaders[key];
        }
        Object.assign(endpointHeaders, require('../../utils/request-policy').buildAuthHeaders(endpoint.format, primaryKey, { ...provider, api_key: primaryKey, format: endpoint.format }));
      }
      const probe = await pingBaseUrl(endpoint.url, endpointHeaders);
      const entry = {
        url: endpoint.url,
        format: endpoint.format,
        label: endpoint.primary ? 'Primary' : endpoint.label,
        primary: endpoint.primary,
        ...probe
      };
      endpointResults.push(entry);
      if (probe.ok) {
        try {
          require('../../plugins/events').publish('provider.health.changed.v1', {
            providerId: provider.id ?? req.params.id,
            health: 'healthy',
            statusCode: 200,
            observedAt: new Date().toISOString(),
          });
        } catch (_) { /* 事件不可用忽略 */ }
        return res.json({
          ...(endpoints.length > 1 ? { endpoint_results: endpointResults } : {}),
          ok: true,
          latency_ms: probe.latency_ms,
          url: probe.url,
          ...(probe.note ? { note: probe.note } : {})
        });
      }
    }

    if (endpoints.length > 1) {
      const last = endpointResults[endpointResults.length - 1] || {};
      return res.json({ ok: false, latency_ms: last.latency_ms ?? null, error: last.error || '连接失败', endpoint_results: endpointResults });
    }
    const last = endpointResults[0] || {};
    return res.json({ ok: false, latency_ms: last.latency_ms ?? null, error: last.error || '连接失败' });
  } catch (error) {
    Logger.error('[检测连通性] 错误:', error);
    res.status(500).json({ ok: false, latency_ms: null, error: error.message });
  }
});

module.exports = router;
