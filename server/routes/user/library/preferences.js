'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, hasDuplicateIds, ensureUserTeamAccess, validateProviderOrder, validateModelOrder, replaceLibraryOrder, validateLibraryProviderAccess, validateLibraryModelAccess } = require('./shared');

router.put('/model-library/hidden', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { scope, teamId, providerId, modelId, hidden } = req.body || {};

  if (!['provider', 'model'].includes(scope)) {
    return res.status(400).json({ error: '无效的隐藏范围，仅支持 provider / model' });
  }
  if (teamId == null || teamId === '' || !providerId) {
    return res.status(400).json({ error: '请提供 teamId 和 providerId' });
  }
  if (scope === 'model' && !modelId) {
    return res.status(400).json({ error: '请提供 modelId' });
  }
  if (typeof hidden !== 'boolean') {
    return res.status(400).json({ error: '请提供 hidden 布尔值' });
  }

  try {
    const teamIdNum = parseInt(teamId, 10);
    if (!Number.isInteger(teamIdNum)) {
      return res.status(400).json({ error: 'Team ID 无效' });
    }
    const providerIdStr = String(providerId);
    const modelIdStr = modelId != null ? String(modelId) : null;

    if (scope === 'provider') {
      const allowed = await validateLibraryProviderAccess(userId, teamIdNum, providerIdStr);
      if (!allowed) return res.status(403).json({ error: '无权操作该供应商' });

      if (hidden) {
        await pool.query(`
          INSERT INTO user_model_library_hidden_providers (user_id, team_id, provider_id, created_at)
          VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
          ON CONFLICT (user_id, team_id, provider_id) DO NOTHING
        `, [userId, teamIdNum, providerIdStr]);
      } else {
        await pool.query(
          'DELETE FROM user_model_library_hidden_providers WHERE user_id = $1 AND team_id = $2 AND provider_id = $3',
          [userId, teamIdNum, providerIdStr]
        );
      }
    } else {
      const allowed = await validateLibraryModelAccess(userId, teamIdNum, providerIdStr, modelIdStr);
      if (!allowed) return res.status(403).json({ error: '无权操作该模型' });

      if (hidden) {
        await pool.query(`
          INSERT INTO user_model_library_hidden_models (user_id, team_id, provider_id, model_id, created_at)
          VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
          ON CONFLICT (user_id, team_id, provider_id, model_id) DO NOTHING
        `, [userId, teamIdNum, providerIdStr, modelIdStr]);
      } else {
        await pool.query(
          'DELETE FROM user_model_library_hidden_models WHERE user_id = $1 AND team_id = $2 AND provider_id = $3 AND model_id = $4',
          [userId, teamIdNum, providerIdStr, modelIdStr]
        );
      }
    }

    res.json({ success: true, scope, teamId: teamIdNum, providerId: providerIdStr, modelId: modelIdStr, hidden });
  } catch (error) {
    Logger.error('[设置模型库隐藏] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.delete('/model-library/hidden', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { scope = 'all', teamId, providerId } = req.query || {};

  if (!['all', 'provider', 'model'].includes(scope)) {
    return res.status(400).json({ error: '无效的范围' });
  }

  try {
    if (scope === 'all') {
      await pool.query('DELETE FROM user_model_library_hidden_providers WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM user_model_library_hidden_models WHERE user_id = $1', [userId]);
    } else if (scope === 'provider') {
      if (teamId) {
        await pool.query(
          'DELETE FROM user_model_library_hidden_providers WHERE user_id = $1 AND team_id = $2',
          [userId, parseInt(teamId, 10)]
        );
      } else {
        await pool.query('DELETE FROM user_model_library_hidden_providers WHERE user_id = $1', [userId]);
      }
    } else if (scope === 'model') {
      if (teamId && providerId) {
        await pool.query(
          'DELETE FROM user_model_library_hidden_models WHERE user_id = $1 AND team_id = $2 AND provider_id = $3',
          [userId, parseInt(teamId, 10), String(providerId)]
        );
      } else if (teamId) {
        await pool.query(
          'DELETE FROM user_model_library_hidden_models WHERE user_id = $1 AND team_id = $2',
          [userId, parseInt(teamId, 10)]
        );
      } else {
        await pool.query('DELETE FROM user_model_library_hidden_models WHERE user_id = $1', [userId]);
      }
    }

    res.json({ success: true });
  } catch (error) {
    Logger.error('[清除模型库隐藏] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/model-library/star', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { teamId, providerId, modelId, starred } = req.body || {};

  if (teamId == null || teamId === '' || !providerId || !modelId) {
    return res.status(400).json({ error: '请提供 teamId、providerId 和 modelId' });
  }
  if (typeof starred !== 'boolean') {
    return res.status(400).json({ error: '请提供 starred 布尔值' });
  }

  try {
    const teamIdNum = parseInt(teamId, 10);
    if (!Number.isInteger(teamIdNum)) {
      return res.status(400).json({ error: 'Team ID 无效' });
    }
    const providerIdStr = String(providerId);
    const modelIdStr = String(modelId);

    const allowed = await validateLibraryModelAccess(userId, teamIdNum, providerIdStr, modelIdStr);
    if (!allowed) return res.status(403).json({ error: '无权操作该模型' });

    if (starred) {
      await pool.query(`
        INSERT INTO user_model_library_starred_models (user_id, team_id, provider_id, model_id, created_at)
        VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
        ON CONFLICT (user_id, team_id, provider_id, model_id) DO NOTHING
      `, [userId, teamIdNum, providerIdStr, modelIdStr]);
    } else {
      await pool.query(
        'DELETE FROM user_model_library_starred_models WHERE user_id = $1 AND team_id = $2 AND provider_id = $3 AND model_id = $4',
        [userId, teamIdNum, providerIdStr, modelIdStr]
      );
    }

    res.json({ success: true, teamId: teamIdNum, providerId: providerIdStr, modelId: modelIdStr, starred });
  } catch (error) {
    Logger.error('[设置模型库星标] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
