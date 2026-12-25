'use strict';

// 管理端 子路由：gateways（网关系统与其子供应商拆分）
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const keyRefresher = require('../../key-refresher');
const { ACTIONS, auditMiddleware } = require('../../utils/audit-log');
const { encryptSecret, decryptSecret } = require('../../utils/secret-crypto');
const { validateProviderUrl } = require('../../utils/url-validator');
const { getGatewayAdapter, normalizeGatewayType, normalizeRootUrl, listGatewayTypes } = require('../../utils/gateway-adapters');
const { syncGateway, applyCatalog, parseJsonObject } = require('../../utils/gateway-sync');
const { purgeModelsCompletely } = require('./shared');

const SYNC_INTERVALS = [3600, 21600, 43200, 86400, 604800];
const DEFAULT_SYNC_INTERVAL = 21600;

function normalizeGatewayOptions(raw, adapter) {
  const source = parseJsonObject(raw);
  return (adapter.defaultOptions || (() => ({
    include_chat: source.include_chat !== false,
    include_media: source.include_media !== false,
    include_groups: source.include_groups !== false,
  })))(source);
}

function normalizeSyncInterval(value) {
  const n = parseInt(value, 10);
  return SYNC_INTERVALS.includes(n) ? n : DEFAULT_SYNC_INTERVAL;
}

function normalizeSyncEnabled(value) {
  return value === true || value === 'true';
}

function validateGatewayName(name) {
  const text = String(name || '').trim();
  if (!text) throw Object.assign(new Error('请填写网关名称'), { status: 400 });
  if (text.length > 255) throw Object.assign(new Error('网关名称最多 255 个字符'), { status: 400 });
  return text;
}

async function validateRootUrl(raw) {
  let root;
  try { root = normalizeRootUrl(raw); } catch (error) {
    throw Object.assign(new Error(error.message), { status: 400 });
  }
  const checked = await validateProviderUrl(root);
  if (!checked.ok) {
    throw Object.assign(new Error(`网关地址安全校验失败: ${checked.error}。如需访问本机或内网地址，请在「系统设置 → 私有上游地址」中添加该 origin`), { status: 400 });
  }
  return root;
}

function groupCatalog(entries) {
  const grouped = new Map();
  for (const entry of entries) {
    const key = entry.kind === 'group' ? 'group' : String(entry.upstream_provider || 'unknown');
    if (!grouped.has(key)) {
      grouped.set(key, {
        provider_key: key,
        provider_kind: entry.kind === 'group' ? 'group' : 'provider',
        name: entry.kind === 'group' ? '路由组' : (entry.provider_label || key),
        model_count: 0,
        kinds: {},
        sample_models: [],
        models: [],
      });
    }
    const item = grouped.get(key);
    item.model_count++;
    const kind = entry.model_kind || 'chat';
    item.kinds[kind] = (item.kinds[kind] || 0) + 1;
    if (item.sample_models.length < 5) item.sample_models.push(entry.name || entry.upstream_model_id);
    item.models.push({
      upstream_model_id: entry.upstream_model_id,
      name: entry.name,
      model_kind: kind,
      price: entry.price_usd_per_million || null,
    });
  }
  return [...grouped.values()];
}

function maskGateway(row, extra = {}) {
  const { api_key, ...rest } = row;
  return {
    ...rest,
    options: parseJsonObject(row.options),
    has_key: !!api_key,
    ...extra,
  };
}

async function fetchGatewayCatalog(gateway, adapter) {
  const root = await validateRootUrl(gateway.base_url);
  const fetchGateway = {
    type: normalizeGatewayType(gateway.type),
    base_url: root,
    api_key: String(gateway.api_key || '').trim(),
    options: normalizeGatewayOptions(gateway.options, adapter),
  };
  const probe = await adapter.probe(fetchGateway);
  const entries = await adapter.fetchCatalog(fetchGateway);
  return { root, fetchGateway, probe, entries };
}

