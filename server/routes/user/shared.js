'use strict';

// 用户端 跨域公用辅助函数与常量：只依赖工具模块，不接触 router。

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { invalidateApiKeyCacheByKeyId, invalidateUserApiKeyCache } = require('../api');
const {
  DEFAULT_TEMPLATE,
  SIGNATURE_VARIABLES,
  normalizeSignatureTemplate,
  resolveSignatureConfig,
  validateSignatureEnabled,
  validateSignatureTemplate,
  validateSignatureTriState,
} = require('../../utils/api-signature');

// Co-Key 权限：api_keys.user_id 始终是发起者和计费归属；成员仅共享管理权限。
async function getApiKeyAccess(db, apiKeyId, userId) {
  const result = await db.query(
    `SELECT ak.id, ak.user_id AS owner_user_id,
            (ak.user_id = $2) AS is_owner,
            (ak.user_id = $2 OR EXISTS (
              SELECT 1 FROM api_key_members akmem
              WHERE akmem.api_key_id = ak.id AND akmem.user_id = $2
            )) AS can_manage
     FROM api_keys ak
     WHERE ak.id = $1`,
    [apiKeyId, userId]
  );
  const access = result.rows[0];
  return access?.can_manage ? access : null;
}

async function getOwnedApiKey(db, apiKeyId, userId) {
  const access = await getApiKeyAccess(db, apiKeyId, userId);
  return access?.is_owner ? access : null;
}

// 所有既有密钥写操作共用父行锁；成员撤销和设置更新按同一顺序串行化。
// 回调只执行本地数据库操作，响应与缓存失效均延迟到提交成功后。
async function withApiKeyWrite(req, res, options, write) {
  const client = await pool.connect();
  let transactionOpen = false;
  let responseBody;
  let statusCode = 200;
  const invalidations = new Set();
  const lifecycleEvents = [];
  const reply = {
    status(code) { statusCode = code; return this; },
    json(body) { responseBody = body; return this; },
  };
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    await client.query('SELECT id FROM api_keys WHERE id = $1 FOR UPDATE', [req.params.id]);
    const access = await getApiKeyAccess(client, req.params.id, req.authUser.id);
    if (options.ownerOnly && !access?.is_owner) {
      reply.status(options.deniedStatus || 403).json({ error: options.deniedMessage || '仅发起者可管理成员' });
    } else if (!access) {
      reply.status(404).json({ error: '密钥不存在' });
    } else if (options.memberOnly && access.is_owner) {
      reply.status(403).json({ error: '发起者不能退出自己的密钥，请使用成员管理或删除密钥' });
    } else {
      await write(client, reply, (id, event) => {
        invalidations.add(Number(id));
        if (event && event.action) {
          lifecycleEvents.push({ action: String(event.action), payload: { ...event.payload, keyId: Number(id) } });
        }
      }, access);
    }
    await client.query(statusCode < 400 ? 'COMMIT' : 'ROLLBACK');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    throw error;
  } finally {
    client.release();
  }
  if (statusCode < 400) {
    for (const id of invalidations) {
      try { await invalidateApiKeyCacheByKeyId(id); }
      catch (error) { Logger.warn('[API Key 缓存失效] 写入已提交:', error.message); }
    }
    if (lifecycleEvents.length) {
      const { emitKeyLifecycle } = require('../../utils/plugin-key-events');
      for (const event of lifecycleEvents) {
        await emitKeyLifecycle(event.action, {
          ...event.payload,
          userId: req.authUser?.id ?? null,
          username: req.authUser?.username || null,
        });
      }
    }
  }
  return res.status(statusCode).json(responseBody);
}

// 签名 PUT 是完整替换：enabled/template 均必填；旧字段名兼容一个版本。
// /settings 仍为部分更新，但使用同一校验和保存路径，避免邮箱/头像部分提交。
function validateSignatureSettings(body, { key = false, partial = false } = {}) {
  const result = {};
  for (const field of ['enabled', 'template']) {
    const names = [field, `signature_${field}`, `${key ? 'key' : 'api'}_signature_${field}`];
    const present = names.filter(name => Object.prototype.hasOwnProperty.call(body || {}, name));
    if (!present.length) {
      if (partial) continue;
      const error = new Error(`完整 PUT 必须提供 ${field}（清空模板请显式传 null 或空字符串）`);
      error.status = 400;
      error.code = 'missing_signature_field';
      throw error;
    }
    const validate = field === 'template' ? validateSignatureTemplate
      : key ? validateSignatureTriState : validateSignatureEnabled;
    const values = present.map(name => {
      if (body[name] === undefined) {
        const error = new Error(`签名字段 ${name} 不能为 undefined`);
        error.status = 400;
        error.code = 'invalid_signature_field';
        throw error;
      }
      return validate(body[name]);
    });
    if (values.some(value => value !== values[0])) {
      const error = new Error(`签名字段 ${field} 的新旧值冲突`);
      error.status = 400;
      error.code = 'conflicting_signature_fields';
      throw error;
    }
    result[field] = values[0];
  }
  return result;
}

// 辅助：获取用户的个人 Team
async function getUserPersonalTeam(userId) {
  const result = await pool.query(
    `SELECT t.id FROM teams t
     JOIN user_teams ut ON t.id = ut.team_id
     WHERE ut.user_id = $1 AND t.is_personal = TRUE
     LIMIT 1`,
    [userId]
  );
  return result.rows[0] || null;
}

// 辅助：检查用户是否拥有某个模型（created_by 匹配且在个人 Team 中）
async function checkModelOwnership(userId, modelId, personalProviderManager = false) {
  const modelResult = await pool.query(
    'SELECT id, created_by, automatic_billing_rates_enabled FROM models WHERE id = $1',
    [modelId]
  );
  if (modelResult.rows.length === 0) return { error: '模型不存在', status: 404 };
  const model = modelResult.rows[0];
  if (personalProviderManager) return { model };
  if (model.created_by !== userId) return { error: '您无权管理此模型', status: 403 };

  const personalTeam = await getUserPersonalTeam(userId);
  if (!personalTeam) return { error: '未找到个人 Team', status: 404 };

  const tmResult = await pool.query(
    'SELECT id FROM team_models WHERE team_id = $1 AND model_id = $2',
    [personalTeam.id, modelId]
  );
  if (tmResult.rows.length === 0) return { error: '此模型不在您的个人 Team 中', status: 403 };

  return { model, personalTeam };
}

module.exports = {
  checkModelOwnership,
  getApiKeyAccess,
  getOwnedApiKey,
  getUserPersonalTeam,
  validateSignatureSettings,
  withApiKeyWrite,
};
