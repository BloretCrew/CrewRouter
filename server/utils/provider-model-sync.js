'use strict';

// 供应商模型列表自动同步：拉上游目录 → 新增启用并挂前沿 Team、下架禁用（不删）、
// 回填 models.dev 价格元数据，并把上次结果写回 providers 行。
// 调度仿额度定时查询：60 秒 tick、启动延迟 kickoff、防重入、到期筛选。

const crypto = require('crypto');
const Logger = require('../logger');
const { pool } = require('../models/database');
const { fetchUpstreamModelsForProvider } = require('./provider-model-fetch');
const { clearDisabledModelBindings, invalidateModelKeyCaches } = require('./model-access-cleanup');
const { addModelsToFrontierTeams } = require('./frontier-auto-add');
const { fillMissingModelSeries } = require('./model-series');
const {
  fetchProvidersIndex,
  resolveModelMetadata,
  buildModelPriceUpdate,
  buildModelMetadataUpdate
} = require('../provider-lookup');

const MODEL_SYNC_INTERVALS = Object.freeze([
  { value: 3600, label: '每 1 小时' },
  { value: 21600, label: '每 6 小时' },
  { value: 43200, label: '每 12 小时' },
  { value: 86400, label: '每 24 小时' },
  { value: 604800, label: '每 7 天' }
]);
const DEFAULT_MODEL_SYNC_INTERVAL = 21600;
const SCHEDULER_TICK_MS = 60 * 1000;
const SCHEDULER_BATCH_LIMIT = 5;
const ALLOWED_INTERVALS = new Set(MODEL_SYNC_INTERVALS.map(i => i.value));

let schedulerTimer = null;
let schedulerKickoffTimer = null;
let schedulerRunPromise = null;
let schedulerRunning = false;

function normalizeModelSyncInterval(value) {
  const n = parseInt(value, 10);
  return ALLOWED_INTERVALS.has(n) ? n : DEFAULT_MODEL_SYNC_INTERVAL;
}