// 检测并预览网关（不落库）
router.post('/gateways/preview', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const type = normalizeGatewayType(req.body?.type);
    let adapter;
    try { adapter = getGatewayAdapter(type); } catch (error) { return res.status(400).json({ error: error.message }); }
    let baseUrl = req.body?.base_url;
    let apiKey = req.body?.api_key;
    let options = req.body?.options;
    if (req.body?.id) {
      try {
        const existing = await pool.query('SELECT * FROM gateways WHERE id = $1', [req.body.id]);
        if (existing.rows.length) {
          const row = existing.rows[0];
          if (!baseUrl) baseUrl = row.base_url;
          if (!apiKey) apiKey = decryptSecret(row.api_key);
          if (options == null) options = row.options;
        }
      } catch (_) { /* 忽略 */ }
    }
    let result;
    try {
      result = await fetchGatewayCatalog({ type, base_url: baseUrl, api_key: apiKey, options }, adapter);
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    const providers = groupCatalog(result.entries);
    const kinds = {};
    for (const provider of providers) {
      for (const [kind, count] of Object.entries(provider.kinds)) kinds[kind] = (kinds[kind] || 0) + count;
    }
    res.json({
      ok: true,
      type,
      version: result.probe.version || '',
      base_url: result.root,
      options: result.fetchGateway.options,
      total_models: result.entries.length,
      kinds,
      providers,
      gateway_types: listGatewayTypes(),
    });
  } catch (error) {
    Logger.error('[网关预览] 错误:', error);
    res.status(error.status || 500).json({ error: error.message || '服务器错误' });
  }
});

