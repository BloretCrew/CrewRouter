'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, hasDuplicateIds, ensureUserTeamAccess, validateProviderOrder, validateModelOrder, replaceLibraryOrder, validateLibraryProviderAccess, validateLibraryModelAccess } = require('./shared');

router.put('/model-library/order', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { scope, teamId, providerId, orderedIds } = req.body || {};

  if (!['team', 'provider', 'model'].includes(scope)) {
    return res.status(400).json({ error: '无效的排序范围' });
  }
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    return res.status(400).json({ error: '请提供 orderedIds 数组' });
  }
  if (hasDuplicateIds(orderedIds)) {
    return res.status(400).json({ error: 'orderedIds 不能包含重复项' });
  }

  try {
    let normalizedIds = orderedIds;
    let allowed = false;

    if (scope === 'team') {
      normalizedIds = orderedIds.map(id => parseInt(id, 10)).filter(id => Number.isInteger(id));
      if (normalizedIds.length !== orderedIds.length) {
        return res.status(400).json({ error: 'Team ID 无效' });
      }
      const access = await pool.query(
        'SELECT team_id FROM user_teams WHERE user_id = $1 AND team_id = ANY($2::INT[])',
        [userId, normalizedIds]
      );
      allowed = access.rows.length === normalizedIds.length;
    } else if (scope === 'provider') {
      if (!teamId) return res.status(400).json({ error: '请提供 teamId' });
      normalizedIds = orderedIds.map(id => String(id));
      allowed = await validateProviderOrder(userId, teamId, normalizedIds);
    } else if (scope === 'model') {
      if (!teamId || !providerId) return res.status(400).json({ error: '请提供 teamId 和 providerId' });
      normalizedIds = orderedIds.map(id => String(id));
      allowed = await validateModelOrder(userId, teamId, providerId, normalizedIds);
    }

    if (!allowed) {
      return res.status(403).json({ error: '无权调整该排序或包含无效项目' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await replaceLibraryOrder(client, userId, scope, {
        teamId,
        providerId,
        orderedIds: normalizedIds
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    res.json({ success: true });
  } catch (error) {
    Logger.error('[保存模型库排序] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/model-library/order/by-test', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const sort = String((req.body && req.body.sort) || 'test_latency_asc');
  const allowedSorts = new Set(['test_latency_asc', 'test_latency_desc', 'test_tps_desc']);
  if (!allowedSorts.has(sort)) {
    return res.status(400).json({ error: '无效的测试排序方式' });
  }

  const modelOrderByMap = {
    test_latency_asc: `CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC,
                       CASE WHEN mtr.ok IS TRUE THEN mtr.latency_ms ELSE NULL END ASC NULLS LAST,
                       m.name ASC`,
    test_latency_desc: `CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC,
                        CASE WHEN mtr.ok IS TRUE THEN mtr.latency_ms ELSE NULL END DESC NULLS LAST,
                        m.name ASC`,
    test_tps_desc: `CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC,
                    CASE WHEN mtr.ok IS TRUE THEN mtr.tokens_per_second ELSE NULL END DESC NULLS LAST,
                    m.name ASC`
  };
  const modelOrderBy = modelOrderByMap[sort];

  try {
    const teamsResult = await pool.query(
      'SELECT team_id FROM user_teams WHERE user_id = $1',
      [userId]
    );
    const teamIds = teamsResult.rows.map(r => r.team_id);
    if (teamIds.length === 0) {
      return res.json({ success: true, teams: 0, providers: 0, models: 0 });
    }

    const client = await pool.connect();
    let providerCount = 0;
    let modelCount = 0;
    try {
      await client.query('BEGIN');

      for (const teamId of teamIds) {
        // 供应商：按测试聚合指标排序（有通过结果优先，未测/失败靠后）
        const providersResult = await client.query(`
          SELECT p.id AS provider_id,
                 p.name AS provider_name,
                 COUNT(mtr.model_id) FILTER (WHERE mtr.ok IS TRUE) AS success_count,
                 MIN(mtr.latency_ms) FILTER (WHERE mtr.ok IS TRUE AND mtr.latency_ms IS NOT NULL) AS best_latency_ms,
                 MAX(mtr.tokens_per_second) FILTER (WHERE mtr.ok IS TRUE AND mtr.tokens_per_second IS NOT NULL) AS best_tps
          FROM team_models tm
          JOIN models m ON tm.model_id = m.id
          JOIN providers p ON m.provider = p.id
          LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
          WHERE tm.team_id = $1 AND tm.enabled = TRUE AND m.enabled = TRUE
          GROUP BY p.id, p.name
        `, [teamId]);

        const providerRows = [...providersResult.rows].sort((a, b) => {
          const aOk = Number(a.success_count) > 0;
          const bOk = Number(b.success_count) > 0;
          if (aOk !== bOk) return aOk ? -1 : 1;
          if (!aOk && !bOk) {
            return String(a.provider_name || '').localeCompare(String(b.provider_name || ''));
          }
          if (sort === 'test_tps_desc') {
            const aTps = a.best_tps != null ? Number(a.best_tps) : -Infinity;
            const bTps = b.best_tps != null ? Number(b.best_tps) : -Infinity;
            if (aTps !== bTps) return bTps - aTps;
          } else {
            const aLat = a.best_latency_ms != null ? Number(a.best_latency_ms) : Infinity;
            const bLat = b.best_latency_ms != null ? Number(b.best_latency_ms) : Infinity;
            if (aLat !== bLat) {
              return sort === 'test_latency_desc' ? bLat - aLat : aLat - bLat;
            }
          }
          return String(a.provider_name || '').localeCompare(String(b.provider_name || ''));
        });

        const providerIds = providerRows.map(r => r.provider_id);
        if (providerIds.length > 0) {
          await replaceLibraryOrder(client, userId, 'provider', {
            teamId,
            orderedIds: providerIds
          });
          providerCount += providerIds.length;
        }

        for (const providerId of providerIds) {
          const modelsResult = await client.query(`
            SELECT m.id AS model_id
            FROM team_models tm
            JOIN models m ON tm.model_id = m.id
            LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
            WHERE tm.team_id = $1 AND m.provider = $2
              AND tm.enabled = TRUE AND m.enabled = TRUE
            ORDER BY ${modelOrderBy}
          `, [teamId, providerId]);

          const modelIds = modelsResult.rows.map(r => r.model_id);
          if (modelIds.length > 0) {
            await replaceLibraryOrder(client, userId, 'model', {
              teamId,
              providerId,
              orderedIds: modelIds
            });
            modelCount += modelIds.length;
          }
        }
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    res.json({
      success: true,
      sort,
      teams: teamIds.length,
      providers: providerCount,
      models: modelCount
    });
  } catch (error) {
    Logger.error('[按测试结果排序模型库] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.delete('/model-library/order', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { scope = 'all', teamId, providerId } = req.query || {};

  if (!['all', 'team', 'provider', 'model'].includes(scope)) {
    return res.status(400).json({ error: '无效的排序范围' });
  }

  try {
    if ((scope === 'provider' || scope === 'model') && !teamId) {
      return res.status(400).json({ error: '请提供 teamId' });
    }
    if (scope === 'model' && !providerId) {
      return res.status(400).json({ error: '请提供 providerId' });
    }
    if ((scope === 'provider' || scope === 'model') && !await ensureUserTeamAccess(userId, teamId)) {
      return res.status(403).json({ error: '无权访问该 Team' });
    }

    if (scope === 'all') {
      await pool.query('DELETE FROM user_model_library_team_orders WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM user_model_library_provider_orders WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM user_model_library_model_orders WHERE user_id = $1', [userId]);
    } else if (scope === 'team') {
      await pool.query('DELETE FROM user_model_library_team_orders WHERE user_id = $1', [userId]);
    } else if (scope === 'provider') {
      await pool.query('DELETE FROM user_model_library_provider_orders WHERE user_id = $1 AND team_id = $2', [userId, teamId]);
    } else if (scope === 'model') {
      await pool.query(
        'DELETE FROM user_model_library_model_orders WHERE user_id = $1 AND team_id = $2 AND provider_id = $3',
        [userId, teamId, providerId]
      );
    }

    res.json({ success: true });
  } catch (error) {
    Logger.error('[重置模型库排序] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
