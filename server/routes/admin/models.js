'use strict';

// 管理端 子路由：models

const express = require('express');

const router = express.Router();

const { clearDisabledModelBindings, invalidateModelKeyCaches } = require('../../utils/model-access-cleanup');
const crypto = require('crypto');
const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const { normalizeTestUserAgent } = require('../../utils/model-test');
const { normalizeModelMultiplier, normalizeCacheMultiplier } = require('../../utils/billing');
const { normalizeExternalRankings } = require('../../utils/benchmark-rankings');
const { syncExternalBenchmarks, importExternalBenchmarks } = require('../../utils/benchmark-ranking-sync');
const { fillMissingModelSeries, isSupportedSeriesIconUrl, attachModelSeriesIcons } = require('../../utils/model-series');

const { addModelsToFrontierTeams, purgeModelsCompletely } = require('./shared');

// 同步外部模型榜单（Artificial Analysis / Arena）
router.post('/model-benchmarks/sync', requireAuth, requireAdmin, async (req, res) => {
  const requested = req.body?.sources;
  const sources = Array.isArray(requested) && requested.length ? requested : ['artificial_analysis', 'arena'];
  if (sources.some(source => !['artificial_analysis', 'arena'].includes(source))) {
    return res.status(400).json({ error: '不支持的榜单来源' });
  }
  try {
    const results = await syncExternalBenchmarks(pool, sources);
    const succeeded = results.filter(item => item.ok).length;
    const failed = results.filter(item => !item.ok);
    if (!succeeded) {
      return res.status(failed[0]?.status || 502).json({ error: failed[0]?.error || '榜单同步失败', results });
    }
    res.json({ success: true, results, failed: failed.length });
  } catch (error) {
    Logger.error('[同步模型榜单] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/model-benchmarks', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const params = [];
    let where = '';
    if (source) {
      params.push(source);
      where = 'WHERE source = $1';
    }
    const result = await pool.query(
      `SELECT id, model_id, model_name, source, source_label, category, score_label, score, rank, config, updated_at, url, fetched_at
       FROM model_benchmark_rankings ${where}
       ORDER BY source, category, rank NULLS LAST, model_name
       LIMIT 1000`,
      params
    );
    res.json({ items: result.rows });
  } catch (error) {
    Logger.error('[获取模型榜单] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 导入自定义模型榜单 JSON
router.post('/model-benchmarks/import', requireAuth, requireAdmin, async (req, res) => {
  try {
    const payload = req.body?.rankings ?? req.body?.data ?? req.body;
    const result = await importExternalBenchmarks(pool, payload);
    res.json({ success: true, ...result });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    Logger.error('[导入模型榜单] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 创建/更新模型
router.post('/models', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_MODEL_CREATE, {
  resourceType: 'model',
  resourceIdFrom: (req, res) => res._logBody?.id,
  descriptionFrom: (req) => `创建模型「${req.body?.name || req.body?.id || '-'}」`,
}), async (req, res) => {
  const { id, provider, series, description, enabled, input_price_per_1k_tokens, output_price_per_1k_tokens, cached_output_price_per_1k_tokens, reference_input_price_per_1k_tokens, reference_output_price_per_1k_tokens, reference_cached_output_price_per_1k_tokens, rate_limit_rpm, rate_limit_tpm, icon_url, alias,
    completion_ratio, image_ratio, audio_ratio, model_price, billing_mode, fixed_billing_unit, thinking_model_id, non_thinking_model_id,
    model_multiplier, completion_multiplier, cache_multiplier, forward_reasoning_effort, benchmark_rankings } = req.body;
  if (!provider) {
    return res.status(400).json({ error: '提供商不能为空' });
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled 必须是布尔值' });
  // 有 id → 更新已有模型；无 id → 生成 UUID 创建新模型
  const modelId = id || crypto.randomUUID();
  const upstreamModelId = req.body.upstream_model_id || modelId;
  const name = alias || upstreamModelId;
  const hasSeriesField = Object.prototype.hasOwnProperty.call(req.body, 'series');
  let parsedContextWindow = null;
  const hasContextWindow = Object.prototype.hasOwnProperty.call(req.body, 'context_window');
  if (hasContextWindow) {
    const parsedWindow = Number(req.body.context_window);
    if (req.body.context_window !== null && req.body.context_window !== '' && !(Number.isFinite(parsedWindow) && parsedWindow > 0)) {
      return res.status(400).json({ error: 'context_window 必须是正整数或空' });
    }
    parsedContextWindow = Number.isFinite(parsedWindow) && parsedWindow > 0 ? Math.round(parsedWindow) : null;
  }
  let client;
  try {
    if (enabled === false) {
      client = await pool.connect();
      await client.query('BEGIN');
    }
    const savedModel = await (client || pool).query(`
      INSERT INTO models (id, name, provider, series, description, enabled, input_price_per_1k_tokens, output_price_per_1k_tokens, cached_output_price_per_1k_tokens, reference_input_price_per_1k_tokens, reference_output_price_per_1k_tokens, reference_cached_output_price_per_1k_tokens, rate_limit_rpm, rate_limit_tpm, icon_url, alias,
        completion_ratio, image_ratio, audio_ratio, model_price, billing_mode, fixed_billing_unit, thinking_model_id, non_thinking_model_id,
        model_multiplier, completion_multiplier, cache_multiplier, upstream_model_id, forward_reasoning_effort, benchmark_rankings)
      VALUES ($1, $2, $3, $4, $5, COALESCE($6::boolean, TRUE), $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30::jsonb)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        provider = EXCLUDED.provider,
        series = CASE WHEN $31::boolean THEN EXCLUDED.series ELSE models.series END,
        description = EXCLUDED.description,
        enabled = COALESCE($6::boolean, models.enabled),
        input_price_per_1k_tokens = EXCLUDED.input_price_per_1k_tokens,
        output_price_per_1k_tokens = EXCLUDED.output_price_per_1k_tokens,
        cached_output_price_per_1k_tokens = EXCLUDED.cached_output_price_per_1k_tokens,
        reference_input_price_per_1k_tokens = EXCLUDED.reference_input_price_per_1k_tokens,
        reference_output_price_per_1k_tokens = EXCLUDED.reference_output_price_per_1k_tokens,
        reference_cached_output_price_per_1k_tokens = EXCLUDED.reference_cached_output_price_per_1k_tokens,
        rate_limit_rpm = EXCLUDED.rate_limit_rpm,
        rate_limit_tpm = EXCLUDED.rate_limit_tpm,
        icon_url = EXCLUDED.icon_url,
        alias = EXCLUDED.alias,
        completion_ratio = EXCLUDED.completion_ratio,
        image_ratio = CASE
          WHEN models.automatic_billing_rates_enabled THEN 1.0
          ELSE EXCLUDED.image_ratio
        END,
        audio_ratio = EXCLUDED.audio_ratio,
        model_price = CASE
          WHEN models.automatic_billing_rates_enabled THEN models.model_price
          ELSE EXCLUDED.model_price
        END,
        billing_mode = CASE
          WHEN models.automatic_billing_rates_enabled THEN models.billing_mode
          ELSE EXCLUDED.billing_mode
        END,
        fixed_billing_unit = CASE
          WHEN models.automatic_billing_rates_enabled THEN models.fixed_billing_unit
          ELSE EXCLUDED.fixed_billing_unit
        END,
        thinking_model_id = EXCLUDED.thinking_model_id,
        non_thinking_model_id = EXCLUDED.non_thinking_model_id,
        model_multiplier = CASE
          WHEN models.automatic_billing_rates_enabled THEN models.model_multiplier
          ELSE EXCLUDED.model_multiplier
        END,
        completion_multiplier = EXCLUDED.completion_multiplier,
        cache_multiplier = CASE
          WHEN models.automatic_billing_rates_enabled THEN models.cache_multiplier
          ELSE EXCLUDED.cache_multiplier
        END,
        upstream_model_id = EXCLUDED.upstream_model_id,
        forward_reasoning_effort = EXCLUDED.forward_reasoning_effort,
        benchmark_rankings = EXCLUDED.benchmark_rankings
      RETURNING (xmax = 0) AS is_insert
    `, [modelId, name, provider, series || '', description, enabled === undefined ? null : enabled, input_price_per_1k_tokens || 0, output_price_per_1k_tokens || 0, cached_output_price_per_1k_tokens || 0, reference_input_price_per_1k_tokens || 0, reference_output_price_per_1k_tokens || 0, reference_cached_output_price_per_1k_tokens || 0, rate_limit_rpm || 0, rate_limit_tpm || 0, icon_url || '', alias || '',
      completion_ratio || 1.0, image_ratio || 0.0, audio_ratio || 0.0, model_price || 0, billing_mode || 'ratio', fixed_billing_unit || '', thinking_model_id || '', non_thinking_model_id || '',
      normalizeModelMultiplier(model_multiplier), completion_multiplier || 1.0, normalizeCacheMultiplier(cache_multiplier), upstreamModelId, forward_reasoning_effort === true, JSON.stringify(normalizeExternalRankings(benchmark_rankings)), hasSeriesField]);
    if (hasContextWindow) {
      await pool.query('ALTER TABLE models ADD COLUMN IF NOT EXISTS context_window INTEGER');
      await (client || pool).query('UPDATE models SET context_window = $1 WHERE id = $2', [
        parsedContextWindow, modelId,
      ]);
    }
    if (!series) {
      await fillMissingModelSeries(client || pool, [{ id: modelId, name, alias: alias || '', upstream_model_id: upstreamModelId, series: '' }], { inTransaction: !!client });
    }

    if (enabled === false) {
      const keyIds = await clearDisabledModelBindings(client, [modelId]);
      await client.query('COMMIT');
      client.release();
      client = null;
      invalidateModelKeyCaches(keyIds);
    }

    // 新模型（或重新保存且系统启用）自动挂载到前沿 Team
    if (enabled !== false) {
      try {
        await addModelsToFrontierTeams(modelId);
      } catch (e) {
        Logger.warn('[创建模型] 自动添加到前沿Team失败:', e.message);
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'test_user_agent') && provider) {
      try {
        await pool.query(
          `ALTER TABLE providers ADD COLUMN IF NOT EXISTS test_user_agent TEXT DEFAULT ''`
        );
        await pool.query(
          `UPDATE providers SET test_user_agent = $1 WHERE id = $2`,
          [normalizeTestUserAgent(req.body.test_user_agent), provider]
        );
      } catch (e) {
        Logger.warn(`[创建/更新模型] 保存供应商测试 UA 失败: ${e.message}`);
      }
    }

    if (enabled !== false && savedModel.rows?.[0]?.is_insert) {
      try {
        require('../../utils/automatic-billing-rates').scheduleNewModelsAutomaticBillingRates([modelId], { db: pool });
      } catch (rateErr) {
        Logger.warn('[创建模型] 新模型自动倍率调度失败: ' + rateErr.message);
      }
    }
    res.json({ success: true, id: modelId });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    Logger.error('[创建/更新模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  } finally {
    if (client) client.release();
  }
});

// 删除模型（清理 Key/Team/Fusion 等关联后再删）
router.delete('/models/:id', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_MODEL_DELETE, {
  resourceType: 'model',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `删除模型 #${req.params.id}`,
}), async (req, res) => {
  try {
    const id = req.params.id;
    const exists = await pool.query('SELECT id FROM models WHERE id = $1', [id]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: '模型不存在' });
    }
    await purgeModelsCompletely(pool, [id]);
    Logger.info(`[模型] 已删除模型 ${id}`);
    res.json({ success: true, deleted: 1 });
  } catch (error) {
    Logger.error('[删除模型] 错误:', error);
    res.status(500).json({ error: '删除失败: ' + (error.message || '服务器错误') });
  }
});

// 批量删除模型
router.post('/models/batch-delete', requireAuth, requireProviderManager, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择要删除的模型' });
  }
  try {
    const uniqueIds = [...new Set(ids.map(String).filter(Boolean))];
    await purgeModelsCompletely(pool, uniqueIds);
    Logger.info(`[模型] 批量删除了 ${uniqueIds.length} 个模型`);
    res.json({ success: true, deleted: uniqueIds.length });
  } catch (error) {
    Logger.error('[批量删除模型] 错误:', error);
    res.status(500).json({ error: '批量删除失败: ' + (error.message || '服务器错误') });
  }
});

// 批量启用/禁用模型
router.post('/models/batch-update', requireAuth, requireProviderManager, async (req, res) => {
  const { ids, enabled } = req.body || {};
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: '请提供 enabled 布尔值' });
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.trim())) {
    return res.status(400).json({ error: '请选择模型' });
  }
  const uniqueIds = [...new Set(ids)];
  let client;
  let keyIds = [];
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // 兼容 Team 插入外键的 KEY SHARE，避免与其 API Key 锁形成环路。
    const targets = await client.query(`SELECT m.id, p.created_by FROM models m
      JOIN providers p ON p.id = m.provider WHERE m.id = ANY($1::text[]) ORDER BY m.id FOR NO KEY UPDATE OF m`, [uniqueIds]);
    if (targets.rows.length !== uniqueIds.length) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '模型不存在' });
    }
    await client.query('UPDATE models SET enabled = $1 WHERE id = ANY($2)', [enabled, uniqueIds]);
    if (!enabled) keyIds = await clearDisabledModelBindings(client, uniqueIds);
    await client.query('COMMIT');
    client.release();
    client = null;
    invalidateModelKeyCaches(keyIds);
    if (enabled === true) {
      try {
        await addModelsToFrontierTeams(ids);
      } catch (e) {
        Logger.warn('[批量启用模型] 自动添加到前沿Team失败:', e.message);
      }
    }
    res.json({ success: true, updated: uniqueIds.length, cleared_keys: keyIds.length });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    invalidateModelKeyCaches(keyIds);
    Logger.error('[批量更新模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  } finally {
    if (client) client.release();
  }
});