// 创建网关：探测 → 校验目录 → 事务内写网关、子供应商与模型
router.post('/gateways', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_GATEWAY_CREATE, {
  resourceType: 'gateway',
  resourceIdFrom: (req) => req.gatewayAuditId || null,
  descriptionFrom: (req) => `创建网关「${req.body?.name || '-'}」`,
}), async (req, res) => {
  try {
    const name = validateGatewayName(req.body?.name);
    const type = normalizeGatewayType(req.body?.type);
    let adapter;
    try { adapter = getGatewayAdapter(type); } catch (error) { return res.status(400).json({ error: error.message }); }
    const rawKey = typeof req.body?.api_key === 'string' ? req.body.api_key.trim() : '';
    const optionsInput = req.body?.options;
    const modelSyncEnabledInput = normalizeSyncEnabled(req.body?.model_sync_enabled);
    const modelSyncInterval = normalizeSyncInterval(req.body?.model_sync_interval_sec);

    let result;
    try {
      result = await fetchGatewayCatalog({ type, base_url: req.body?.base_url, api_key: rawKey, options: optionsInput }, adapter);
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    const options = result.fetchGateway.options;
    let entries = result.entries;
    const selected = Array.isArray(req.body?.selected_providers) ? [...new Set(req.body.selected_providers.map(String))] : null;
    if (selected) {
      const availableKeys = new Set(groupCatalog(entries).map(item => item.provider_key));
      const unknown = selected.filter(key => !availableKeys.has(key));
      if (unknown.length) return res.status(409).json({ error: '所选子供应商已不在网关目录中，请重新预览' });
      if (!selected.length) return res.status(400).json({ error: '请至少选择一个子供应商' });
      const selectedSet = new Set(selected);
      entries = entries.filter(entry => selectedSet.has(entry.kind === 'group' ? 'group' : String(entry.upstream_provider || 'unknown')));
      if (!entries.length) return res.status(400).json({ error: '所选子供应商没有可用模型' });
    }

    const gatewayId = crypto.randomUUID();
    const encryptedKey = rawKey ? encryptSecret(rawKey) : '';
    const client = await pool.connect();
    let applied;
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO gateways (id, name, type, base_url, api_key, options, model_sync_enabled, model_sync_interval_sec, enabled)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, TRUE)`,
        [gatewayId, name, type, result.root, encryptedKey, JSON.stringify(options), modelSyncEnabledInput, modelSyncInterval]
      );
      const gatewayRow = {
        id: gatewayId, name, type, base_url: result.root, api_key: encryptedKey,
        options, enabled: true,
      };
      applied = await applyCatalog(client, gatewayRow, entries, { previousResult: null, includeStale: false });
      await client.query(
        `UPDATE gateways
         SET last_sync_at = NOW(), last_sync_ok = TRUE, last_sync_result = $2::jsonb, last_sync_error = NULL
         WHERE id = $1`,
        [gatewayId, JSON.stringify(applied.stats)]
      );
      await client.query('COMMIT');
      if (applied.addedModelIds?.length) {
        try {
          require('../../utils/automatic-billing-rates').scheduleNewModelsAutomaticBillingRates(applied.addedModelIds, { db: pool });
        } catch (rateErr) {
          Logger.warn('[创建网关] 新模型自动倍率调度失败: ' + rateErr.message);
        }
      }
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
    req.gatewayAuditId = gatewayId;
    res.status(201).json({
      success: true,
      id: gatewayId,
      gateway: {
        id: gatewayId, name, type, base_url: result.root, enabled: true,
        has_key: !!encryptedKey, options, model_sync_enabled: modelSyncEnabledInput,
        model_sync_interval_sec: modelSyncInterval,
      },
      sync: applied.stats,
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    Logger.error('[创建网关] 错误:', error);
    res.status(500).json({ error: '服务器错误: ' + error.message });
  }
});

// 网关列表
router.get('/gateways', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const rows = await pool.query(`
      SELECT g.*,
        (SELECT COUNT(*)::int FROM providers p WHERE p.gateway_id = g.id) AS provider_count,
        (SELECT COUNT(*)::int FROM providers p WHERE p.gateway_id = g.id AND p.enabled) AS enabled_provider_count,
        (SELECT COUNT(*)::int FROM models m JOIN providers p ON p.id = m.provider WHERE p.gateway_id = g.id) AS model_count,
        (SELECT COUNT(*)::int FROM models m JOIN providers p ON p.id = m.provider WHERE p.gateway_id = g.id AND m.enabled) AS enabled_model_count
      FROM gateways g
      ORDER BY g.name NULLS LAST, g.id
    `);
    res.json(rows.rows.map(row => maskGateway(row)));
  } catch (error) {
    Logger.error('[网关列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 网关详情（含子供应商列表）
router.get('/gateways/:id', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM gateways WHERE id = $1', [req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: '网关不存在' });
    const row = result.rows[0];
    let providers = [];
    try {
      const childRes = await pool.query(`
        SELECT p.id, p.name, p.enabled, p.format, p.base_url, p.gateway_id, p.gateway_provider_key, p.gateway_kind,
               (SELECT COUNT(*)::int FROM models m WHERE m.provider = p.id) AS model_count,
               (SELECT COUNT(*)::int FROM models m WHERE m.provider = p.id AND m.enabled) AS enabled_model_count
        FROM providers p WHERE p.gateway_id = $1 ORDER BY p.gateway_kind, p.name NULLS LAST, p.id
      `, [row.id]);
      providers = childRes.rows;
    } catch (_) { /* 兼容旧库 */ }
    res.json({ ...maskGateway(row), providers, gateway_types: listGatewayTypes() });
  } catch (error) {
    Logger.error('[网关详情] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新网关：名称/地址/密钥/范围/同步配置，地址或密钥变化时联动子供应商
router.put('/gateways/:id', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_GATEWAY_UPDATE, {
  resourceType: 'gateway',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新网关 #${req.params.id}`,
}), async (req, res) => {
  const gatewayId = req.params.id;
  try {
    const existingRes = await pool.query('SELECT * FROM gateways WHERE id = $1', [gatewayId]);
    if (!existingRes.rows.length) return res.status(404).json({ error: '网关不存在' });
    const existing = existingRes.rows[0];
    const name = req.body?.name !== undefined ? validateGatewayName(req.body.name) : existing.name;
    const type = normalizeGatewayType(existing.type);
    let adapter;
    try { adapter = getGatewayAdapter(type); } catch (error) { return res.status(400).json({ error: error.message }); }

    const root = req.body?.base_url !== undefined && req.body.base_url !== null && String(req.body.base_url).trim() !== ''
      ? await validateRootUrl(req.body.base_url)
      : normalizeRootUrl(existing.base_url);
    const baseUrlChanged = root !== normalizeRootUrl(existing.base_url);
    const rawKeyInput = typeof req.body?.api_key === 'string' ? req.body.api_key.trim() : '';
    const keyChanged = !!rawKeyInput;
    const encryptedKey = keyChanged ? encryptSecret(rawKeyInput) : existing.api_key;
    const decryptedKey = keyChanged ? rawKeyInput : decryptSecret(existing.api_key);
    const options = req.body?.options !== undefined
      ? normalizeGatewayOptions(req.body.options, adapter)
      : parseJsonObject(existing.options);
    const modelSyncEnabled = req.body?.model_sync_enabled !== undefined
      ? normalizeSyncEnabled(req.body.model_sync_enabled)
      : existing.model_sync_enabled === true;
    const modelSyncInterval = req.body?.model_sync_interval_sec !== undefined
      ? normalizeSyncInterval(req.body.model_sync_interval_sec)
      : normalizeSyncInterval(existing.model_sync_interval_sec);

    if (baseUrlChanged) {
      const checked = await validateProviderUrl(root);
      if (!checked.ok) return res.status(400).json({ error: `网关地址安全校验失败: ${checked.error}` });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE gateways
         SET name = $2, base_url = $3, api_key = $4, options = $5::jsonb,
             model_sync_enabled = $6, model_sync_interval_sec = $7, updated_at = NOW()
         WHERE id = $1`,
        [gatewayId, name, root, encryptedKey, JSON.stringify(options), modelSyncEnabled, modelSyncInterval]
      );
      if (baseUrlChanged || keyChanged) {
        const defaults = adapter.buildChildDefaults({ ...existing, base_url: root, api_key: decryptedKey });
        await client.query(
          `UPDATE providers
           SET base_url = $2, format = $3, endpoints = $4::jsonb, api_key = $5, api_keys = NULL
           WHERE gateway_id = $1`,
          [gatewayId, defaults.base_url, defaults.format, JSON.stringify(defaults.endpoints || []), encryptedKey]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
    const updated = await pool.query('SELECT * FROM gateways WHERE id = $1', [gatewayId]);
    res.json({ success: true, gateway: maskGateway(updated.rows[0]) });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    Logger.error('[更新网关] 错误:', error);
    res.status(500).json({ error: '服务器错误: ' + error.message });
  }
});

// 立即同步网关目录
router.post('/gateways/:id/sync', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_GATEWAY_SYNC, {
  resourceType: 'gateway',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `同步网关 #${req.params.id}`,
}), async (req, res) => {
  const result = await syncGateway(req.params.id);
  if (!result.ok) {
    const status = result.status || (result.error === '网关不存在' ? 404 : 502);
    return res.status(status).json({ error: result.error || '同步失败' });
  }
  res.json({ success: true, ...result });
});

