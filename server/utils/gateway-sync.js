'use strict';

// 网关目录同步：拉取上游目录 → 事务内拆分子供应商与模型、下架禁用，
// 并支持 60 秒 tick 的定时同步调度器。

const crypto = require('crypto');
const Logger = require('../logger');
const { pool: defaultPool } = require('../models/database');
const { clearDisabledModelBindings, invalidateModelKeyCaches } = require('./model-access-cleanup');
const { addModelsToFrontierTeams } = require('./frontier-auto-add');
const { fillMissingModelSeries } = require('./model-series');
const { decryptSecret, encryptSecret } = require('./secret-crypto');
const { getGatewayAdapter, normalizeRootUrl } = require('./gateway-adapters');

const DEFAULT_SYNC_INTERVAL = 21600;
const SCHEDULER_TICK_MS = 60 * 1000;
const SCHEDULER_BATCH_LIMIT = 5;

let schedulerTimer = null;
let schedulerKickoffTimer = null;
let schedulerRunPromise = null;
let schedulerRunning = false;

function truncateList(list, max = 200) {
  return Array.isArray(list) ? list.slice(0, max) : [];
}

function parseJsonObject(value) {
  if (value == null) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return {};
}

function gatewayFingerprint(gateway) {
  return JSON.stringify([gateway.base_url, gateway.api_key, gateway.type, parseJsonObject(gateway.options)]);
}

function toPerThousandPrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round((n / 1000) * 1e6) / 1e6;
}

function providerKeyForEntry(entry) {
  return entry.kind === 'group' ? 'group' : String(entry.upstream_provider || 'unknown').slice(0, 200);
}

function childNameForEntry(entry, gatewayName, providerKey) {
  if (entry.kind === 'group') return `${gatewayName || '网关'} · 路由组`;
  return entry.provider_label || providerKey || '上游供应商';
}

function childPayload(gateway, adapter, defaults, entry) {
  const providerKey = providerKeyForEntry(entry);
  return {
    providerKey,
    kind: entry.kind === 'group' ? 'group' : 'provider',
    name: childNameForEntry(entry, gateway.name, providerKey),
    base_url: defaults.base_url,
    api_key: encryptSecret(gateway.api_key || ''),
    format: defaults.format || 'openai',
    endpoints: defaults.endpoints || [],
    gateway_id: gateway.id,
  };
}

function modelMetadataUpdate(entry) {
  const update = {};
  if (typeof entry.reasoning === 'boolean') update.reasoning = entry.reasoning;
  if (typeof entry.supports_images === 'boolean') update.supports_images = entry.supports_images;
  const kind = String(entry.model_kind || 'chat').toLowerCase();
  update.model_kind = ['chat', 'image', 'video', 'embedding', 'rerank', 'speech', 'transcription'].includes(kind) ? kind : 'chat';
  update.output_kind = kind === 'image' ? 'image' : 'chat';
  const contextLength = Number(entry.context_length ?? entry.context_window ?? 0);
  if (Number.isFinite(contextLength) && contextLength > 0) update.context_window = Math.round(contextLength);
  return update;
}

function priceColumns(entry) {
  const price = entry.price_usd_per_million;
  if (!price || typeof price !== 'object') return {};
  const input = toPerThousandPrice(price.input);
  const output = toPerThousandPrice(price.output);
  const cached = toPerThousandPrice(price.cached_read);
  const columns = {};
  if (input != null) columns.reference_input_price_per_1k_tokens = input;
  if (output != null) columns.reference_output_price_per_1k_tokens = output;
  if (cached != null) columns.reference_cached_output_price_per_1k_tokens = cached;
  return columns;
}

function mergeModelUpdate(existing, entry) {
  const update = { ...priceColumns(entry), ...modelMetadataUpdate(entry) };
  const price = entry.price_usd_per_million;
  if (price && typeof price === 'object') {
    const actualPairs = [
      ['input', 'input_price_per_1k_tokens', 'reference_input_price_per_1k_tokens'],
      ['output', 'output_price_per_1k_tokens', 'reference_output_price_per_1k_tokens'],
      ['cached_read', 'cached_output_price_per_1k_tokens', 'reference_cached_output_price_per_1k_tokens'],
    ];
    for (const [key, actualColumn, refColumn] of actualPairs) {
      const priceValue = toPerThousandPrice(price[key]);
      if (priceValue == null) continue;
      if (!Object.prototype.hasOwnProperty.call(update, refColumn)) update[refColumn] = priceValue;
      const current = Number(existing?.[actualColumn]);
      if (!Number.isFinite(current) || current === 0) update[actualColumn] = priceValue;
    }
  }
  return update;
}