// 批量添加模型（从供应商拉取）
router.post('/models/batch-add', requireAuth, requireProviderManager, async (req, res) => {
  const { models: modelIds, provider } = req.body;
  if (!Array.isArray(modelIds) || modelIds.length === 0) {
    return res.status(400).json({ error: '请选择模型' });
  }
  try {
    let added = 0;
    const newModelUuids = [];
    const newModels = [];
    for (const modelId of modelIds) {
      // 同一供应商下同名模型不重复添加
      const existing = await pool.query(
        'SELECT id FROM models WHERE upstream_model_id = $1 AND provider = $2',
        [modelId, provider]
      );
      if (existing.rows.length > 0) continue;

      const uuid = crypto.randomUUID();
      await pool.query(
        `INSERT INTO models (id, name, provider, enabled, upstream_model_id)
         VALUES ($1, $2, $3, TRUE, $4)`,
        [uuid, modelId, provider, modelId]
      );
      newModelUuids.push(uuid);
      newModels.push({ id: uuid, name: modelId, upstream_model_id: modelId, series: '' });
      added++;
    }
    if (newModels.length) await fillMissingModelSeries(pool, newModels);
    // 新模型自动启用到前沿 Team
    if (newModelUuids.length > 0) {
      try {
        await addModelsToFrontierTeams(newModelUuids);
      } catch (e) {
        Logger.warn('[批量添加模型] 自动添加到前沿Team失败:', e.message);
      }
    }
    Logger.info(`[模型] 批量添加了 ${added} 个模型`);
    if (newModelUuids.length > 0) {
      try {
        require('../../utils/automatic-billing-rates').scheduleNewModelsAutomaticBillingRates(newModelUuids, { db: pool });
      } catch (rateErr) {
        Logger.warn('[批量添加模型] 新模型自动倍率调度失败: ' + rateErr.message);
      }
    }
    res.json({ success: true, added });
  } catch (error) {
    Logger.error('[批量添加模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量设置固定价格
router.post('/models/batch-update-prices', requireAuth, requireProviderManager, async (req, res) => {
  const { ids, mode, percentage, input_price, output_price, cached_output_price } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择模型' });
  }
  try {
    if (mode === 'multiply') {
      const factor = 1 + (percentage / 100);
      await pool.query(
        `UPDATE models SET
          input_price_per_1k_tokens = input_price_per_1k_tokens * $1,
          output_price_per_1k_tokens = output_price_per_1k_tokens * $1,
          cached_output_price_per_1k_tokens = cached_output_price_per_1k_tokens * $1
         WHERE id = ANY($2)`,
        [factor, ids]
      );
    } else {
      await pool.query(
        `UPDATE models SET
          input_price_per_1k_tokens = $1,
          output_price_per_1k_tokens = $2,
          cached_output_price_per_1k_tokens = $3
         WHERE id = ANY($4)`,
        [input_price, output_price, cached_output_price, ids]
      );
    }
    Logger.info(`[模型] 批量更新了 ${ids.length} 个模型的价格`);
    res.json({ success: true, updated: ids.length });
  } catch (error) {
    Logger.error('[批量更新价格] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// JSON 批量定价
router.post('/models/batch-set-prices', requireAuth, requireProviderManager, async (req, res) => {
  const { prices } = req.body;
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) {
    return res.status(400).json({ error: '参数格式错误' });
  }
  try {
    let updated = 0;
    const notFound = [];
    for (const [modelId, p] of Object.entries(prices)) {
      const input = p.in ?? p.input ?? p.input_price_per_1k_tokens;
      const output = p.out ?? p.output ?? p.output_price_per_1k_tokens;
      const cachedOutput = p.cached ?? p.cached_output ?? p.cached_output_price_per_1k_tokens;
      if (input === undefined && output === undefined && cachedOutput === undefined) continue;
      const result = await pool.query(
        `UPDATE models SET
          input_price_per_1k_tokens = COALESCE($1, input_price_per_1k_tokens),
          output_price_per_1k_tokens = COALESCE($2, output_price_per_1k_tokens),
          cached_output_price_per_1k_tokens = COALESCE($3, cached_output_price_per_1k_tokens)
         WHERE id = $4`,
        [input ?? null, output ?? null, cachedOutput ?? null, modelId]
      );
      if (result.rowCount > 0) {
        updated++;
      } else {
        notFound.push(modelId);
      }
    }
    Logger.info(`[模型] JSON批量定价: 更新 ${updated} 个, 未找到 ${notFound.length} 个`);
    res.json({ success: true, updated, notFound });
  } catch (error) {
    Logger.error('[JSON批量定价] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// JSON 批量定参考价
router.post('/models/batch-set-reference-prices', requireAuth, requireProviderManager, async (req, res) => {
  const { prices } = req.body;
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) {
    return res.status(400).json({ error: '参数格式错误' });
  }
  try {
    let updated = 0;
    const notFound = [];
    for (const [modelId, p] of Object.entries(prices)) {
      const input = p.in ?? p.input ?? p.reference_input_price_per_1k_tokens;
      const output = p.out ?? p.output ?? p.reference_output_price_per_1k_tokens;
      if (input === undefined && output === undefined) continue;
      const result = await pool.query(
        `UPDATE models SET
          reference_input_price_per_1k_tokens = COALESCE($1, reference_input_price_per_1k_tokens),
          reference_output_price_per_1k_tokens = COALESCE($2, reference_output_price_per_1k_tokens)
         WHERE id = $3`,
        [input ?? null, output ?? null, modelId]
      );
      if (result.rowCount > 0) {
        updated++;
      } else {
        notFound.push(modelId);
      }
    }
    Logger.info(`[模型] JSON批量定参考价: 更新 ${updated} 个, 未找到 ${notFound.length} 个`);
    res.json({ success: true, updated, notFound });
  } catch (error) {
    Logger.error('[JSON批量定参考价] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量更新速率限制
router.post('/models/batch-update-ratelimit', requireAuth, requireProviderManager, async (req, res) => {
  const { ids, rate_limit_rpm, rate_limit_tpm } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择模型' });
  }
  try {
    await pool.query(
      `UPDATE models SET rate_limit_rpm = $1, rate_limit_tpm = $2 WHERE id = ANY($3)`,
      [rate_limit_rpm || 0, rate_limit_tpm || 0, ids]
    );
    Logger.info(`[模型] 批量设置了 ${ids.length} 个模型的速率限制`);
    res.json({ success: true, updated: ids.length });
  } catch (error) {
    Logger.error('[批量设置速率限制] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量更新描述
router.post('/models/batch-update-description', requireAuth, requireProviderManager, async (req, res) => {
  const { ids, description, mode } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择模型' });
  }
  try {
    if (mode === 'append') {
      await pool.query(
        `UPDATE models SET description = COALESCE(description, '') || $1 WHERE id = ANY($2)`,
        [description, ids]
      );
    } else if (mode === 'prepend') {
      await pool.query(
        `UPDATE models SET description = $1 || COALESCE(description, '') WHERE id = ANY($2)`,
        [description, ids]
      );
    } else {
      await pool.query(
        `UPDATE models SET description = $1 WHERE id = ANY($2)`,
        [description, ids]
      );
    }
    Logger.info(`[模型] 批量更新了 ${ids.length} 个模型的描述`);
    res.json({ success: true, updated: ids.length });
  } catch (error) {
    Logger.error('[批量更新描述] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量更新系列
router.post('/models/batch-update-series', requireAuth, requireProviderManager, async (req, res) => {
  const { ids, series } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择模型' });
  }
  try {
    await pool.query(
      `UPDATE models SET series = $1 WHERE id = ANY($2)`,
      [series || '', ids]
    );
    Logger.info(`[模型] 批量设置了 ${ids.length} 个模型的系列`);
    res.json({ success: true, updated: ids.length });
  } catch (error) {
    Logger.error('[批量设置系列] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取所有系列图标
router.get('/series-icons', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM series ORDER BY name');
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取系列图标] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 系列下拉所需的最小模型身份：让系列选项也能走统一的图标回退规则
router.get('/series-icon-options', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT COALESCE(s.name, TRIM(m.series)) AS series,
              COALESCE(s.icon_url, '') AS icon_url,
              m.upstream_model_id, m.alias, m.name,
              p.name AS provider_name, p.base_url AS provider_base_url
       FROM models m
       LEFT JOIN providers p ON p.id = m.provider
       LEFT JOIN series s ON LOWER(TRIM(m.series)) = LOWER(TRIM(s.name))
       WHERE COALESCE(TRIM(m.series), '') <> ''
       ORDER BY series, m.name`
    );
    const byName = new Map();
    for (const row of result.rows) {
      const name = String(row?.series ?? '').trim();
      if (!name || byName.has(name)) continue;
      const iconUrl = String(row?.icon_url ?? '').trim();
      byName.set(name, {
        value: name,
        label: name,
        name,
        series: name,
        model_series: name,
        series_icon_url: iconUrl,
        icon_url: iconUrl,
        upstream_model_id: row.upstream_model_id || '',
        alias: row.alias || '',
        model_name: row.name || '',
        provider_name: row.provider_name || '',
        provider_base_url: row.provider_base_url || ''
      });
    }
    const options = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    if (options.length) await attachModelSeriesIcons(pool, options);
    res.json(options);
  } catch (error) {
    Logger.error('[获取系列图标选项] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 设置系列图标
router.post('/series-icons', requireAuth, requireProviderManager, async (req, res) => {
  const { name, icon_url } = req.body;
  const seriesName = String(name ?? '').trim();
  const iconUrl = String(icon_url ?? '').trim();
  if (!seriesName) return res.status(400).json({ error: '系列名称不能为空' });
  if (iconUrl && !isSupportedSeriesIconUrl(iconUrl)) return res.status(400).json({ error: '图标 URL 无效' });
  try {
    await pool.query(
      `INSERT INTO series (name, icon_url) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET icon_url = $2`,
      [seriesName, iconUrl]
    );
    Logger.info(`[系列图标] 设置: ${seriesName}`);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[设置系列图标] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除系列图标
router.delete('/series-icons/:name', requireAuth, requireProviderManager, async (req, res) => {
  try {
    await pool.query('DELETE FROM series WHERE name = $1', [req.params.name]);
    Logger.info(`[系列图标] 删除: ${req.params.name}`);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[删除系列图标] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量将缓存输出价格设置为输出价格
router.post('/models/batch-sync-cached-price', requireAuth, requireProviderManager, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择模型' });
  }
  try {
    await pool.query(
      `UPDATE models SET cached_output_price_per_1k_tokens = output_price_per_1k_tokens WHERE id = ANY($1)`,
      [ids]
    );
    Logger.info(`[模型] 批量同步了 ${ids.length} 个模型的缓存价格为输出价格`);
    res.json({ success: true, updated: ids.length });
  } catch (error) {
    Logger.error('[批量同步缓存价格] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// JSON 批量设置参考价
router.post('/models/batch-set-reference-prices', requireAuth, requireProviderManager, async (req, res) => {
  const { prices } = req.body;
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) {
    return res.status(400).json({ error: '参数格式错误' });
  }
  try {
    let updated = 0;
    const notFound = [];
    for (const [modelId, p] of Object.entries(prices)) {
      const refInput = p.ref_in ?? p.ref_input ?? p.reference_input_price_per_1k_tokens;
      const refOutput = p.ref_out ?? p.ref_output ?? p.reference_output_price_per_1k_tokens;
      const refCachedOutput = p.ref_cached ?? p.ref_cached_output ?? p.reference_cached_output_price_per_1k_tokens;
      if (refInput === undefined && refOutput === undefined && refCachedOutput === undefined) continue;
      const result = await pool.query(
        `UPDATE models SET
          reference_input_price_per_1k_tokens = COALESCE($1, reference_input_price_per_1k_tokens),
          reference_output_price_per_1k_tokens = COALESCE($2, reference_output_price_per_1k_tokens),
          reference_cached_output_price_per_1k_tokens = COALESCE($3, reference_cached_output_price_per_1k_tokens)
         WHERE id = $4`,
        [refInput ?? null, refOutput ?? null, refCachedOutput ?? null, modelId]
      );
      if (result.rowCount > 0) {
        updated++;
      } else {
        notFound.push(modelId);
      }
    }
    Logger.info(`[模型] JSON批量设置参考价: 更新 ${updated} 个, 未找到 ${notFound.length} 个`);
    res.json({ success: true, updated, notFound });
  } catch (error) {
    Logger.error('[JSON批量设置参考价] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 按参考价百分比批量设置价格（预览模式）
router.post('/models/batch-adjust-by-reference-preview', requireAuth, requireProviderManager, async (req, res) => {
  const { ids, input_pct, output_pct, cached_output_pct } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择模型' });
  }
  try {
    const result = await pool.query(
      `SELECT m.id, m.name, m.alias, m.upstream_model_id, m.series, m.icon_url,
        COALESCE(s.name, TRIM(m.series), '') AS model_series,
        COALESCE(s.icon_url, '') AS series_icon_url,
        p.name AS provider_name, p.base_url AS provider_base_url,
        input_price_per_1k_tokens, output_price_per_1k_tokens, cached_output_price_per_1k_tokens,
        reference_input_price_per_1k_tokens, reference_output_price_per_1k_tokens, reference_cached_output_price_per_1k_tokens
       FROM models m
       LEFT JOIN providers p ON p.id = m.provider
       LEFT JOIN series s ON LOWER(TRIM(m.series)) = LOWER(TRIM(s.name))
       WHERE m.id = ANY($1)`,
      [ids]
    );
    await attachModelSeriesIcons(pool, result.rows);
    const preview = result.rows.map(m => ({
      id: m.id,
      name: m.name,
      alias: m.alias || '',
      upstream_model_id: m.upstream_model_id || '',
      series: m.model_series || m.series || '',
      model_series: m.model_series || m.series || '',
      icon_url: m.icon_url || '',
      series_icon_url: m.series_icon_url || '',
      provider_name: m.provider_name || '',
      provider_base_url: m.provider_base_url || '',
      current_input: parseFloat(m.input_price_per_1k_tokens || 0),
      current_output: parseFloat(m.output_price_per_1k_tokens || 0),
      current_cached_output: parseFloat(m.cached_output_price_per_1k_tokens || 0),
      ref_input: parseFloat(m.reference_input_price_per_1k_tokens || 0),
      ref_output: parseFloat(m.reference_output_price_per_1k_tokens || 0),
      ref_cached_output: parseFloat(m.reference_cached_output_price_per_1k_tokens || 0),
      new_input: input_pct != null ? parseFloat((parseFloat(m.reference_input_price_per_1k_tokens || 0) * input_pct / 100).toFixed(6)) : null,
      new_output: output_pct != null ? parseFloat((parseFloat(m.reference_output_price_per_1k_tokens || 0) * output_pct / 100).toFixed(6)) : null,
      new_cached_output: cached_output_pct != null ? parseFloat((parseFloat(m.reference_cached_output_price_per_1k_tokens || 0) * cached_output_pct / 100).toFixed(6)) : null,
    }));
    res.json({ preview });
  } catch (error) {
    Logger.error('[按参考价预览] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 按参考价百分比批量设置价格（执行）
router.post('/models/batch-adjust-by-reference', requireAuth, requireProviderManager, async (req, res) => {
  const { ids, input_pct, output_pct, cached_output_pct } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择模型' });
  }
  try {
    const sets = [];
    const params = [ids];
    let idx = 2;
    if (input_pct != null) {
      sets.push(`input_price_per_1k_tokens = reference_input_price_per_1k_tokens * $${idx++} / 100`);
      params.push(input_pct);
    }
    if (output_pct != null) {
      sets.push(`output_price_per_1k_tokens = reference_output_price_per_1k_tokens * $${idx++} / 100`);
      params.push(output_pct);
    }
    if (cached_output_pct != null) {
      sets.push(`cached_output_price_per_1k_tokens = reference_cached_output_price_per_1k_tokens * $${idx++} / 100`);
      params.push(cached_output_pct);
    }
    if (sets.length === 0) {
      return res.status(400).json({ error: '请至少设置一个百分比' });
    }
    await pool.query(
      `UPDATE models SET ${sets.join(', ')} WHERE id = ANY($1)`,
      params
    );
    Logger.info(`[模型] 按参考价百分比批量设置了 ${ids.length} 个模型的价格`);
    res.json({ success: true, updated: ids.length });
  } catch (error) {
    Logger.error('[按参考价百分比设置价格] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

require('../../utils/quota-cycle-analysis').registerQuotaCycleRoutes(router, pool, [requireAuth, requireProviderManager], 'admin');

router.get('/stats/provider-quota', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { queryProviderQuotaOverview } = require('../../utils/provider-quota-stats');
    res.json(await queryProviderQuotaOverview(pool, req.query, 'admin'));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    Logger.error('[供应商额度统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
