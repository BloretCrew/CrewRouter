'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, requireProviderAccessContext, Logger, fetchProvidersIndex, lookupProvider, proxyPool, ACTIONS, logAction, auditMiddleware, encryptSecret, decryptSecret, validateUrl, upstreamUrl, normalizeUpstreamBaseUrl, normalizeProviderEndpoints, normalizeEndpointsInput, queryProviderQuota, queryProviderQuotaPerKey, saveQuotaSnapshot, getUserPersonalTeam, safeParseQuotaSnapshot, quotaSnapshotResponse, fetchModelsFromBase } = require('./shared');

router.get('/providers/quota', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;

    const providersResult = await pool.query(`
      SELECT DISTINCT p.id, p.name, p.quota_last_ok, p.quota_last_result, p.quota_last_error, p.quota_last_checked_at
      FROM providers p
      JOIN models m ON m.provider = p.id
      JOIN team_models tm ON tm.model_id = m.id
      JOIN user_teams ut ON ut.team_id = tm.team_id
      WHERE ut.user_id = $1 AND p.quota_enabled = TRUE AND p.enabled = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM teams ht
          WHERE ht.id = ut.team_id AND ht.hide_provider_quota = TRUE
        )
      ORDER BY p.name
    `, [userId]);

    const results = [];
    for (const provider of providersResult.rows) results.push(await quotaSnapshotResponse(provider, true));

    res.json({ providers: results });
  } catch (error) {
    Logger.error('[获取供应商额度] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/providers/quota/refresh', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;

    const providersResult = await pool.query(`
      SELECT DISTINCT p.*
      FROM providers p
      JOIN models m ON m.provider = p.id
      JOIN team_models tm ON tm.model_id = m.id
      JOIN user_teams ut ON ut.team_id = tm.team_id
      WHERE ut.user_id = $1 AND p.quota_enabled = TRUE AND p.enabled = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM teams ht
          WHERE ht.id = ut.team_id AND ht.hide_provider_quota = TRUE
        )
      ORDER BY p.name
    `, [userId]);

    const results = [];
    for (const provider of providersResult.rows) {
      try {
        const result = await queryProviderQuotaPerKey(provider);
        const history = await saveQuotaSnapshot(provider.id, result);
        const latest = await pool.query(`SELECT id, name, quota_last_ok, quota_last_result, quota_last_checked_at
          FROM providers WHERE id = $1`, [provider.id]);
        results.push(await quotaSnapshotResponse(latest.rows[0] || provider, false, history));
      } catch (error) {
        Logger.warn(`[用户额度刷新] ${provider.id} 失败`);
        const history = await saveQuotaSnapshot(provider.id, { ok: false, error: '额度查询失败' });
        results.push(await quotaSnapshotResponse({ ...provider, quota_last_ok: false }, false, history));
      }
    }

    res.json({ providers: results });
  } catch (error) {
    Logger.error('[刷新供应商额度] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
