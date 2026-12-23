'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, requireProviderAccessContext, Logger, fetchProvidersIndex, lookupProvider, proxyPool, ACTIONS, logAction, auditMiddleware, encryptSecret, decryptSecret, validateUrl, upstreamUrl, normalizeUpstreamBaseUrl, normalizeProviderEndpoints, normalizeEndpointsInput, queryProviderQuota, queryProviderQuotaPerKey, saveQuotaSnapshot, getUserPersonalTeam, safeParseQuotaSnapshot, quotaSnapshotResponse, fetchModelsFromBase } = require('./shared');
const { attachBenchmarkRankings } = require('../../../utils/benchmark-rankings');
const { attachModelSeriesIcons } = require('../../../utils/model-series');

router.get('/current-model', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT current_model_id FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [req.authUser.id]
    );
    const currentModelId = result.rows[0]?.current_model_id || null;

    if (!currentModelId) {
      return res.json({ currentModel: null });
    }

    const { groupIdFromRef } = require('../../../utils/routing-groups');
    const groupId = groupIdFromRef(currentModelId);
    if (groupId) {
      const groupResult = await pool.query(
        `SELECT id, name FROM routing_groups
          WHERE id = $1 AND enabled = TRUE AND (user_id IS NULL OR user_id = $2)`,
        [groupId, req.authUser.id]
      );
      const row = groupResult.rows[0];
      return res.json({
        currentModel: row ? {
          id: currentModelId,
          model_id: currentModelId,
          name: row.name || row.id,
          provider: 'routing_group',
          provider_name: '路由组',
          series: 'routing-group',
          description: '',
          alias: '',
          upstream_model_id: row.id,
          icon_url: '',
          series_icon_url: '',
          benchmark_rankings: []
        } : null
      });
    }

    // 获取模型详情
    const modelResult = await pool.query(
      `SELECT m.id, m.name, m.provider, m.series, m.description, m.alias, m.upstream_model_id, m.icon_url,
              m.benchmark_rankings, p.name AS provider_name, p.base_url AS provider_base_url
       FROM models m
       LEFT JOIN providers p ON p.id = m.provider
       WHERE m.id = $1`,
      [currentModelId]
    );
    const currentModel = modelResult.rows[0] || null;
    if (currentModel) {
      await attachBenchmarkRankings(pool, [currentModel]);
      await attachModelSeriesIcons(pool, [currentModel]);
      currentModel.benchmark_rankings = currentModel.benchmark_rankings || [];
      currentModel.series_icon_url = currentModel.series_icon_url || '';
    }
    res.json({ currentModel });
  } catch (error) {
    Logger.error('[获取当前模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/current-model', requireAuth, auditMiddleware(ACTIONS.API_KEY_UPDATE, {
  resourceType: 'api_key',
  descriptionFrom: (req) => `切换当前模型为 ${req.body?.modelId || '-'}`,
  detailsFrom: (req) => ({ model_id: req.body?.modelId }),
}), async (req, res) => {
  const { modelId } = req.body;
  if (!modelId) {
    return res.status(400).json({ error: '请提供模型 ID' });
  }

  try {
    // 验证模型存在且启用，且供应商已启用
    const modelCheck = await pool.query(
      `SELECT m.id, m.name, m.provider, m.series, m.description, m.alias, m.upstream_model_id, m.icon_url,
              m.benchmark_rankings, p.enabled AS provider_enabled, p.name AS provider_name,
              p.base_url AS provider_base_url
       FROM models m JOIN providers p ON m.provider = p.id
       WHERE m.id = $1 AND m.enabled = TRUE`,
      [modelId]
    );
    if (modelCheck.rows.length === 0) {
      return res.status(400).json({ error: '模型不存在或未启用' });
    }
    if (modelCheck.rows[0].provider_enabled === false) {
      return res.status(400).json({ error: '该供应商已禁用，无法选择此模型' });
    }

    // user_teams 是 Team 权限唯一来源；users.team_id 仅作兼容投影。
    const tmCheck = await pool.query(
      `SELECT 1 FROM user_teams ut
       JOIN team_models tm ON tm.team_id = ut.team_id
       WHERE ut.user_id = $1 AND tm.model_id = $2 AND tm.enabled = TRUE
       LIMIT 1`,
      [req.authUser.id, modelId]
    );
    if (tmCheck.rows.length === 0) {
      return res.status(403).json({ error: '您所属的 Team 无权使用该模型' });
    }

    // 更新所有该用户的 API Key 的 current_model_id
    await pool.query(
      'UPDATE api_keys SET current_model_id = $1 WHERE user_id = $2',
      [modelId, req.authUser.id]
    );

    const model = { ...modelCheck.rows[0] };
    await attachBenchmarkRankings(pool, [model]);
    await attachModelSeriesIcons(pool, [model]);
    model.benchmark_rankings = model.benchmark_rankings || [];
    model.series_icon_url = model.series_icon_url || '';
    res.json({ success: true, model });
  } catch (error) {
    Logger.error('[设置当前模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