async function modelsHaveContextWindow(client) {
  try {
    const res = await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema = CURRENT_SCHEMA() AND table_name = 'models' AND column_name = 'context_window' LIMIT 1`);
    return res.rows.length > 0;
  } catch (_) { return false; }
}

async function applyCatalog(client, gateway, entries, options = {}) {
  const { previousResult = null, includeStale = true } = options;
  const adapter = getGatewayAdapter(gateway.type);
  const defaults = adapter.buildChildDefaults({ ...gateway, api_key: decryptSecret(gateway.api_key) });
  const previous = parseJsonObject(previousResult);
  const previouslyDisabledProviders = new Set(Array.isArray(previous.disabled_provider_keys) ? previous.disabled_provider_keys : []);
  const previouslyDisabledModels = new Set(Array.isArray(previous.disabled_model_keys) ? previous.disabled_model_keys : []);

  const existingProvidersRes = await client.query(
    'SELECT * FROM providers WHERE gateway_id = $1 FOR UPDATE',
    [gateway.id]
  );
  const existingByKey = new Map();
  for (const row of existingProvidersRes.rows) {
    existingByKey.set(row.gateway_provider_key, row);
  }

  const grouped = new Map();
  for (const entry of entries) {
    const key = providerKeyForEntry(entry);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(entry);
  }

  const stats = {
    upstream_models: entries.length,
    providers_created: 0,
    providers_updated: 0,
    providers_disabled: 0,
    providers_enabled: 0,
    models_added: 0,
    models_updated: 0,
    models_disabled: 0,
    models_enabled: 0,
  };
  const disabledProviderKeys = new Set();
  const disabledModelKeys = new Set();
  const addedModelIds = [];
  const reenabledModelIds = [];
  const disabledModelIds = [];
  const addedModels = [];

  for (const [providerKey, providerEntries] of grouped) {
    const payload = childPayload(gateway, adapter, defaults, providerEntries[0]);
    let child = existingByKey.get(providerKey);
    let childId;
    if (!child) {
      childId = crypto.randomUUID();
      await client.query(
        `INSERT INTO providers (id, name, base_url, api_key, api_keys, format, enabled, models_url, quota_enabled,
           quota_mode, notes, key_mode, key_script, key_refresh_interval, proxy_enabled, proxy_mode, proxy_url,
           proxy_use_system, content_type_mode, forward_headers, test_user_agent, endpoints, model_sync_enabled,
           billing_rates_url, created_by, gateway_id, gateway_provider_key, gateway_kind)
         VALUES ($1, $2, $3, $4, NULL, $5, $6, '', FALSE, 'script', '', 'fixed', '', 3600, FALSE, 'single', '', FALSE,
           'hardcoded', TRUE, '', $7::jsonb, FALSE, '', NULL, $8, $9, $10)`,
        [
          childId, payload.name, payload.base_url, payload.api_key, payload.format,
          gateway.enabled !== false, JSON.stringify(payload.endpoints || []),
          gateway.id, providerKey, payload.kind,
        ]
      );
      stats.providers_created++;
      child = {
        id: childId,
        name: payload.name,
        base_url: payload.base_url,
        format: payload.format,
        enabled: gateway.enabled !== false,
        gateway_provider_key: providerKey,
        gateway_kind: payload.kind,
      };
      existingByKey.set(providerKey, child);
    } else {
      childId = child.id;
      stats.providers_updated++;
      const shouldRestore = child.enabled === false && previouslyDisabledProviders.has(providerKey) && gateway.enabled !== false;
      const sets = [
        'base_url = $2',
        'format = $3',
        'endpoints = $4::jsonb',
        'api_key = $5',
      ];
      const params = [childId, payload.base_url, payload.format, JSON.stringify(payload.endpoints || []), payload.api_key];
      if (shouldRestore) {
        sets.push('enabled = TRUE');
        stats.providers_enabled++;
      }
      await client.query(`UPDATE providers SET ${sets.join(', ')} WHERE id = $1`, params);
      child.enabled = shouldRestore ? true : child.enabled;
      child.base_url = payload.base_url;
      child.format = payload.format;
    }
    child.gateway_kind = payload.kind;

    const existingModelsRes = await client.query(
      'SELECT * FROM models WHERE provider = $1 FOR UPDATE',
      [childId]
    );
    const withContextWindow = await modelsHaveContextWindow(client);
    const existingModels = new Map();
    for (const row of existingModelsRes.rows) {
      existingModels.set(row.upstream_model_id || row.id, row);
    }
    const catalogIds = new Set(providerEntries.map(entry => entry.upstream_model_id));

    for (const entry of providerEntries) {
      const existing = existingModels.get(entry.upstream_model_id);
      if (!existing) {
        const id = crypto.randomUUID();
        const prices = priceColumns(entry);
        const metadata = modelMetadataUpdate(entry);
        if (!withContextWindow) delete metadata.context_window;
        const columns = ['id', 'name', 'provider', 'enabled', 'upstream_model_id', ...Object.keys(prices), ...Object.keys(metadata)];
        const values = [id, entry.name || entry.upstream_model_id, childId, true, entry.upstream_model_id, ...Object.values(prices), ...Object.values(metadata)];
        // 新模型实际价与参考价一致
        const actualPairs = [
          ['input_price_per_1k_tokens', 'reference_input_price_per_1k_tokens'],
          ['output_price_per_1k_tokens', 'reference_output_price_per_1k_tokens'],
          ['cached_output_price_per_1k_tokens', 'reference_cached_output_price_per_1k_tokens'],
        ];
        for (const [actualColumn, refColumn] of actualPairs) {
          if (prices[refColumn] != null) {
            columns.push(actualColumn);
            values.push(prices[refColumn]);
          }
        }
        const placeholders = values.map((_, index) => `$${index + 1}`).join(', ');
        await client.query(`INSERT INTO models (${columns.join(', ')}) VALUES (${placeholders})`, values);
        stats.models_added++;
        addedModelIds.push(id);
        addedModels.push({ id, name: entry.name || entry.upstream_model_id, upstream_model_id: entry.upstream_model_id, series: '' });
        existingModels.set(entry.upstream_model_id, {
          id,
          enabled: true,
          upstream_model_id: entry.upstream_model_id,
          ...prices,
        });
        continue;
      }

      const update = mergeModelUpdate(existing, entry);
      if (!withContextWindow) delete update.context_window;
      const modelKey = `${providerKey}\u241f${entry.upstream_model_id}`;
      if (existing.enabled === false && previouslyDisabledModels.has(modelKey)) {
        update.enabled = true;
        stats.models_enabled++;
        reenabledModelIds.push(existing.id);
        existing.enabled = true;
      }
      const keys = Object.keys(update);
      if (keys.length) {
        const assignments = keys.map((column, index) => `${column} = $${index + 2}`).join(', ');
        await client.query(
          `UPDATE models SET ${assignments} WHERE id = $1`,
          [existing.id, ...keys.map(key => update[key])]
        );
        stats.models_updated++;
      }
    }

    if (includeStale) {
      for (const [upstreamId, row] of existingModels) {
        if (catalogIds.has(upstreamId)) continue;
        const modelKey = `${providerKey}\u241f${upstreamId}`;
        if (row.enabled) {
          disabledModelIds.push(row.id);
          stats.models_disabled++;
          disabledModelKeys.add(modelKey);
        } else if (previouslyDisabledModels.has(modelKey)) {
          disabledModelKeys.add(modelKey);
        }
      }
    }
  }

  if (includeStale) {
    for (const [providerKey, child] of existingByKey) {
      if (grouped.has(providerKey)) continue;
      if (child.enabled !== false) {
        await client.query('UPDATE providers SET enabled = FALSE WHERE id = $1', [child.id]);
        stats.providers_disabled++;
        disabledProviderKeys.add(providerKey);
      } else if (previouslyDisabledProviders.has(providerKey)) {
        disabledProviderKeys.add(providerKey);
      }
    }
  }

  const keyIds = disabledModelIds.length ? await clearDisabledModelBindings(client, disabledModelIds) : [];
  if (disabledModelIds.length) {
    await client.query('DELETE FROM team_models WHERE model_id = ANY($1::text[])', [disabledModelIds]);
    await client.query('UPDATE models SET enabled = FALSE WHERE id = ANY($1::text[])', [disabledModelIds]);
  }
  if (addedModels.length) {
    await fillMissingModelSeries(client, addedModels, { inTransaction: true });
  }
  const frontierCandidates = [...addedModelIds, ...reenabledModelIds];
  if (frontierCandidates.length) {
    await addModelsToFrontierTeams(client, frontierCandidates);
  }

  const result = {
    ...stats,
    added_model_ids: truncateList(addedModelIds),
    disabled_model_ids: truncateList(disabledModelIds),
    disabled_provider_keys: [...disabledProviderKeys],
    disabled_model_keys: [...disabledModelKeys],
  };
  return { stats: result, keyIds, invalidateIds: keyIds, addedModelIds };
}

async function recordGatewaySyncFailure(db, gatewayId, message) {
  try {
    await db.query(
      `UPDATE gateways
       SET last_sync_at = NOW(), last_sync_ok = FALSE, last_sync_error = $2, updated_at = NOW()
       WHERE id = $1`,
      [gatewayId, message]
    );
  } catch (error) {
    Logger.warn(`[网关同步] 记录失败状态出错 ${gatewayId}: ${error.message}`);
  }
}

async function syncGateway(gatewayId, options = {}) {
  const db = options.db || defaultPool;
  const initial = await db.query('SELECT * FROM gateways WHERE id = $1', [gatewayId]);
  if (!initial.rows.length) return { ok: false, error: '网关不存在' };
  const snapshot = initial.rows[0];
  const fingerprint = gatewayFingerprint(snapshot);
  const snapshotLastSync = snapshot.last_sync_at ? new Date(snapshot.last_sync_at).toISOString() : null;

  let adapter;
  try {
    adapter = getGatewayAdapter(snapshot.type);
  } catch (error) {
    await recordGatewaySyncFailure(db, gatewayId, error.message);
    return { ok: false, error: error.message };
  }

  let entries;
  try {
    const gatewayForFetch = {
      ...snapshot,
      base_url: normalizeRootUrl(snapshot.base_url),
      api_key: decryptSecret(snapshot.api_key),
      options: parseJsonObject(snapshot.options),
    };
    entries = options.fetchCatalog
      ? await options.fetchCatalog(gatewayForFetch, snapshot)
      : await adapter.fetchCatalog(gatewayForFetch);
    if (!Array.isArray(entries) || entries.length === 0) throw new Error('网关没有可用模型，已跳过同步');
  } catch (error) {
    const message = error?.message || '拉取网关目录失败';
    await recordGatewaySyncFailure(db, gatewayId, message);
    Logger.warn(`[网关同步] ${snapshot.name}(${gatewayId}) 拉取失败: ${message}`);
    return { ok: false, error: message };
  }

  const client = await db.connect();
  let keyIds = [];
  try {
    await client.query('BEGIN');
    const lockedRes = await client.query('SELECT * FROM gateways WHERE id = $1 FOR UPDATE', [gatewayId]);
    if (!lockedRes.rows.length) throw Object.assign(new Error('网关不存在'), { status: 404 });
    const locked = lockedRes.rows[0];
    if (gatewayFingerprint(locked) !== fingerprint) {
      throw Object.assign(new Error('网关配置已变更，请重试同步'), { status: 409 });
    }
    const lockedLastSync = locked.last_sync_at ? new Date(locked.last_sync_at).toISOString() : null;
    if (lockedLastSync !== snapshotLastSync) {
      await client.query('ROLLBACK');
      Logger.info(`[网关同步] ${snapshot.name}(${gatewayId}) 已由其他任务同步，跳过`);
      return { ok: true, skipped: 'concurrent' };
    }

    const applied = await applyCatalog(client, locked, entries, {
      previousResult: locked.last_sync_result,
      includeStale: true,
    });
    keyIds = applied.keyIds;
    const result = applied.stats;
    await client.query(
      `UPDATE gateways
       SET last_sync_at = NOW(), last_sync_ok = TRUE, last_sync_result = $2::jsonb,
           last_sync_error = NULL, updated_at = NOW()
       WHERE id = $1`,
      [gatewayId, JSON.stringify(result)]
    );
    await client.query('COMMIT');
    try { invalidateModelKeyCaches(keyIds); } catch (error) { Logger.warn('[网关同步] 提交后缓存失效失败: ' + error.message); }
    if (applied.addedModelIds?.length) {
      try {
        require('./automatic-billing-rates').scheduleNewModelsAutomaticBillingRates(applied.addedModelIds, { db });
      } catch (rateErr) {
        Logger.warn(`[网关同步] 新模型自动倍率调度失败: ${rateErr.message}`);
      }
    }
    Logger.info(`[网关同步] ${snapshot.name}(${gatewayId}) 模型 +${result.models_added}/-${result.models_disabled}/启用 ${result.models_enabled}, 子供应商 +${result.providers_created}`);
    return { ok: true, ...result };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    const message = error.message || '同步失败';
    if (error.status === 409 || error.status === 404) {
      if (error.status === 409) {
        Logger.info(`[网关同步] ${snapshot.name}(${gatewayId}) 配置变更，跳过同步`);
      }
      return { ok: false, status: error.status, error: message };
    }
    await recordGatewaySyncFailure(db, gatewayId, message);
    Logger.warn(`[网关同步] ${snapshot.name}(${gatewayId}) 失败: ${message}`);
    return { ok: false, error: message };
  } finally {
    client.release();
  }
}

async function runDueGatewaySyncs(options = {}) {
  if (schedulerRunning) return;
  schedulerRunning = true;
  const db = options.db || defaultPool;
  const runner = options.syncGateway || syncGateway;
  try {
    const due = await db.query(`
      SELECT id
      FROM gateways
      WHERE model_sync_enabled = TRUE
        AND enabled = TRUE
        AND (
          last_sync_at IS NULL
          OR last_sync_at <= NOW() - (GREATEST(model_sync_interval_sec, 60) * INTERVAL '1 second')
        )
      ORDER BY last_sync_at NULLS FIRST
      LIMIT $1
    `, [SCHEDULER_BATCH_LIMIT]);
    for (const row of due.rows) {
      try {
        await runner(row.id);
      } catch (error) {
        Logger.warn(`[网关同步] 调度异常 ${row.id}: ${error.message}`);
      }
    }
  } catch (error) {
    Logger.warn(`[网关同步] 调度失败: ${error.message}`);
  } finally {
    schedulerRunning = false;
  }
}

function startGatewaySyncScheduler() {
  if (schedulerTimer) return;
  const tick = () => {
    if (schedulerRunning) return;
    schedulerRunPromise = runDueGatewaySyncs().catch(error => {
      Logger.warn(`[网关同步] tick 失败: ${error.message}`);
    }).finally(() => { schedulerRunPromise = null; });
  };
  schedulerTimer = setInterval(tick, SCHEDULER_TICK_MS);
  schedulerKickoffTimer = setTimeout(tick, 12000);
  schedulerKickoffTimer.unref?.();
  schedulerTimer.unref?.();
  Logger.info('[网关同步] 调度器已启动');
}

async function stopGatewaySyncScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  if (schedulerKickoffTimer) clearTimeout(schedulerKickoffTimer);
  schedulerTimer = null;
  schedulerKickoffTimer = null;
  if (schedulerRunPromise) await schedulerRunPromise;
}

module.exports = {
  DEFAULT_SYNC_INTERVAL,
  gatewayFingerprint,
  parseJsonObject,
  applyCatalog,
  syncGateway,
  runDueGatewaySyncs,
  startGatewaySyncScheduler,
  stopGatewaySyncScheduler,
  recordGatewaySyncFailure,
  childNameForEntry,
  providerKeyForEntry,
  priceColumns,
  mergeModelUpdate,
};