// 启停网关（联动子供应商）
router.post('/gateways/:id/toggle', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_GATEWAY_TOGGLE, {
  resourceType: 'gateway',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `切换网关 #${req.params.id} 启用状态`,
  detailsFrom: (req) => ({ enabled: req.body?.enabled }),
}), async (req, res) => {
  const gatewayId = req.params.id;
  const nextEnabled = normalizeSyncEnabled(req.body?.enabled);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existingRes = await client.query('SELECT * FROM gateways WHERE id = $1 FOR UPDATE', [gatewayId]);
    if (!existingRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '网关不存在' });
    }
    const existing = existingRes.rows[0];
    const options = parseJsonObject(existing.options);
    let changedProviders = 0;
    if (nextEnabled) {
      const suspended = Array.isArray(options.suspended_provider_keys) ? options.suspended_provider_keys : null;
      delete options.suspended_provider_keys;
      if (suspended && suspended.length) {
        const result = await client.query(
          'UPDATE providers SET enabled = TRUE WHERE gateway_id = $1 AND gateway_provider_key = ANY($2::text[]) AND enabled = FALSE',
          [gatewayId, suspended]
        );
        changedProviders = result.rowCount || 0;
      } else {
        const result = await client.query('UPDATE providers SET enabled = TRUE WHERE gateway_id = $1 AND enabled = FALSE', [gatewayId]);
        changedProviders = result.rowCount || 0;
      }
      await client.query('UPDATE gateways SET enabled = TRUE, options = $2::jsonb, updated_at = NOW() WHERE id = $1', [gatewayId, JSON.stringify(options)]);
    } else {
      const enabledRes = await client.query(
        'SELECT gateway_provider_key FROM providers WHERE gateway_id = $1 AND enabled = TRUE',
        [gatewayId]
      );
      const keys = enabledRes.rows.map(row => row.gateway_provider_key).filter(Boolean);
      if (keys.length) options.suspended_provider_keys = keys;
      await client.query('UPDATE providers SET enabled = FALSE WHERE gateway_id = $1', [gatewayId]);
      changedProviders = enabledRes.rows.length;
      await client.query('UPDATE gateways SET enabled = FALSE, options = $2::jsonb, updated_at = NOW() WHERE id = $1', [gatewayId, JSON.stringify(options)]);
    }
    await client.query('COMMIT');
    res.json({ success: true, enabled: nextEnabled, changed_providers: changedProviders });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    Logger.error('[切换网关启用状态] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  } finally {
    client.release();
  }
});

