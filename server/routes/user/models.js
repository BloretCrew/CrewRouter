'use strict';

// 用户端 子路由：models

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const { normalizeModelMultiplier, normalizeCacheMultiplier } = require('../../utils/billing');
const { attachExpectedMultiplier } = require('../../utils/expected-multiplier');
const { attachBenchmarkRankings } = require('../../utils/benchmark-rankings');
const { attachModelSeriesIcons, fillMissingModelSeries } = require('../../utils/model-series');

const { checkModelOwnership, getUserPersonalTeam } = require('./shared');

// 用户添加模型到个人 Team
router.post('/models', requireAuth, async (req, res) => {
  const { id, provider, series, description, input_price_per_1k_tokens, output_price_per_1k_tokens, cached_output_price_per_1k_tokens, reference_input_price_per_1k_tokens, reference_output_price_per_1k_tokens, rate_limit_rpm, rate_limit_tpm, icon_url, alias, completion_ratio, image_ratio, audio_ratio, model_price, billing_mode, model_multiplier, completion_multiplier, cache_multiplier, upstream_model_id, thinking_model_id, non_thinking_model_id, enabled } = req.body;

  if (!provider) {
    return res.status(400).json({ error: '供应商不能为空' });
  }

  try {
    // Team 用户只能绑定自己拥有的供应商。
    const providerCheck = await pool.query(
      req.personalProviderManager
        ? 'SELECT id FROM providers WHERE id = $1'
        : 'SELECT id FROM providers WHERE id = $1 AND created_by = $2',
      req.personalProviderManager ? [provider] : [provider, req.authUser.id]
    );
    if (providerCheck.rows.length === 0) {
      return res.status(403).json({ error: '只能使用您自己的供应商创建模型' });
    }

    // 获取用户的个人 Team
    const personalTeam = await getUserPersonalTeam(req.authUser.id);
    if (!personalTeam && !req.personalProviderManager) {
      return res.status(404).json({ error: '未找到个人 Team，请联系管理员' });
    }

    // 自动生成模型ID
    const modelId = id || `model_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const upstreamModelId = upstream_model_id || modelId;
    const name = alias || upstreamModelId;

    // 检查模型 ID 是否已存在
    const existing = await pool.query('SELECT id FROM models WHERE id = $1', [modelId]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: '模型 ID 已存在' });
    }

    // 创建模型
    await pool.query(`
      INSERT INTO models (id, name, provider, series, description, enabled,
        input_price_per_1k_tokens, output_price_per_1k_tokens, cached_output_price_per_1k_tokens,
        reference_input_price_per_1k_tokens, reference_output_price_per_1k_tokens,
        rate_limit_rpm, rate_limit_tpm, icon_url, alias,
        completion_ratio, image_ratio, audio_ratio, model_price, billing_mode,
        model_multiplier, completion_multiplier, cache_multiplier, upstream_model_id, thinking_model_id, non_thinking_model_id, created_by, automatic_billing_rates_enabled)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,FALSE)
    `, [modelId, name, provider, series || '', description || '', enabled !== false,
      input_price_per_1k_tokens || 0, output_price_per_1k_tokens || 0, cached_output_price_per_1k_tokens || 0,
      reference_input_price_per_1k_tokens || 0, reference_output_price_per_1k_tokens || 0,
      rate_limit_rpm || 0, rate_limit_tpm || 0, icon_url || '', alias || '',
      completion_ratio || 1.0, image_ratio || 0.0, audio_ratio || 0.0,
      model_price || 0, billing_mode || 'ratio',
      normalizeModelMultiplier(model_multiplier), completion_multiplier || 1.0, normalizeCacheMultiplier(cache_multiplier),
      upstreamModelId, thinking_model_id || '', non_thinking_model_id || '',
      req.personalProviderManager ? null : req.authUser.id]);

    if (!series) {
      await fillMissingModelSeries(pool, [{ id: modelId, name, alias: alias || '', upstream_model_id: upstreamModelId, series: '' }]);
    }

    // 添加到个人 Team
    if (personalTeam) await pool.query(
      'INSERT INTO team_models (team_id, model_id) VALUES ($1, $2) ON CONFLICT (team_id, model_id) DO NOTHING',
      [personalTeam.id, modelId]
    );

    Logger.info(`[用户添加模型] 用户 ${req.authUser.username} 添加了模型 ${modelId}`);
    if (enabled !== false) {
      try {
        require('../../utils/automatic-billing-rates').scheduleNewModelsAutomaticBillingRates([modelId], { db: pool });
      } catch (rateErr) {
        Logger.warn('[用户添加模型] 新模型自动倍率调度失败: ' + rateErr.message);
      }
    }
    res.json({ success: true, model_id: modelId });
  } catch (error) {
    Logger.error('[用户添加模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 用户编辑自己的模型
router.put('/models/:id', requireAuth, auditMiddleware(ACTIONS.USER_MODEL_UPDATE, {
  resourceType: 'model',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新模型 #${req.params.id}`,
}), async (req, res) => {
  const modelId = req.params.id;
  const { series, description, input_price_per_1k_tokens, output_price_per_1k_tokens, cached_output_price_per_1k_tokens, reference_input_price_per_1k_tokens, reference_output_price_per_1k_tokens, rate_limit_rpm, rate_limit_tpm, icon_url, alias, completion_ratio, image_ratio, audio_ratio, model_price, billing_mode, model_multiplier, completion_multiplier, cache_multiplier, upstream_model_id, thinking_model_id, non_thinking_model_id, enabled } = req.body;

  try {
    const ownership = await checkModelOwnership(req.authUser.id, modelId, req.personalProviderManager);
    if (ownership.error) {
      return res.status(ownership.status).json({ error: ownership.error });
    }
    const changesMultiplier = Object.prototype.hasOwnProperty.call(req.body, 'model_multiplier');
    const hasSeriesField = Object.prototype.hasOwnProperty.call(req.body, 'series');

    const upstreamModelId = upstream_model_id || modelId;
    const name = alias || upstreamModelId;

    const updated = await pool.query(`
      UPDATE models SET
        name = $2,
        series = CASE WHEN $27::boolean THEN $3 ELSE series END,
        description = $4, enabled = $5,
        input_price_per_1k_tokens = $6, output_price_per_1k_tokens = $7, cached_output_price_per_1k_tokens = $8,
        reference_input_price_per_1k_tokens = $9, reference_output_price_per_1k_tokens = $10,
        rate_limit_rpm = $11, rate_limit_tpm = $12, icon_url = $13, alias = $14,
        completion_ratio = $15,
        image_ratio = CASE
          WHEN automatic_billing_rates_enabled THEN image_ratio
          ELSE $16
        END,
        audio_ratio = $17,
        model_price = CASE
          WHEN automatic_billing_rates_enabled THEN model_price
          ELSE $18
        END,
        billing_mode = CASE
          WHEN automatic_billing_rates_enabled THEN billing_mode
          ELSE $19
        END,
        model_multiplier = CASE
          WHEN automatic_billing_rates_enabled THEN model_multiplier
          ELSE $20
        END,
        completion_multiplier = $21,
        cache_multiplier = CASE
          WHEN automatic_billing_rates_enabled THEN cache_multiplier
          ELSE COALESCE($25::numeric, cache_multiplier)
        END,
        upstream_model_id = $22,
        thinking_model_id = $23, non_thinking_model_id = $24
      WHERE id = $1 AND ($26::boolean=FALSE OR automatic_billing_rates_enabled=FALSE)
    `, [modelId, name, series || '', description || '', enabled !== false,
      input_price_per_1k_tokens || 0, output_price_per_1k_tokens || 0, cached_output_price_per_1k_tokens || 0,
      reference_input_price_per_1k_tokens || 0, reference_output_price_per_1k_tokens || 0,
      rate_limit_rpm || 0, rate_limit_tpm || 0, icon_url || '', alias || '',
      completion_ratio || 1.0, image_ratio || 0.0, audio_ratio || 0.0,
      model_price || 0, billing_mode || 'ratio',
      normalizeModelMultiplier(model_multiplier), completion_multiplier || 1.0,
      upstreamModelId, thinking_model_id || '', non_thinking_model_id || '',
      cache_multiplier === undefined || cache_multiplier === null || cache_multiplier === ''
        ? null
        : normalizeCacheMultiplier(cache_multiplier),
      changesMultiplier, hasSeriesField]);
    if (!updated.rowCount) {
      return res.status(409).json({ error: '该模型由自动倍率管理，不能手动修改倍率' });
    }
    if (!String(series ?? '').trim()) {
      await fillMissingModelSeries(pool, [{ id: modelId, name, alias: alias || '', upstream_model_id: upstreamModelId, series: '' }]);
    }

    Logger.info(`[用户编辑模型] 用户 ${req.authUser.username} 编辑了模型 ${modelId}`);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[用户编辑模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 用户删除自己的模型
router.delete('/models/:id', requireAuth, auditMiddleware(ACTIONS.USER_MODEL_DELETE, {
  resourceType: 'model',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `删除模型 #${req.params.id}`,
}), async (req, res) => {
  const modelId = req.params.id;

  try {
    const ownership = await checkModelOwnership(req.authUser.id, modelId, req.personalProviderManager);
    if (ownership.error) {
      return res.status(ownership.status).json({ error: ownership.error });
    }

    // 删除模型（CASCADE 会自动清理 team_models 和 api_key_models）
    await pool.query('DELETE FROM models WHERE id = $1', [modelId]);

    Logger.info(`[用户删除模型] 用户 ${req.authUser.username} 删除了模型 ${modelId}`);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[用户删除模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 用户发布模型到默认 Team（放弃管理权）
router.post('/models/:id/publish', requireAuth, auditMiddleware(ACTIONS.USER_MODEL_PUBLISH, {
  resourceType: 'model',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `发布模型 #${req.params.id}`,
}), async (req, res) => {
  const modelId = req.params.id;

  try {
    const ownership = await checkModelOwnership(req.authUser.id, modelId);
    if (ownership.error) {
      return res.status(ownership.status).json({ error: ownership.error });
    }

    // 获取默认 Team
    const defaultTeamResult = await pool.query(
      'SELECT id FROM teams WHERE is_default = TRUE LIMIT 1'
    );
    if (defaultTeamResult.rows.length === 0) {
      return res.status(404).json({ error: '未找到默认 Team，请联系管理员' });
    }
    const defaultTeamId = defaultTeamResult.rows[0].id;

    // 添加到默认 Team
    await pool.query(
      'INSERT INTO team_models (team_id, model_id) VALUES ($1, $2) ON CONFLICT (team_id, model_id) DO NOTHING',
      [defaultTeamId, modelId]
    );

    // 从个人 Team 移除
    await pool.query(
      'DELETE FROM team_models WHERE team_id = $1 AND model_id = $2',
      [ownership.personalTeam.id, modelId]
    );

    // 清除 created_by（失去管理权）
    await pool.query(
      'UPDATE models SET created_by = NULL WHERE id = $1',
      [modelId]
    );

    Logger.info(`[发布模型] 用户 ${req.authUser.username} 发布了模型 ${modelId} 到默认 Team`);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[发布模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ==================== 个人 Team 模型批量管理 ====================
// 获取用户个人 Team 的所有模型
router.get('/my-team-models', requireAuth, async (req, res) => {
  try {
    const personalTeam = await getUserPersonalTeam(req.authUser.id);
    if (!personalTeam) {
      return res.json([]);
    }

    const result = await pool.query(`
      SELECT m.id, m.name, m.alias, m.provider, m.series, m.description, m.enabled,
             m.input_price_per_1k_tokens, m.output_price_per_1k_tokens,
             m.cached_output_price_per_1k_tokens,
             m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens,
             m.reference_cached_output_price_per_1k_tokens,
             m.rate_limit_rpm, m.rate_limit_tpm, m.icon_url, m.benchmark_rankings, m.created_by,
             m.billing_mode, m.model_multiplier, m.completion_multiplier, m.cache_multiplier,
             m.upstream_model_id, m.thinking_model_id, m.non_thinking_model_id,
             p.name AS provider_name, p.base_url AS provider_base_url, p.multiplier_rules AS provider_multiplier_rules,
             COALESCE(NULLIF(m.upstream_model_id, ''), m.id) AS display_upstream_id
      FROM team_models tm
      JOIN models m ON tm.model_id = m.id
      LEFT JOIN providers p ON m.provider = p.id
      WHERE tm.team_id = $1
      ORDER BY m.provider, m.name
    `, [personalTeam.id]);

    await attachExpectedMultiplier(pool, result.rows);
    await attachBenchmarkRankings(pool, result.rows);
    await attachModelSeriesIcons(pool, result.rows);
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取个人Team模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 个人 Team 模型批量删除
router.post('/my-team-models/batch-delete', requireAuth, async (req, res) => {
  const { modelIds } = req.body;
  if (!Array.isArray(modelIds) || modelIds.length === 0) {
    return res.status(400).json({ error: '请提供模型 ID 列表' });
  }

  try {
    const userId = req.authUser.id;
    let deleted = 0;

    for (const modelId of modelIds) {
      const ownership = await checkModelOwnership(userId, modelId);
      if (ownership.error) continue;

      await pool.query('DELETE FROM models WHERE id = $1', [modelId]);
      deleted++;
    }

    Logger.info(`[批量删除个人模型] 用户 ${req.authUser.username} 删除了 ${deleted} 个模型`);
    res.json({ success: true, deleted });
  } catch (error) {
    Logger.error('[批量删除个人模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 个人 Team 模型批量更新
router.post('/my-team-models/batch-update', requireAuth, async (req, res) => {
  const { modelIds, updates } = req.body;
  if (!Array.isArray(modelIds) || modelIds.length === 0) {
    return res.status(400).json({ error: '请提供模型 ID 列表' });
  }
  if (!updates || typeof updates !== 'object') {
    return res.status(400).json({ error: '请提供更新字段' });
  }

  try {
    const userId = req.authUser.id;
    const allowedFields = ['enabled', 'series', 'description', 'alias',
      'input_price_per_1k_tokens', 'output_price_per_1k_tokens',
      'cached_output_price_per_1k_tokens',
      'reference_input_price_per_1k_tokens', 'reference_output_price_per_1k_tokens',
      'rate_limit_rpm', 'rate_limit_tpm', 'icon_url',
      'completion_ratio', 'image_ratio', 'audio_ratio',
      'model_price', 'billing_mode', 'completion_multiplier',
      'upstream_model_id', 'thinking_model_id', 'non_thinking_model_id'];

    const setClauses = [];
    const values = [];
    for (const [key, value] of Object.entries(updates)) {
      if (allowedFields.includes(key)) {
        const parameterIndex = values.length + 1;
        if (key === 'image_ratio') {
          setClauses.push(`image_ratio = CASE WHEN automatic_billing_rates_enabled THEN image_ratio ELSE $${parameterIndex} END`);
        } else if (key === 'completion_multiplier') {
          setClauses.push(`completion_multiplier = CASE WHEN automatic_billing_rates_enabled THEN completion_multiplier ELSE $${parameterIndex} END`);
        } else {
          setClauses.push(`${key} = $${parameterIndex}`);
        }
        values.push(value);
      }
    }

    if (updates.model_multiplier !== undefined) {
      const multiplierIndex = values.length + 1;
      setClauses.push(`model_multiplier = CASE WHEN automatic_billing_rates_enabled THEN model_multiplier ELSE $${multiplierIndex} END`);
      values.push(updates.model_multiplier);
    }

    if (updates.cache_multiplier !== undefined) {
      const cacheIndex = values.length + 1;
      setClauses.push(`cache_multiplier = CASE WHEN automatic_billing_rates_enabled THEN cache_multiplier ELSE $${cacheIndex} END`);
      values.push(updates.cache_multiplier);
    }

    if (setClauses.length === 0) {
      return res.status(400).json({ error: '无有效更新字段' });
    }

    let updated = 0;
    for (const modelId of modelIds) {
      const ownership = await checkModelOwnership(userId, modelId);
      if (ownership.error) continue;
      const query = `UPDATE models SET ${setClauses.join(', ')} WHERE id = $${values.length + 1}`;
      const result = await pool.query(query, [...values, modelId]);
      updated += result.rowCount;
    }

    Logger.info(`[批量更新个人模型] 用户 ${req.authUser.username} 更新了 ${updated} 个模型`);
    res.json({ success: true, updated });
  } catch (error) {
    Logger.error('[批量更新个人模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
