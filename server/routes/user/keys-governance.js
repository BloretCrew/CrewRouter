'use strict';

// 用户端：API Key 的 per-key 预算、并发与会话治理配置。

const express = require('express');
const router = express.Router();
const { pool } = require('../../models/database');
const { requireAuth } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, auditMiddleware } = require('../../utils/audit-log');
const { getApiKeyAccess } = require('./shared');
const governance = require('../../utils/api-key-governance');

async function ensureKeyAccess(req, res) {
  const access = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
  if (!access) {
    res.status(404).json({ error: '密钥不存在' });
    return null;
  }
  return access;
}

router.get('/api-keys/:id/governance', requireAuth, async (req, res) => {
  try {
    if (!await ensureKeyAccess(req, res)) return;
    const key = await pool.query(
      `SELECT id, max_concurrency, no_queue, max_sessions, session_idle_ttl_seconds FROM api_keys WHERE id = $1`,
      [req.params.id]
    );
    if (!key.rows.length) return res.status(404).json({ error: '密钥不存在' });
    const row = key.rows[0];
    const limits = await governance.listKeyLimits(Number(req.params.id));
    res.json({
      apiKeyId: Number(req.params.id),
      maxConcurrency: row.max_concurrency,
      noQueue: row.no_queue === true,
      maxSessions: row.max_sessions,
      sessionIdleTtlSeconds: row.session_idle_ttl_seconds || governance.DEFAULT_SESSION_TTL,
      limits,
    });
  } catch (error) {
    Logger.error('[获取 Key 治理配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/api-keys/:id/governance', requireAuth, auditMiddleware(ACTIONS.API_KEY_UPDATE, {
  resourceType: 'api_key',
  resourceIdFrom: req => req.params.id,
  descriptionFrom: () => '更新 API Key 限额与并发治理',
  detailsFrom: req => ({
    max_concurrency: req.body?.maxConcurrency,
    no_queue: req.body?.noQueue,
    max_sessions: req.body?.maxSessions,
    limit_count: Array.isArray(req.body?.limits) ? req.body.limits.length : undefined,
  }),
}), async (req, res) => {
  try {
    if (!await ensureKeyAccess(req, res)) return;
    const body = req.body || {};
    const normalizeInt = (value, name, min, max) => {
      if (value === undefined || value === null || value === '') return null;
      const n = Number(value);
      if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} 必须是 ${min} 到 ${max} 的整数`);
      return n;
    };
    let maxConcurrency;
    let maxSessions;
    let ttl;
    try {
      maxConcurrency = normalizeInt(body.maxConcurrency, 'maxConcurrency', 0, 100000);
      maxSessions = normalizeInt(body.maxSessions, 'maxSessions', 0, 100000);
      ttl = normalizeInt(body.sessionIdleTtlSeconds, 'sessionIdleTtlSeconds', 30, 86400);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    let parsedLimits = null;
    if (body.limits !== undefined) {
      const parsed = governance.normalizeLimitsInput(body.limits);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      parsedLimits = parsed.limits;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE api_keys SET max_concurrency = $1, no_queue = $2, max_sessions = $3, session_idle_ttl_seconds = $4 WHERE id = $5`,
        [maxConcurrency == null || maxConcurrency === 0 ? null : maxConcurrency, body.noQueue === true,
          maxSessions == null || maxSessions === 0 ? null : maxSessions, ttl || governance.DEFAULT_SESSION_TTL, req.params.id]
      );
      if (parsedLimits !== null) {
        await client.query('DELETE FROM api_key_limits WHERE api_key_id = $1', [req.params.id]);
        for (const limit of parsedLimits) {
          await client.query(
            `INSERT INTO api_key_limits(api_key_id, metric, "window", limit_value, model_ids, timezone, enabled)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
            [req.params.id, limit.metric, limit.window, limit.limitValue, JSON.stringify(limit.modelIds), limit.timezone, limit.enabled]
          );
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
    const limits = await governance.listKeyLimits(Number(req.params.id));
    res.json({ success: true, apiKeyId: Number(req.params.id), maxConcurrency, noQueue: body.noQueue === true, maxSessions, sessionIdleTtlSeconds: ttl || governance.DEFAULT_SESSION_TTL, limits });
  } catch (error) {
    Logger.error('[更新 Key 治理配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/api-keys/:id/governance/usage', requireAuth, async (req, res) => {
  try {
    if (!await ensureKeyAccess(req, res)) return;
    const limits = await governance.listKeyLimits(Number(req.params.id));
    res.json({ apiKeyId: Number(req.params.id), limits });
  } catch (error) {
    Logger.error('[获取 Key 限额用量] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
