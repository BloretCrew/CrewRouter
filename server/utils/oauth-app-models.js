'use strict';

// OAuth 应用级模型绑定：按 (user_id, client_id) 或具体授权 (authorization_id) 保存有序模型队列
// 与 Harness 专属模型绑定，使 OAuth 登录无需再挑选一把 API Key。

const { pool } = require('../models/database');
const { HARNESS_SOURCES } = require('./request-source');
const { virtualModelIdFromRef, findVirtualModel, virtualModelRef } = require('./virtual-models');

const MAX_MODEL_QUEUE_SIZE = 10;
let schemaPromise = null;

async function ensureSchema(db = pool) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS oauth_app_model_settings (
          scope_type TEXT NOT NULL CHECK (scope_type IN ('client', 'authorization')),
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          client_id TEXT NOT NULL,
          authorization_id BIGINT,
          model_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
          harness_models JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          CHECK ((scope_type = 'client' AND authorization_id IS NULL)
              OR (scope_type = 'authorization' AND authorization_id IS NOT NULL))
        )
      `);
      await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_oams_client
        ON oauth_app_model_settings(user_id, client_id) WHERE scope_type = 'client'`);
      await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_oams_authorization
        ON oauth_app_model_settings(authorization_id) WHERE scope_type = 'authorization'`);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_oams_user
        ON oauth_app_model_settings(user_id, client_id)`);
    })().catch(error => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

function normalizeModelIds(raw, { max = MAX_MODEL_QUEUE_SIZE } = {}) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return { error: '模型队列必须是数组' };
  const seen = new Set();
  const ids = [];
  for (const item of raw) {
    const id = String(item ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length > max) return { error: `模型队列最多 ${max} 个` };
  }
  return ids;
}

function normalizeHarnessModels(raw) {
  if (raw == null) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Harness 模型绑定必须是对象' };
  const out = {};
  for (const [harness, value] of Object.entries(raw)) {
    const key = String(harness || '').trim().toLowerCase();
    if (!HARNESS_SOURCES.includes(key)) return { error: `无效的 Harness：${key}` };
    const modelId = String(value ?? '').trim();
    if (modelId) out[key] = modelId;
  }
  return out;
}

function rowToSetting(row) {
  if (!row) return null;
  return {
    scope_type: row.scope_type,
    client_id: row.client_id,
    authorization_id: row.authorization_id == null ? null : String(row.authorization_id),
    model_ids: Array.isArray(row.model_ids) ? row.model_ids : [],
    harness_models: row.harness_models && typeof row.harness_models === 'object' ? row.harness_models : {},
    updated_at: row.updated_at || null,
  };
}

async function getClientSetting(db, userId, clientId) {
  await ensureSchema(db);
  const result = await db.query(
    `SELECT * FROM oauth_app_model_settings
      WHERE user_id = $1 AND client_id = $2 AND scope_type = 'client' LIMIT 1`,
    [userId, String(clientId || '')]
  );
  return rowToSetting(result.rows[0]);
}

async function listSettings(db, userId) {
  await ensureSchema(db);
  const result = await db.query(
    `SELECT * FROM oauth_app_model_settings
      WHERE user_id = $1 AND scope_type = 'client' ORDER BY updated_at DESC, client_id ASC`,
    [userId]
  );
  return result.rows.map(rowToSetting);
}

async function resolveEffectiveSetting(db, userId, clientId, authorizationId = null) {
  await ensureSchema(db);
  let authorizationSetting = null;
  if (authorizationId != null && authorizationId !== '') {
    const own = await db.query(
      'SELECT id FROM oauth_authorizations WHERE id = $1 AND user_id = $2 AND client_id = $3',
      [authorizationId, userId, String(clientId || '')]
    );
    if (own.rows[0]) {
      const result = await db.query(
        `SELECT * FROM oauth_app_model_settings
          WHERE authorization_id = $1 AND scope_type = 'authorization' LIMIT 1`,
        [authorizationId]
      );
      authorizationSetting = rowToSetting(result.rows[0]);
    }
  }
  const clientSetting = await getClientSetting(db, userId, clientId);
  if (authorizationSetting && (authorizationSetting.model_ids.length || Object.keys(authorizationSetting.harness_models).length)) {
    return authorizationSetting;
  }
  return clientSetting;
}

async function upsertSetting(db, { userId, clientId, authorizationId = null, modelIds = [], harnessModels = {} }) {
  await ensureSchema(db);
  const result = authorizationId == null
    ? await db.query(
      `INSERT INTO oauth_app_model_settings
         (scope_type, user_id, client_id, authorization_id, model_ids, harness_models, updated_at)
       VALUES ('client', $1, $2, NULL, $3::jsonb, $4::jsonb, now())
       ON CONFLICT (user_id, client_id) WHERE scope_type = 'client'
       DO UPDATE SET model_ids = EXCLUDED.model_ids,
                     harness_models = EXCLUDED.harness_models,
                     updated_at = now()
       RETURNING *`,
      [userId, String(clientId), JSON.stringify(modelIds), JSON.stringify(harnessModels)]
    )
    : await db.query(
      `INSERT INTO oauth_app_model_settings
         (scope_type, user_id, client_id, authorization_id, model_ids, harness_models, updated_at)
       VALUES ('authorization', $1, $2, $3, $4::jsonb, $5::jsonb, now())
       ON CONFLICT (authorization_id) WHERE scope_type = 'authorization'
       DO UPDATE SET model_ids = EXCLUDED.model_ids,
                     harness_models = EXCLUDED.harness_models,
                     updated_at = now()
       RETURNING *`,
      [userId, String(clientId), authorizationId, JSON.stringify(modelIds), JSON.stringify(harnessModels)]
    );
  return rowToSetting(result.rows[0]);
}

async function assertModelsAllowed(db, userId, modelIds) {
  const ids = [...new Set((modelIds || []).map(id => String(id || '').trim()).filter(Boolean))];
  if (!ids.length) return null;
  const ordinary = ids.filter(id => !virtualModelIdFromRef(id));
  if (ordinary.length) {
    const allowed = await require('./resolved-model-access').getAuthorizedModelInputs(db, userId, ordinary, { allowUpstream: false });
    const denied = ordinary.filter(id => !allowed.has(id));
    if (denied.length) return `模型不存在或当前账户无权使用：${denied.join(', ')}`;
  }
  for (const ref of ids.filter(id => virtualModelIdFromRef(id))) {
    const found = await findVirtualModel(db, userId, ref);
    if (!found || !found.model.enabled) return `虚拟模型不可用：${ref}`;
  }
  return null;
}

module.exports = {
  MAX_MODEL_QUEUE_SIZE,
  ensureSchema,
  normalizeModelIds,
  normalizeHarnessModels,
  getClientSetting,
  listSettings,
  resolveEffectiveSetting,
  upsertSetting,
  assertModelsAllowed,
};