function parseSetting(value, fallback) {
  if (value == null) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

async function getModelSyncSettings() {
  const rows = await pool.query(
    "SELECT key, value FROM settings WHERE key IN ('model_sync_enabled', 'model_sync_interval_sec')"
  );
  const map = new Map(rows.rows.map(row => [row.key, parseSetting(row.value, null)]));
  const enabled = map.get('model_sync_enabled') === true || map.get('model_sync_enabled') === 'true';
  return { enabled, interval: normalizeModelSyncInterval(map.get('model_sync_interval_sec')) };
}

function providerFingerprint(provider) {
  return JSON.stringify([
    provider.base_url, provider.models_url, provider.api_key, provider.api_keys,
    provider.format, provider.enabled, provider.created_by, provider.endpoints,
    provider.model_source || ''
  ]);
}

function truncateIds(ids) {
  return ids.slice(0, 50);
}

async function recordModelSync(providerId, { ok, result = null, error = null }) {
  await pool.query(
    `UPDATE providers
     SET model_sync_last_checked_at = NOW(), model_sync_last_ok = $2,
         model_sync_last_result = $3::jsonb, model_sync_last_error = $4
     WHERE id = $1`,
    [providerId, ok, result ? JSON.stringify(result) : null, error]
  );
}

/**
 * 同步单个供应商的模型列表。
 * 上游拉取失败或列表为空时本地零改动，只记录失败状态。
 * @param {string} providerId
 * @returns {Promise<{ok: boolean, added?: number, disabled?: number, skipped?: string, error?: string}>}
 */
async function syncProviderModels(providerId) {
  const initial = await pool.query('SELECT * FROM providers WHERE id = $1', [providerId]);
  if (!initial.rows.length) return { ok: false, error: '供应商不存在' };
  const snapshot = initial.rows[0];
  const expectedFingerprint = providerFingerprint(snapshot);
  const expectedCheckedAt = snapshot.model_sync_last_checked_at
    ? new Date(snapshot.model_sync_last_checked_at).toISOString()
    : null;

  const upstream = await fetchUpstreamModelsForProvider(snapshot);
  if (!upstream.ok) {
    const error = upstream.error || '拉取上游模型列表失败';
    await recordModelSync(providerId, { ok: false, error });
    Logger.warn(`[模型自动同步] ${snapshot.name}(${providerId}) 拉取失败: ${error}`);
    return { ok: false, error };
  }
  const models = (upstream.models || [])
    .filter(m => m && typeof m.id === 'string' && m.id.trim() && m.id.length <= 100)
    .map(m => ({ id: m.id.trim(), name: typeof m.name === 'string' && m.name ? m.name.slice(0, 255) : m.id.trim() }));
  if (models.length === 0) {
    const error = '上游模型列表为空，已跳过';
    await recordModelSync(providerId, { ok: false, error });
    Logger.warn(`[模型自动同步] ${snapshot.name}(${providerId}) ${error}`);
    return { ok: false, error };
  }

  // models.dev 不可用时返回旧缓存或 {}，不阻断目录同步。
  let index = {};
  try {
    index = await fetchProvidersIndex();
  } catch (err) {
    Logger.warn(`[模型自动同步] models.dev 元数据不可用，仅同步目录: ${err.message}`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query('SELECT * FROM providers WHERE id = $1 FOR UPDATE', [providerId]);
    if (!locked.rows.length) throw Object.assign(new Error('供应商不存在'), { status: 404 });
    if (providerFingerprint(locked.rows[0]) !== expectedFingerprint) {
      throw Object.assign(new Error('供应商配置已变更，跳过本次同步'), { status: 409 });
    }
    const lockedCheckedAt = locked.rows[0].model_sync_last_checked_at
      ? new Date(locked.rows[0].model_sync_last_checked_at).toISOString()
      : null;
    if (lockedCheckedAt !== expectedCheckedAt) {
      await client.query('ROLLBACK');
      Logger.info(`[模型自动同步] ${snapshot.name}(${providerId}) 已由其他进程同步，跳过`);
      return { ok: true, skipped: 'concurrent' };
    }

    const existingResult = await client.query(
      'SELECT * FROM models WHERE provider = $1 ORDER BY id FOR UPDATE', [providerId]
    );
    const existingByUpstream = new Map();
    for (const row of existingResult.rows) {
      existingByUpstream.set(row.upstream_model_id || row.id, row);
    }
    const upstreamIds = new Set(models.map(m => m.id));

    const addedIds = [];
    const addedModels = [];
    const frontierCandidateIds = [];
    let metadataApplied = 0;
    let metadataSkipped = 0;

    for (const model of models) {
      const metadata = resolveModelMetadata(index, snapshot, model.id);
      const existing = existingByUpstream.get(model.id);

      if (!existing) {
        const id = crypto.randomUUID();
        const priceUpdate = {
          ...(buildModelPriceUpdate({}, metadata?.model) || {}),
          ...(buildModelMetadataUpdate(metadata?.model) || {}),
        };
        const priceColumns = Object.keys(priceUpdate);
        const columns = ['id', 'name', 'provider', 'enabled', 'upstream_model_id', ...priceColumns];
        const values = [id, model.name, providerId, true, model.id, ...priceColumns.map(c => priceUpdate[c])];
        const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
        await client.query(
          `INSERT INTO models (${columns.join(', ')}) VALUES (${placeholders})`,
          values
        );
        addedIds.push(id);
        addedModels.push({ id, name: model.name, upstream_model_id: model.id, series: '' });
        frontierCandidateIds.push(id);
        existingByUpstream.set(model.id, { id, upstream_model_id: model.id, enabled: true, ...priceUpdate });
        if (priceUpdate && Object.keys(priceUpdate).length) metadataApplied++;
        else metadataSkipped++;
        continue;
      }

      const priceUpdate = {
        ...(buildModelPriceUpdate(existing, metadata?.model) || {}),
        ...(buildModelMetadataUpdate(metadata?.model) || {}),
      };
      if (Object.keys(priceUpdate).length > 0) {
        const columns = Object.keys(priceUpdate);
        const assignments = columns.map((c, i) => `${c} = $${i + 2}`).join(', ');
        await client.query(
          `UPDATE models SET ${assignments} WHERE id = $1`,
          [existing.id, ...columns.map(c => priceUpdate[c])]
        );
        metadataApplied++;
      } else {
        metadataSkipped++;
      }
    }
    if (addedModels.length) await fillMissingModelSeries(client, addedModels, { inTransaction: true });

    // 上游已下架：仅禁用本地仍启用的模型，保留记录；清理 Key 绑定与 Team 映射。
    const disabledIds = [];
    for (const [upstreamId, row] of existingByUpstream) {
      if (upstreamIds.has(upstreamId)) continue;
      if (row.enabled) disabledIds.push(row.id);
    }
    const keyIds = disabledIds.length ? await clearDisabledModelBindings(client, disabledIds) : [];
    if (disabledIds.length) {
      await client.query('DELETE FROM team_models WHERE model_id = ANY($1::text[])', [disabledIds]);
      await client.query('UPDATE models SET enabled = FALSE WHERE id = ANY($1::text[])', [disabledIds]);
    }
    if (frontierCandidateIds.length) {
      await addModelsToFrontierTeams(client, frontierCandidateIds);
    }

    const result = {
      upstream_count: models.length,
      added: addedIds.length,
      disabled: disabledIds.length,
      metadata_applied: metadataApplied,
      metadata_skipped: metadataSkipped,
      added_ids: truncateIds(addedIds),
      disabled_ids: truncateIds(disabledIds)
    };
    await client.query(
      `UPDATE providers
       SET model_sync_last_checked_at = NOW(), model_sync_last_ok = TRUE,
           model_sync_last_result = $2::jsonb, model_sync_last_error = NULL
       WHERE id = $1`,
      [providerId, JSON.stringify(result)]
    );
    await client.query('COMMIT');

    try { invalidateModelKeyCaches(keyIds); }
    catch (error) { Logger.warn('[模型自动同步] 提交后缓存失效失败:', error.message); }

    if (addedIds.length) {
      try {
        require('./automatic-billing-rates').scheduleNewModelsAutomaticBillingRates(addedIds, { db: pool });
      } catch (rateErr) {
        Logger.warn(`[模型自动同步] 新模型自动倍率调度失败: ${rateErr.message}`);
      }
    }

    Logger.info(
      `[模型自动同步] ${snapshot.name}(${providerId}) 新增 ${addedIds.length}, 禁用 ${disabledIds.length}, 元数据 ${metadataApplied}`
    );
    return { ok: true, ...result };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    const message = error.message || '同步失败';
    await recordModelSync(providerId, { ok: false, error: message });
    Logger.warn(`[模型自动同步] ${snapshot.name}(${providerId}) 失败: ${message}`);
    return { ok: false, error: message };
  } finally {
    client.release();
  }
}

async function runDueModelSyncs() {
  if (schedulerRunning) return;
  schedulerRunning = true;
  try {
    const settings = await getModelSyncSettings();
    if (!settings.enabled) return;
    const due = await pool.query(`
      SELECT id
      FROM providers
      WHERE model_sync_enabled = TRUE
        AND created_by IS NULL
        AND gateway_id IS NULL
        AND (
          model_sync_last_checked_at IS NULL
          OR model_sync_last_checked_at <= NOW() - ($1 * INTERVAL '1 second')
        )
      ORDER BY model_sync_last_checked_at NULLS FIRST
      LIMIT $2
    `, [settings.interval, SCHEDULER_BATCH_LIMIT]);

    for (const row of due.rows) {
      try {
        await syncProviderModels(row.id);
      } catch (err) {
        Logger.warn(`[模型自动同步] 调度异常 ${row.id}: ${err.message}`);
      }
    }
  } catch (err) {
    Logger.warn(`[模型自动同步] 调度失败: ${err.message}`);
  } finally {
    schedulerRunning = false;
  }
}

function startModelSyncScheduler() {
  if (schedulerTimer) return;
  const tick = () => {
    if (schedulerRunning) return;
    schedulerRunPromise = runDueModelSyncs().catch(err => {
      Logger.warn(`[模型自动同步] tick 失败: ${err.message}`);
    }).finally(() => { schedulerRunPromise = null; });
  };
  schedulerTimer = setInterval(tick, SCHEDULER_TICK_MS);
  schedulerKickoffTimer = setTimeout(tick, 12000);
  schedulerKickoffTimer.unref?.();
  schedulerTimer.unref?.();
  Logger.info('[模型自动同步] 调度器已启动');
}

async function stopModelSyncScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  if (schedulerKickoffTimer) clearTimeout(schedulerKickoffTimer);
  schedulerTimer = null;
  schedulerKickoffTimer = null;
  if (schedulerRunPromise) await schedulerRunPromise;
}

module.exports = {
  MODEL_SYNC_INTERVALS,
  DEFAULT_MODEL_SYNC_INTERVAL,
  normalizeModelSyncInterval,
  getModelSyncSettings,
  syncProviderModels,
  runDueModelSyncs,
  startModelSyncScheduler,
  stopModelSyncScheduler
};