// 删除网关：事务内清理全部子供应商、模型、用量引用与价格源
router.delete('/gateways/:id', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_GATEWAY_DELETE, {
  resourceType: 'gateway',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `删除网关 #${req.params.id}`,
}), async (req, res) => {
  const gatewayId = req.params.id;
  const client = await pool.connect();
  let childIds = [];
  try {
    await client.query('BEGIN');
    const existingRes = await client.query('SELECT id, name FROM gateways WHERE id = $1 FOR UPDATE', [gatewayId]);
    if (!existingRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '网关不存在' });
    }
    const childrenRes = await client.query('SELECT id FROM providers WHERE gateway_id = $1', [gatewayId]);
    childIds = childrenRes.rows.map(row => row.id);
    let deletedModels = 0;
    if (childIds.length) {
      const modelRes = await client.query('SELECT id FROM models WHERE provider = ANY($1::text[])', [childIds]);
      const modelIds = modelRes.rows.map(row => row.id);
      deletedModels = await purgeModelsCompletely(client, modelIds);
      await client.query('UPDATE usage_records SET provider_id = NULL WHERE provider_id = ANY($1::text[])', [childIds]);
      for (const childId of childIds) {
        try {
          await require('../../utils/automatic-billing-rates').clearProviderPriceSource(client, childId);
        } catch (error) {
          Logger.warn('[删除网关] 清理价格源失败 ' + childId + ': ' + error.message);
        }
      }
      await client.query('DELETE FROM providers WHERE id = ANY($1::text[])', [childIds]);
    }
    await client.query('DELETE FROM gateways WHERE id = $1', [gatewayId]);
    await client.query('COMMIT');
    for (const childId of childIds) {
      try { keyRefresher.unregisterProvider(childId); } catch (_) { /* 忽略 */ }
    }
    Logger.info(`[删除网关] id=${gatewayId} 清理子供应商 ${childIds.length} 个，模型 ${deletedModels} 个`);
    res.json({ success: true, deletedProviders: childIds.length, deletedModels });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    Logger.error('[删除网关] 错误:', error);
    res.status(500).json({ error: '服务器错误: ' + error.message });
  } finally {
    client.release();
  }
});

module.exports = router;
module.exports.groupCatalog = groupCatalog;
module.exports.normalizeGatewayOptions = normalizeGatewayOptions;
module.exports.normalizeSyncInterval = normalizeSyncInterval;
