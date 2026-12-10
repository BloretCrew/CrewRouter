'use strict';

// OAuth 自助注册连接器。
//
// Blora Agent 通过一次设备授权获得 connector:manage 后，在这里换取 crc_ 令牌，
// 直接让本机接入 CrewRouter，不再需要复制配对码。仅接受 OAuth 应用身份，
// 且必须同时具备 connector:manage scope；令牌原文只在 enroll 响应中出现一次。
//
// 路由挂载在 /api/user 下，因此实际路径是 /api/user/connectors/*。

const express = require('express');
const { pool } = require('../../models/database');
const Logger = require('../../logger');
const config = require('../../config-loader');
const { hub } = require('../../utils/agent-connector-hub');
const { logAction, ACTIONS } = require('../../utils/audit-log');
const { isSafeId } = require('../../utils/agent-connector-protocol');
const {
  consumeRateLimit,
  connectorId,
  connectorToken,
  tokenPrefix,
  sha256,
  normalizeConnectorName,
} = require('../../utils/agent-connector-security');
const { websocketUrl } = require('../../utils/agent-connector-url');
const { revokeConnectors, disconnectConnectors } = require('../../utils/agent-connector-authorization');

const router = express.Router();
const ENROLL_LIMIT = 10;
const ENROLL_WINDOW_MS = 60 * 60_000;

function fail(res, status, code, message) {
  return res.status(status).json({ error: message, code });
}

function userIdOf(req) {
  return Number(req.authUser?.id || 0);
}

function enrollmentEnabled() {
  return !(config.oauth && config.oauth.bloraConnectorEnrollment === false);
}

// 关闭开关时整组端点表现为不存在，与回滚方案一致。
function requireConnectorActor(req, res, next) {
  if (!enrollmentEnabled()) return fail(res, 404, 'not_found', '连接器自助注册未启用');
  if (req.authActor?.type !== 'oauth_app') {
    return fail(res, 403, 'oauth_required', '该接口仅接受 OAuth 应用授权');
  }
  const scopes = Array.isArray(req.authActor.scopes) ? req.authActor.scopes : [];
  if (!scopes.includes('connector:manage')) {
    return fail(res, 403, 'insufficient_scope', 'OAuth 授权缺少 connector:manage');
  }
  next();
}

router.post('/connectors/enroll', requireConnectorActor, async (req, res) => {
  const userId = userIdOf(req);
  const limitResult = consumeRateLimit(`oauth-connector-enroll:${userId}`, ENROLL_LIMIT, ENROLL_WINDOW_MS);
  if (!limitResult.allowed) {
    res.setHeader('Retry-After', Math.ceil(limitResult.retryAfterMs / 1000));
    return fail(res, 429, 'rate_limited', '连接器注册过于频繁，请稍后再试');
  }
  const name = normalizeConnectorName(req.body?.name);
  if (!name) return fail(res, 400, 'invalid_name', '请输入连接器设备名称');
  const platform = String(req.body?.platform || '').slice(0, 40);
  const version = String(req.body?.version || '').slice(0, 40);
  const previous = typeof req.body?.previousConnectorId === 'string' && isSafeId(req.body.previousConnectorId)
    ? req.body.previousConnectorId
    : null;
  let wsUrl;
  try {
    wsUrl = websocketUrl(req);
  } catch (error) {
    return fail(res, error.status || 500, 'invalid_origin', error.message || '无法确定连接器地址');
  }

  const id = connectorId();
  const token = connectorToken();
  const client = await pool.connect();
  let replaced = null;
  try {
    await client.query('BEGIN');
    if (previous) {
      // 同机重新登录时优先复用并轮换旧连接器，避免控制台出现重复设备。
      replaced = (await revokeConnectors(client, { ids: [previous], userId }))[0] || null;
    }
    await client.query(
      `INSERT INTO agent_connectors (id, user_id, name, token_hash, token_prefix, status, authorization_id, client_id, source)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, 'oauth')`,
      [id, userId, name, sha256(token), tokenPrefix(token),
        req.authActor.authorizationId ?? null, req.authActor.clientId || null]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error(`[连接器] OAuth 自助注册失败: ${error.message}`);
    return fail(res, 500, 'enroll_failed', '连接器注册失败');
  } finally {
    client.release();
  }
  if (replaced) await disconnectConnectors([replaced], 'connector replaced');
  await logAction({
    userId,
    username: req.authUser?.username || '',
    isAdmin: req.authUser?.isAdmin === true,
    action: ACTIONS.CONNECTOR_PAIR,
    resourceType: 'agent_connector',
    resourceId: id,
    description: `Blora Agent 通过 OAuth 注册连接器 ${name}`,
    details: {
      connectorId: id,
      authorizationId: req.authActor.authorizationId ?? null,
      clientId: req.authActor.clientId || null,
      replacedConnectorId: replaced,
      tokenPrefix: tokenPrefix(token),
      platform,
      version,
    },
    ip: req.ip,
    userAgent: req.get('user-agent'),
  }).catch((error) => Logger.warn(`[连接器] 注册审计写入失败: ${error.message}`));
  return res.status(201).json({ connectorId: id, token, wsUrl, replacedConnectorId: replaced });
});

router.get('/connectors', requireConnectorActor, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, status, token_prefix, source, last_seen_at, created_at
         FROM agent_connectors WHERE user_id = $1 ORDER BY created_at DESC`,
      [userIdOf(req)]
    );
    return res.json(result.rows.map(row => ({
      id: row.id,
      name: row.name,
      status: row.status,
      source: row.source || 'pairing',
      online: row.status === 'active' && hub.isOnline(row.id),
      tokenPrefix: row.token_prefix,
      lastSeenAt: row.last_seen_at,
      createdAt: row.created_at,
    })));
  } catch (error) {
    Logger.error(`[连接器] OAuth 连接器列表失败: ${error.message}`);
    return fail(res, 503, 'temporarily_unavailable', '连接器暂不可用');
  }
});

router.delete('/connectors/:id', requireConnectorActor, async (req, res) => {
  const userId = userIdOf(req);
  const id = String(req.params.id || '');
  if (!isSafeId(id)) return fail(res, 404, 'connector_not_found', '连接器不存在');
  const client = await pool.connect();
  let revoked = null;
  try {
    await client.query('BEGIN');
    revoked = (await revokeConnectors(client, { ids: [id], userId }))[0] || null;
    if (!revoked) {
      const existing = await client.query(
        'SELECT status FROM agent_connectors WHERE id = $1 AND user_id = $2',
        [id, userId]
      );
      await client.query('ROLLBACK');
      if (!existing.rows[0]) return fail(res, 404, 'connector_not_found', '连接器不存在');
      return res.json({ revoked: true });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error(`[连接器] OAuth 连接器撤销失败: ${error.message}`);
    return fail(res, 503, 'temporarily_unavailable', '连接器暂不可用');
  } finally {
    client.release();
  }
  await disconnectConnectors([revoked], 'connector revoked');
  return res.json({ revoked: true });
});

module.exports = router;