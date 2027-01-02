'use strict';

// OAuth 应用模型绑定管理：挂载在 /api/user/oauth-app-models。
// - 浏览器会话（控制台）可管理任意 client_id / authorization_id 的绑定
// - OAuth 应用令牌在具备 keys:manage scope 时可读取/修改自身 client_id 的绑定（keys:manage 映射在 oauth-scopes.js）

const express = require('express');
const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { requireAuth } = require('../../middleware/auth');
const {
  MAX_MODEL_QUEUE_SIZE,
  normalizeModelIds,
  normalizeHarnessModels,
  listSettings,
  getClientSetting,
  resolveEffectiveSetting,
  upsertSetting,
  assertModelsAllowed,
} = require('../../utils/oauth-app-models');
const oauthClients = require('../../utils/oauth-clients');
const config = require('../../config-loader');

const router = express.Router();

function actorUserId(req) {
  return Number(req.authUser?.id || 0);
}

async function clientExists(clientId) {
  return Boolean(await oauthClients.resolveClient(pool, config, clientId));
}

function targetForRequest(req) {
  if (req.authActor?.type === 'oauth_app') {
    return { clientId: String(req.authActor.clientId || ''), authorizationId: null, oauthSelf: true };
  }
  const clientId = String(req.query?.client_id || req.body?.client_id || '').trim();
  const rawAuthId = req.query?.authorization_id ?? req.body?.authorization_id ?? null;
  const authorizationId = rawAuthId != null && String(rawAuthId).trim() !== '' ? String(rawAuthId).trim() : null;
  if (!clientId) return { error: '缺少 client_id' };
  return { clientId, authorizationId, oauthSelf: false };
}

router.get('/oauth-app-models', requireAuth, async (req, res) => {
  try {
    const userId = actorUserId(req);
    if (!userId) return res.status(401).json({ error: '请先登录' });
    if (req.authActor?.type === 'oauth_app') {
      const clientId = String(req.authActor.clientId || '');
      const effective = await resolveEffectiveSetting(pool, userId, clientId, req.authActor.authorizationId);
      const setting = await getClientSetting(pool, userId, clientId);
      return res.json({
        client_id: clientId,
        scope_type: 'client',
        model_ids: setting?.model_ids || [],
        harness_models: setting?.harness_models || {},
        effective_model_ids: effective?.model_ids || [],
        max_queue_size: MAX_MODEL_QUEUE_SIZE,
      });
    }
    const list = await listSettings(pool, userId);
    return res.json({ settings: list, max_queue_size: MAX_MODEL_QUEUE_SIZE });
  } catch (error) {
    Logger.error('[OAuth应用模型] 查询失败:', error.message);
    return res.status(500).json({ error: '读取应用模型绑定失败' });
  }
});

router.put('/oauth-app-models', requireAuth, async (req, res) => {
  try {
    const userId = actorUserId(req);
    if (!userId) return res.status(401).json({ error: '请先登录' });
    const target = targetForRequest(req);
    if (target.error) return res.status(400).json({ error: target.error });
    if (!(await clientExists(target.clientId))) {
      return res.status(404).json({ error: `OAuth 客户端不存在：${target.clientId}` });
    }
    if (target.authorizationId != null) {
      const own = await pool.query(
        'SELECT id FROM oauth_authorizations WHERE id = $1 AND user_id = $2 AND client_id = $3',
        [target.authorizationId, userId, target.clientId]
      );
      if (!own.rows[0]) return res.status(404).json({ error: '授权不存在或不属于当前账户' });
    }

    const existing = target.oauthSelf || target.authorizationId == null
      ? await getClientSetting(pool, userId, target.clientId)
      : await resolveEffectiveSetting(pool, userId, target.clientId, target.authorizationId);
    let modelIds = normalizeModelIds(req.body?.model_ids ?? req.body?.modelIds);
    if (modelIds && modelIds.error) return res.status(400).json({ error: modelIds.error });
    const rawHarness = req.body?.harness_models ?? req.body?.harnessModels;
    const harnessModels = normalizeHarnessModels(rawHarness);
    if (harnessModels.error) return res.status(400).json({ error: harnessModels.error });
    modelIds = modelIds || (Array.isArray(existing?.model_ids) ? existing.model_ids : []);
    const nextHarness = rawHarness == null ? (existing?.harness_models || {}) : harnessModels;

    const invalid = await assertModelsAllowed(pool, userId, [...modelIds, ...Object.values(nextHarness)]);
    if (invalid) return res.status(400).json({ error: invalid });

    const saved = await upsertSetting(pool, {
      userId,
      clientId: target.clientId,
      authorizationId: target.oauthSelf ? null : target.authorizationId,
      modelIds,
      harnessModels: nextHarness,
    });
    return res.json({ ok: true, ...saved });
  } catch (error) {
    Logger.error('[OAuth应用模型] 保存失败:', error.message);
    return res.status(500).json({ error: '保存应用模型绑定失败' });
  }
});

module.exports = router;
