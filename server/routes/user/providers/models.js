'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, requireProviderAccessContext, Logger, fetchProvidersIndex, lookupProvider, proxyPool, ACTIONS, logAction, auditMiddleware, encryptSecret, decryptSecret, validateUrl, upstreamUrl, normalizeUpstreamBaseUrl, normalizeProviderEndpoints, normalizeEndpointsInput, queryProviderQuota, queryProviderQuotaPerKey, saveQuotaSnapshot, getUserPersonalTeam, safeParseQuotaSnapshot, quotaSnapshotResponse, fetchModelsFromBase } = require('./shared');
const { attachBenchmarkRankings } = require('../../../utils/benchmark-rankings');
const { attachModelSeriesIcons, fillMissingModelSeries } = require('../../../utils/model-series');

router.post('/providers/:id/refresh-models', requireAuth, async (req, res) => {
  const providerId = req.params.id;

  try {
    // 检查是否是用户自己的供应商
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    let provider;
    if (hasCreatedBy || req.personalProviderManager) {
      const result = await pool.query(
        req.personalProviderManager
          ? 'SELECT * FROM providers WHERE id = $1'
          : 'SELECT * FROM providers WHERE id = $1 AND created_by = $2',
        req.personalProviderManager ? [providerId] : [providerId, req.authUser.id]
      );
      if (result.rows.length === 0) {
        return res.status(403).json({ error: '您无权操作此供应商' });
      }
      provider = result.rows[0];
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 获取模型列表 - 多端点逐个尝试并合并（只新增不删除，合并可覆盖附加端点独有模型）
    const apiKey = decryptSecret(provider.api_key) || '';

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const mergedModels = new Map();
    const successUrls = [];
    for (const endpoint of normalizeProviderEndpoints(provider).filter(e => e.enabled !== false)) {
      const fetched = await fetchModelsFromBase(provider, endpoint.url, headers);
      if (!fetched) continue;
      successUrls.push(endpoint.url);
      for (const model of fetched) {
        if (!mergedModels.has(model.id)) mergedModels.set(model.id, model);
      }
    }

    if (mergedModels.size === 0) {
      Logger.error(`[用户刷新模型] 所有候选地址都失败`);
      return res.status(400).json({ error: '获取模型列表失败，请检查 Base URL 或手动设置模型列表地址' });
    }

    Logger.info(`[用户刷新模型] 成功获取模型列表: ${successUrls.join(', ')}`);

    const models = [...mergedModels.values()];

    // 获取用户的个人 Team
    const personalTeam = await getUserPersonalTeam(req.authUser.id);

    // 检查 models 表有哪些列
    const modelColCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'models'"
    );
    const modelColNames = modelColCheck.rows.map(r => r.column_name);

    let addedCount = 0;
    const addedModels = [];
    for (const model of models.slice(0, 100)) { // 限制最多添加100个模型
      const modelId = `${providerId}_${model.id}`;
      const upstreamModelId = model.id;

      // 检查模型是否已存在
      const existing = await pool.query('SELECT id FROM models WHERE id = $1', [modelId]);
      if (existing.rows.length > 0) continue;

      // 动态构建模型 INSERT 语句
      const modelInsertCols = ['id', 'name', 'provider', 'upstream_model_id', 'enabled'];
      const modelInsertValues = [modelId, model.id, providerId, upstreamModelId, true];

      if (modelColNames.includes('created_by')) {
        modelInsertCols.push('created_by');
        modelInsertValues.push(req.authUser.id);
      }

      const modelPlaceholders = modelInsertValues.map((_, i) => `$${i + 1}`).join(', ');
      await pool.query(
        `INSERT INTO models (${modelInsertCols.join(', ')}) VALUES (${modelPlaceholders})`,
        modelInsertValues
      );

      // 如果有个人 Team，添加到 Team
      if (personalTeam) {
        await pool.query(
          'INSERT INTO team_models (team_id, model_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [personalTeam.id, modelId]
        );
      }

      addedCount++;
      addedModels.push({
        id: modelId,
        name: model.id,
        upstream_model_id: upstreamModelId,
        series: '',
        alias: '',
        icon_url: '',
        provider_name: provider.name || '',
        provider_base_url: provider.base_url || ''
      });
    }
    if (addedModels.length) await fillMissingModelSeries(pool, addedModels);

    Logger.info(`[用户刷新模型] 用户 ${req.authUser.username} 刷新了供应商 ${providerId}，新增 ${addedCount} 个模型`);
    if (addedModels.length > 0) {
      try {
        require('../../../utils/automatic-billing-rates').scheduleNewModelsAutomaticBillingRates(addedModels.map(m => m.id), { db: pool });
      } catch (rateErr) {
        Logger.warn('[用户刷新模型] 新模型自动倍率调度失败: ' + rateErr.message);
      }
    }
    res.json({ success: true, added: addedCount, total: models.length });
  } catch (error) {
    Logger.error('[用户刷新模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/providers/:id/models', requireAuth, async (req, res) => {
  const providerId = req.params.id;

  try {
    // 检查是否是用户自己的供应商
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    if (hasCreatedBy || req.personalProviderManager) {
      const check = await pool.query(
        req.personalProviderManager
          ? 'SELECT id FROM providers WHERE id = $1'
          : 'SELECT id FROM providers WHERE id = $1 AND created_by = $2',
        req.personalProviderManager ? [providerId] : [providerId, req.authUser.id]
      );
      if (check.rows.length === 0) {
        return res.status(403).json({ error: '您无权访问此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 获取该供应商下的模型
    const result = await pool.query(
      `SELECT m.id, m.name, m.upstream_model_id, m.alias, m.series, m.description, m.enabled, m.icon_url, m.benchmark_rankings,
              m.input_price_per_1k_tokens, m.output_price_per_1k_tokens,
              m.cached_output_price_per_1k_tokens, m.model_multiplier,
              p.name AS provider_name, p.base_url AS provider_base_url
       FROM models m
       JOIN providers p ON p.id = m.provider
       WHERE m.provider = $1
       ORDER BY m.name`,
      [providerId]
    );

    await attachBenchmarkRankings(pool, result.rows);
    await attachModelSeriesIcons(pool, result.rows);
    for (const row of result.rows) {
      row.series_icon_url = row.series_icon_url || '';
      row.benchmark_rankings = row.benchmark_rankings || [];
    }
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取供应商模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.delete('/providers/:providerId/models/:modelId', requireAuth, async (req, res) => {
  const { providerId, modelId } = req.params;

  try {
    // 检查是否是用户自己的供应商
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    if (hasCreatedBy || req.personalProviderManager) {
      const check = await pool.query(
        req.personalProviderManager
          ? 'SELECT id FROM providers WHERE id = $1'
          : 'SELECT id FROM providers WHERE id = $1 AND created_by = $2',
        req.personalProviderManager ? [providerId] : [providerId, req.authUser.id]
      );
      if (check.rows.length === 0) {
        return res.status(403).json({ error: '您无权操作此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 删除模型
    await pool.query('DELETE FROM models WHERE id = $1 AND provider = $2', [modelId, providerId]);

    res.json({ success: true });
  } catch (error) {
    Logger.error('[删除供应商模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/providers/:providerId/models/batch-delete', requireAuth, async (req, res) => {
  const { providerId } = req.params;
  const { modelIds } = req.body;

  if (!modelIds || !Array.isArray(modelIds) || modelIds.length === 0 || modelIds.length > 500 || modelIds.some(id => typeof id !== 'string' || id.length > 200)) {
    return res.status(400).json({ error: '请选择有效模型（最多 500 个）' });
  }

  try {
    // 检查是否是用户自己的供应商
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    if (hasCreatedBy || req.personalProviderManager) {
      const check = await pool.query(
        req.personalProviderManager
          ? 'SELECT id FROM providers WHERE id = $1'
          : 'SELECT id FROM providers WHERE id = $1 AND created_by = $2',
        req.personalProviderManager ? [providerId] : [providerId, req.authUser.id]
      );
      if (check.rows.length === 0) {
        return res.status(403).json({ error: '您无权操作此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 批量删除模型
    const placeholders = modelIds.map((_, i) => `$${i + 2}`).join(', ');
    await pool.query(
      `DELETE FROM models WHERE provider = $1 AND id IN (${placeholders})`,
      [providerId, ...modelIds]
    );

    res.json({ success: true, deleted: modelIds.length });
  } catch (error) {
    Logger.error('[批量删除供应商模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/providers/:providerId/models/batch-update', requireAuth, async (req, res) => {
  const { providerId } = req.params;
  const { modelIds, updates } = req.body;

  if (!modelIds || !Array.isArray(modelIds) || modelIds.length === 0 || modelIds.length > 500 || modelIds.some(id => typeof id !== 'string' || id.length > 200)) {
    return res.status(400).json({ error: '请选择有效模型（最多 500 个）' });
  }

  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return res.status(400).json({ error: '请提供更新内容' });
  }

  try {
    // 检查是否是用户自己的供应商
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    if (hasCreatedBy || req.personalProviderManager) {
      const check = await pool.query(
        req.personalProviderManager
          ? 'SELECT id FROM providers WHERE id = $1'
          : 'SELECT id FROM providers WHERE id = $1 AND created_by = $2',
        req.personalProviderManager ? [providerId] : [providerId, req.authUser.id]
      );
      if (check.rows.length === 0) {
        return res.status(403).json({ error: '您无权操作此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 构建更新语句
    const allowedFields = ['enabled', 'input_price_per_1k_tokens', 'output_price_per_1k_tokens', 'cached_output_price_per_1k_tokens', 'series', 'description', 'alias'];
    const updateClauses = [];
    const values = [providerId];
    let paramIndex = 2;

    const unknownFields = Object.keys(updates).filter(key => !allowedFields.includes(key));
    if (unknownFields.length) return res.status(400).json({ error: '包含不支持的更新字段' });
    for (const [key, value] of Object.entries(updates)) {
      if (key.endsWith('_price_per_1k_tokens') && (!Number.isFinite(Number(value)) || Number(value) < 0)) {
        return res.status(400).json({ error: '模型价格必须为非负数字' });
      }
      if (key === 'enabled' && typeof value !== 'boolean') return res.status(400).json({ error: '启用状态无效' });
      if (['series', 'description', 'alias'].includes(key) && typeof value !== 'string') return res.status(400).json({ error: '模型文本字段格式无效' });
      updateClauses.push(`${key} = $${paramIndex}`);
      values.push(value);
      paramIndex++;
    }

    if (updateClauses.length === 0) {
      return res.status(400).json({ error: '没有有效的更新内容' });
    }

    // 批量更新
    const placeholders = modelIds.map((_, i) => `$${paramIndex + i}`).join(', ');
    const query = `
      UPDATE models
      SET ${updateClauses.join(', ')}
      WHERE provider = $1 AND id IN (${placeholders})
    `;

    const result = await pool.query(query, [...values, ...modelIds]);

    Logger.info(`[批量更新模型] 用户 ${req.authUser.username} 更新了 ${result.rowCount} 个模型`);
    res.json({ success: true, updated: result.rowCount });
  } catch (error) {
    Logger.error('[批量更新模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
