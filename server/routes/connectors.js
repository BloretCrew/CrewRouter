'use strict';

const { Buffer } = require('buffer');
const { randomUUID } = require('crypto');
const express = require('express');
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { requireAuth } = require('../middleware/auth');
const { logAction, ACTIONS } = require('../utils/audit-log');
const { hub } = require('../utils/agent-connector-hub');
const { isSafeId } = require('../utils/agent-connector-protocol');
const {
  consumeRateLimit,
  verifyStepUp,
  pairingCode,
  connectorId,
  connectorToken,
  tokenPrefix,
  sha256,
  normalizeConnectorName,
} = require('../utils/agent-connector-security');

const router = express.Router();
const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const OFFLINE_APPROVAL_TIMEOUT_MS = 10_000;

function fail(res, status, code, message) {
  return res.status(status).json({ error: message, code });
}

function userIdOf(req) {
  return Number(req.authUser?.id || req.session?.user?.id || 0);
}

function originFor(req) {
  const configured = String(config.app?.publicOrigin || '').trim();
  if (configured) {
    const parsed = new URL(configured);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw Object.assign(new Error('publicOrigin 必须使用 http 或 https'), { status: 500 });
    return parsed.origin;
  }
  return `${req.protocol}://${req.get('host')}`.replace(/\/$/, '');
}

function websocketUrl(req) {
  const origin = originFor(req);
  let parsed;
  try { parsed = new URL(origin); } catch (_) {
    const error = new Error('无法确定连接器地址');
    error.status = 500;
    throw error;
  }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === '::1';
  if (parsed.protocol === 'http:' && !loopback) {
    throw Object.assign(new Error('非本机连接器地址必须使用 HTTPS'), { status: 500 });
  }
  const protocol = parsed.protocol === 'http:' ? 'ws:' : 'wss:';
  const host = parsed.hostname === 'localhost' ? `127.0.0.1${parsed.port ? `:${parsed.port}` : ''}` : parsed.host;
  return `${protocol}//${host}/api/connectors/ws`;
}

function rateLimit(req, res, scope, limit, windowMs) {
  const limitResult = consumeRateLimit(`${scope}:${userIdOf(req) || req.ip}`, limit, windowMs);
  if (limitResult.allowed) return true;
  res.setHeader('Retry-After', Math.ceil(limitResult.retryAfterMs / 1000));
  fail(res, 429, 'rate_limited', '请求过于频繁，请稍后再试');
  return false;
}

async function audit(req, action, resourceId, description, details, status = 200) {
  await logAction({
    userId: userIdOf(req) || null,
    username: req.authUser?.username || req.session?.user?.username || req.ip,
    isAdmin: !!(req.authUser?.isAdmin || req.session?.user?.isAdmin),
    action,
    resourceType: 'agent_connector',
    resourceId,
    description,
    details,
    ip: req.ip,
    userAgent: req.get('user-agent'),
    status,
  });
}

async function ownedConnector(userId, connectorId) {
  if (!isSafeId(connectorId)) return null;
  const result = await pool.query(
    `SELECT id, user_id, name, status, token_prefix, created_at, last_seen_at, revoked_at
     FROM agent_connectors WHERE id = $1 AND user_id = $2`,
    [connectorId, userId]
  );
  return result.rows[0] || null;
}

async function ownedThread(userId, threadId) {
  const numericId = Number(threadId);
  if (!Number.isSafeInteger(numericId) || numericId < 1) return null;
  const result = await pool.query(
    `SELECT id, user_id, connector_id, daemon_session_id, connector_sequence, title
     FROM agent_threads WHERE id = $1 AND user_id = $2`,
    [numericId, userId]
  );
  return result.rows[0] || null;
}

function mapLocalThread(row) {
  return {
    id: row.id,
    title: row.title,
    connectorId: row.connector_id,
    daemonSessionId: row.daemon_session_id,
    connectorSequence: row.connector_sequence,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function connectorErrorResponse(res, error) {
  const status = Number(error?.status) || 502;
  return fail(res, status, error?.code || 'connector_request_failed', status >= 500 ? '连接器请求失败' : String(error?.message || '请求失败').slice(0, 300));
}

async function denyPendingApprovals(connectorId, userId, timeoutMs) {
  if (!hub.isOnline(connectorId)) return;
  const result = await pool.query(
    `SELECT id, connector_id, daemon_session_id, user_id
     FROM agent_threads WHERE connector_id = $1 AND user_id = $2 AND daemon_session_id IS NOT NULL`,
    [connectorId, userId]
  );
  const sessions = result.rows.slice();
  const runIds = new Set();
  const runs = await pool.query(`SELECT DISTINCT run_id FROM agent_connector_runs
    WHERE connector_id = $1 AND user_id = $2 AND status IN ('running', 'interrupted') AND run_id IS NOT NULL`,
  [connectorId, userId]);
  for (const run of runs.rows) runIds.add(run.run_id);
  const results = await Promise.allSettled(sessions.map(async thread => {
    const pending = await hub.request(thread.connector_id, 'pending.list', {
      sessionId: thread.daemon_session_id,
      ...(runIds.size === 1 ? { runId: [...runIds][0] } : {}),
    }, { timeoutMs });
    const approvals = Array.isArray(pending?.approvals) ? pending.approvals : [];
    const approvalResults = [];
    for (const approval of approvals) {
      if (!isSafeId(approval?.approvalId) || !isSafeId(approval?.runId)) continue;
      approvalResults.push(hub.request(thread.connector_id, 'approval.resolve', {
        sessionId: thread.daemon_session_id,
        runId: approval.runId,
        approvalId: approval.approvalId,
        allow: false,
      }, { timeoutMs }).catch(() => null));
    }
    return Promise.all(approvalResults);
  }));
  return results;
}

router.post('/pair', async (req, res) => {
  // Pair exchanges are unauthenticated until the one-time code resolves. Apply
  // a coarse network limit before hashing so invalid guesses cannot consume CPU
  // or database work without bound. The per-code attempt ceiling remains the
  // authoritative five-attempt limit inside the transaction.
  const networkLimit = consumeRateLimit(`connector-pair:${req.ip}`, 30, 10 * 60_000);
  if (!networkLimit.allowed) {
    res.setHeader('Retry-After', Math.ceil(networkLimit.retryAfterMs / 1000));
    return fail(res, 429, 'rate_limited', '配对请求过于频繁，请稍后再试');
  }
  const { code, name: rawName, platform, version } = req.body || {};
  const name = normalizeConnectorName(rawName);
  const normalizedCode = String(code || '').trim().toUpperCase();
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(normalizedCode) || !name) {
    return fail(res, 400, 'invalid_pairing', '配对码或连接器名称无效');
  }
  if (normalizedCode.length > 9 || String(platform || '').length > 40 || String(version || '').length > 40) {
    return fail(res, 400, 'invalid_pairing', '配对参数无效');
  }
  const client = await pool.connect();
  let pairing;
  let token;
  let id;
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT id, user_id, expires_at, consumed_at, attempts
       FROM agent_connector_pairings WHERE code_hash = $1 FOR UPDATE`,
      [sha256(normalizedCode)]
    );
    pairing = found.rows[0];
    if (!pairing || pairing.consumed_at || new Date(pairing.expires_at) <= new Date() || Number(pairing.attempts) >= 5) {
      if (pairing && !pairing.consumed_at) {
        await client.query('UPDATE agent_connector_pairings SET attempts = attempts + 1 WHERE id = $1', [pairing.id]);
      }
      await client.query('COMMIT');
      return fail(res, 401, 'invalid_pairing', '配对码无效或已过期');
    }
    id = connectorId();
    token = connectorToken();
    const consumed = await client.query(
      `UPDATE agent_connector_pairings SET consumed_at = now(), attempts = attempts + 1
       WHERE id = $1 AND consumed_at IS NULL AND expires_at > now() AND attempts < 5 RETURNING user_id`,
      [pairing.id]
    );
    if (!consumed.rows[0]) {
      await client.query('COMMIT');
      return fail(res, 401, 'invalid_pairing', '配对码无效或已过期');
    }
    await client.query(
      `INSERT INTO agent_connectors (id, user_id, name, token_hash, token_prefix, status)
       VALUES ($1, $2, $3, $4, $5, 'active')`,
      [id, consumed.rows[0].user_id, name, sha256(token), tokenPrefix(token)]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error(`[连接器] 配对失败: ${error.message}`);
    return fail(res, 500, 'pairing_failed', '配对失败');
  } finally { client.release(); }
  await logAction({
    userId: pairing.user_id,
    username: '连接器配对',
    action: ACTIONS.CONNECTOR_PAIR,
    resourceType: 'agent_connector',
    resourceId: id,
    description: `连接器 ${name} 完成配对`,
    details: { connectorId: id, tokenPrefix: tokenPrefix(token), platform: String(platform || '').slice(0, 40), version: String(version || '').slice(0, 40) },
    ip: req.ip,
    userAgent: req.get('user-agent'),
  });
  return res.json({ connectorId: id, token, wsUrl: websocketUrl(req) });
});

router.post('/pairing', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-pairing', 5, 60 * 60_000)) return;
  const stepUp = await verifyStepUp(userId, req.body?.totp, 'connector-pairing');
  if (!stepUp.ok) return fail(res, stepUp.status, stepUp.code, stepUp.error);
  const code = pairingCode();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The in-memory limit protects a single process, while this lock and the
    // database count also enforce the per-user hourly ceiling across workers.
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [731947, userId]);
    const count = await client.query(
      `SELECT count(*)::int AS count FROM agent_connector_pairings WHERE user_id = $1 AND created_at > now() - interval '1 hour'`,
      [userId]
    );
    if (count.rows[0].count >= 5) {
      await client.query('ROLLBACK');
      return fail(res, 429, 'rate_limited', '每小时最多生成 5 个配对码');
    }
    await client.query(
      `INSERT INTO agent_connector_pairings (user_id, code_hash, expires_at) VALUES ($1, $2, $3)`,
      [userId, sha256(code), expiresAt]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  await audit(req, ACTIONS.CONNECTOR_PAIRING_CREATE, null, '生成连接器配对码', { expiresAt: expiresAt.toISOString() });
  return res.json({ code, expiresAt: expiresAt.toISOString() });
});

router.get('/', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const result = await pool.query(
    `SELECT id, name, status, token_prefix, last_seen_at, created_at
     FROM agent_connectors WHERE user_id = $1 ORDER BY created_at DESC`, [userId]
  );
  return res.json(result.rows.map(row => ({
    id: row.id,
    name: row.name,
    status: row.status,
    tokenPrefix: row.token_prefix,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    online: row.status === 'active' && hub.isOnline(row.id),
  })));
});

router.post('/:id/revoke', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-revoke', 10, 10 * 60_000)) return;
  const stepUp = await verifyStepUp(userId, req.body?.totp, 'connector-revoke');
  if (!stepUp.ok) return fail(res, stepUp.status, stepUp.code, stepUp.error);
  const connector = await ownedConnector(userId, req.params.id);
  if (!connector) return fail(res, 404, 'connector_not_found', '连接器不存在');
  if (connector.status === 'revoked') {
    await denyPendingApprovals(connector.id, userId, OFFLINE_APPROVAL_TIMEOUT_MS);
    await hub.disconnect(connector.id, 'connector revoked');
    return res.json({ success: true, status: 'revoked' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`UPDATE agent_connectors SET status = 'revoked', revoked_at = now() WHERE id = $1 AND user_id = $2`, [connector.id, userId]);
    await client.query(`UPDATE agent_connector_runs SET status = 'interrupted', updated_at = now()
      WHERE connector_id = $1 AND user_id = $2 AND status = 'running'`, [connector.id, userId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  // Revocation closes the transport. Give currently connected workers a short
  // opportunity to persist explicit denials before the socket is torn down.
  await denyPendingApprovals(connector.id, userId, OFFLINE_APPROVAL_TIMEOUT_MS);
  await hub.disconnect(connector.id, 'connector revoked');
  const interrupted = await pool.query(`SELECT thread_id, request_id FROM agent_connector_runs
    WHERE connector_id = $1 AND user_id = $2 AND status = 'interrupted'`, [connector.id, userId]);
  for (const row of interrupted.rows) hub.publish(row.thread_id, {
    kind: 'run.status', threadId: row.thread_id, requestId: row.request_id, status: 'interrupted', reason: 'connector_revoked',
  });
  await audit(req, ACTIONS.CONNECTOR_REVOKE, connector.id, `撤销连接器 ${connector.name}`, { tokenPrefix: connector.token_prefix });
  return res.json({ success: true, status: 'revoked' });
});

router.post('/:id/rotate', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-rotate', 10, 10 * 60_000)) return;
  const stepUp = await verifyStepUp(userId, req.body?.totp, 'connector-rotate');
  if (!stepUp.ok) return fail(res, stepUp.status, stepUp.code, stepUp.error);
  const connector = await ownedConnector(userId, req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  const code = pairingCode();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO agent_connector_pairings (user_id, code_hash, expires_at) VALUES ($1, $2, $3)`,
      [userId, sha256(code), expiresAt]
    );
    const updated = await client.query(
      `UPDATE agent_connectors SET status = 'revoked', revoked_at = now()
       WHERE id = $1 AND user_id = $2 AND status = 'active'`,
      [connector.id, userId]
    );
    if (!updated.rowCount) {
      await client.query('ROLLBACK');
      return fail(res, 409, 'connector_not_active', '连接器状态已变化');
    }
    await client.query(`UPDATE agent_connector_runs SET status = 'interrupted', updated_at = now()
      WHERE connector_id = $1 AND user_id = $2 AND status = 'running'`, [connector.id, userId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error(`[连接器] 创建轮换配对码失败 connector=${connector.id}: ${error.message}`);
    return fail(res, 500, 'rotation_failed', '轮换失败');
  } finally { client.release(); }
  await denyPendingApprovals(connector.id, userId, OFFLINE_APPROVAL_TIMEOUT_MS);
  await hub.disconnect(connector.id, 'connector token rotated');
  const interrupted = await pool.query(`SELECT thread_id, request_id FROM agent_connector_runs
    WHERE connector_id = $1 AND user_id = $2 AND status = 'interrupted'`, [connector.id, userId]);
  for (const row of interrupted.rows) hub.publish(row.thread_id, {
    kind: 'run.status', threadId: row.thread_id, requestId: row.request_id, status: 'interrupted', reason: 'connector_rotated',
  });
  await audit(req, ACTIONS.CONNECTOR_ROTATE, connector.id, `轮换连接器 ${connector.name}`, { tokenPrefix: connector.token_prefix });
  return res.json({ code, expiresAt: expiresAt.toISOString(), connectorId: connector.id, wsUrl: websocketUrl(req) });
});

router.get('/threads', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT t.id, t.title, t.connector_id, t.daemon_session_id, t.connector_sequence,
            t.created_at, t.updated_at
     FROM agent_threads t
     JOIN agent_connectors c ON c.id = t.connector_id AND c.user_id = t.user_id
     WHERE t.user_id = $1 AND t.mode = 'local'
     ORDER BY t.updated_at DESC LIMIT 100`,
    [userIdOf(req)]
  );
  return res.json(result.rows.map(mapLocalThread));
});

router.get('/threads/:threadId', requireAuth, async (req, res) => {
  const thread = await ownedThread(userIdOf(req), req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) {
    return fail(res, 404, 'thread_not_found', '会话不存在');
  }
  const connector = await ownedConnector(userIdOf(req), thread.connector_id);
  if (!connector) return fail(res, 404, 'thread_not_found', '会话不存在');
  const messages = await pool.query(
    `SELECT role, content, tool_calls, tool_call_id, tool_name, connector_sequence, created_at
     FROM agent_messages WHERE thread_id = $1 ORDER BY id`,
    [thread.id]
  );
  const run = await pool.query(
    `SELECT request_id, run_id, status, last_sequence, reviewed_at, created_at, updated_at
     FROM agent_connector_runs WHERE thread_id = $1 AND user_id = $2 AND connector_id = $3
     ORDER BY id DESC LIMIT 1`,
    [thread.id, userIdOf(req), thread.connector_id]
  );
  return res.json({
    ...mapLocalThread(thread),
    connector: { id: connector.id, name: connector.name, status: connector.status, online: hub.isOnline(connector.id) },
    messages: messages.rows.map(row => ({
      role: row.role,
      content: row.content || '',
      tool_calls: row.tool_calls || null,
      tool_call_id: row.tool_call_id || null,
      tool_name: row.tool_name || null,
      connector_sequence: row.connector_sequence,
    })),
    latestRun: run.rows[0] || null,
  });
});

router.get('/threads/:threadId/runs/:requestId/status', requireAuth, async (req, res) => {
  const thread = await ownedThread(userIdOf(req), req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id || !isSafeId(req.params.requestId)) {
    return fail(res, 404, 'thread_not_found', '会话不存在');
  }
  const run = await pool.query(
    `SELECT * FROM agent_connector_runs WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3 AND request_id = $4`,
    [thread.id, thread.connector_id, userIdOf(req), req.params.requestId]
  );
  if (!run.rows[0]) return fail(res, 404, 'run_not_found', '运行不存在');
  try {
    const remote = await hub.request(thread.connector_id, 'runs.status', {
      sessionId: thread.daemon_session_id,
      requestId: req.params.requestId,
    });
    if (!TERMINAL_RUN_STATUSES.has(remote?.status) && remote?.status !== 'running') {
      throw Object.assign(new Error('连接器返回无效运行状态'), { status: 502, code: 'invalid_connector_response' });
    }
    const runId = isSafeId(remote.runId) ? remote.runId : null;
    const lastSequence = Number.isSafeInteger(remote.lastSequence) ? remote.lastSequence : 0;
    const updated = await pool.query(`UPDATE agent_connector_runs
      SET run_id = COALESCE($1, run_id),
          status = CASE WHEN status = 'running' THEN $2::VARCHAR ELSE status END,
          last_sequence = GREATEST(last_sequence, $3), updated_at = now()
      WHERE id = $4 RETURNING status, run_id, last_sequence`,
    [runId, remote.status, lastSequence, run.rows[0].id]);
    const current = updated.rows[0];
    return res.json({ requestId: req.params.requestId, runId: current.run_id || null,
      status: current.status, lastSequence: Number(current.last_sequence),
      reviewedAt: run.rows[0].reviewed_at || null });
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.get('/:id/sessions', requireAuth, async (req, res) => {
  const connector = await ownedConnector(userIdOf(req), req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  try {
    const result = await hub.request(connector.id, 'sessions.list', {});
    return res.json(result);
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/:id/sessions', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const connector = await ownedConnector(userId, req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  const title = req.body?.title == null || req.body.title === '' ? undefined : String(req.body.title).trim();
  if (title !== undefined && (!title || Buffer.byteLength(title, 'utf8') > 256)) return fail(res, 400, 'invalid_title', '会话标题无效');
  let daemon;
  try {
    daemon = await hub.request(connector.id, 'sessions.create', title ? { title } : {});
  } catch (error) { return connectorErrorResponse(res, error); }
  if (!isSafeId(daemon?.sessionId)) return fail(res, 502, 'invalid_connector_response', '连接器返回无效会话');
  const client = await pool.connect();
  let thread;
  try {
    await client.query('BEGIN');
    const existing = await client.query(`SELECT id FROM agent_threads WHERE connector_id = $1 AND daemon_session_id = $2 AND user_id = $3`, [connector.id, daemon.sessionId, userId]);
    if (existing.rows[0]) {
      await client.query('ROLLBACK');
      const threadId = existing.rows[0].id;
      const existingThread = await pool.query(
        `SELECT id, title, connector_id, daemon_session_id, connector_sequence, created_at, updated_at
         FROM agent_threads WHERE id = $1 AND user_id = $2 AND connector_id = $3 AND mode = 'local'`,
        [threadId, userId, connector.id]
      );
      if (!existingThread.rows[0]) return fail(res, 409, 'session_already_bound', '该本机会话已绑定');
      return res.json({ ...mapLocalThread(existingThread.rows[0]), connector: { id: connector.id, name: connector.name } });
    }
    thread = await client.query(
      `INSERT INTO agent_threads (user_id, mode, title, model_id, connector_id, daemon_session_id, connector_sequence)
       VALUES ($1, 'local', $2, '', $3, $4, 0) RETURNING id, title, connector_id, daemon_session_id, connector_sequence, created_at, updated_at`,
      [userId, String(daemon.title || title || '本机会话').slice(0, 200), connector.id, daemon.sessionId]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  return res.status(201).json({ ...mapLocalThread(thread.rows[0]), connector: { id: connector.id, name: connector.name } });
});

router.post('/threads/:threadId/runs', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-run', 30, 60_000)) return;
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread) return fail(res, 404, 'thread_not_found', '会话不存在');
  if (!thread.connector_id || !thread.daemon_session_id) return fail(res, 409, 'thread_not_local', '该会话未绑定连接器');
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
  const requestId = typeof req.body?.requestId === 'string' ? req.body.requestId : '';
  if (!prompt.trim() || Buffer.byteLength(prompt, 'utf8') > 256 * 1024 || !isSafeId(requestId)) {
    return fail(res, 400, 'invalid_request', '消息或请求标识无效');
  }
  const connector = await ownedConnector(userId, thread.connector_id);
  if (!connector || connector.status !== 'active') return fail(res, 409, 'connector_offline', '连接器不可用');
  const lastRun = await pool.query(`SELECT status, reviewed_at FROM agent_connector_runs
    WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3
    ORDER BY id DESC LIMIT 1`, [thread.id, thread.connector_id, userId]);
  if (lastRun.rows[0]?.status === 'interrupted' && !lastRun.rows[0].reviewed_at) {
    return fail(res, 409, 'interrupted_review_required', '中断运行需要人工核查后继续');
  }
  // Keep the recovery requirement visible even while the machine is offline.
  // The transactional check below remains authoritative for concurrent runs.
  const pendingReview = await pool.query(`SELECT request_id FROM agent_connector_runs
    WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3
      AND status = 'interrupted' AND reviewed_at IS NULL ORDER BY id DESC LIMIT 1`,
    [thread.id, thread.connector_id, userId]);
  if (pendingReview.rows[0]) return fail(res, 409, 'interrupted_review_required', '中断运行需要人工核查后继续');
  if (!hub.isOnline(connector.id)) return fail(res, 409, 'connector_offline', '连接器当前离线');
  const digest = sha256(prompt);
  const client = await pool.connect();
  let run;
  let created = false;
  let shouldForward = false;
  let needsInterruptedReview = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [thread.id, requestId]);
    const existing = await client.query(`SELECT * FROM agent_connector_runs
      WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3 AND request_id = $4 FOR UPDATE`,
    [thread.id, thread.connector_id, userId, requestId]);
    if (existing.rows[0]) {
      if (existing.rows[0].prompt_digest !== digest) {
        await client.query('ROLLBACK');
        return fail(res, 409, 'request_conflict', 'requestId 已用于不同消息');
      }
      run = existing.rows[0];
      shouldForward = run.status === 'running' && !run.run_id;
    } else {
      const busy = await client.query(`SELECT request_id FROM agent_connector_runs
        WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3 AND status = 'running' FOR UPDATE`,
        [thread.id, thread.connector_id, userId]);
      if (busy.rows[0]) {
        await client.query('ROLLBACK');
        return fail(res, 409, 'session_busy', '该会话已有活动运行');
      }
      const unreviewed = await client.query(`SELECT request_id FROM agent_connector_runs
        WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3
          AND status = 'interrupted' AND reviewed_at IS NULL ORDER BY id DESC LIMIT 1`,
        [thread.id, thread.connector_id, userId]);
      if (unreviewed.rows[0]) needsInterruptedReview = true;
      else {
        run = (await client.query(
          `INSERT INTO agent_connector_runs (thread_id, connector_id, user_id, request_id, status, prompt_digest)
           VALUES ($1, $2, $3, $4, 'running', $5) RETURNING *`,
          [thread.id, thread.connector_id, userId, requestId, digest]
        )).rows[0];
        created = true;
        await client.query(`INSERT INTO agent_messages (thread_id, role, content) VALUES ($1, 'user', $2)`, [thread.id, prompt]);
        await client.query(`UPDATE agent_threads SET updated_at = now() WHERE id = $1`, [thread.id]);
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return fail(res, 409, 'session_busy', '该会话已有活动运行');
    throw error;
  } finally { client.release(); }

  if (needsInterruptedReview) return fail(res, 409, 'interrupted_review_required', '中断运行需要人工核查后继续');
  if (!created && !shouldForward) return res.status(202).json({ requestId, status: run.status, runId: run.run_id || null });
  if (TERMINAL_RUN_STATUSES.has(run.status)) return res.status(202).json({ requestId, status: run.status, runId: run.run_id || null });
  try {
    const result = await hub.request(thread.connector_id, 'runs.start', {
      sessionId: thread.daemon_session_id,
      requestId,
      prompt,
    });
    if (!['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(result?.status)) throw Object.assign(new Error('连接器返回无效运行状态'), { status: 502 });
    const updated = await pool.query(`UPDATE agent_connector_runs
      SET run_id = COALESCE($1, run_id),
          status = CASE WHEN status = 'running' THEN $2::VARCHAR ELSE status END,
          last_sequence = GREATEST(last_sequence, $3), updated_at = now()
      WHERE id = $4 RETURNING status, run_id, last_sequence`,
    [isSafeId(result.runId) ? result.runId : null, result.status,
      Number.isSafeInteger(result.lastSequence) ? result.lastSequence : 0, run.id]);
    return res.status(202).json({ requestId, status: updated.rows[0].status, runId: updated.rows[0].run_id || null });
  } catch (error) {
    await pool.query(`UPDATE agent_connector_runs SET status = 'failed', updated_at = now() WHERE id = $1 AND status = 'running'`, [run.id]);
    return connectorErrorResponse(res, error);
  }
});

router.post('/threads/:threadId/runs/:requestId/retry', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-run', 30, 60_000)) return;
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id || !isSafeId(req.params.requestId)) {
    return fail(res, 404, 'run_not_found', '运行不存在');
  }
  if (req.body?.reviewed !== true) return fail(res, 400, 'review_required', '人工核查后继续需要明确确认');
  const original = await pool.query(`SELECT id, prompt_digest, reviewed_at FROM agent_connector_runs
    WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3 AND request_id = $4 AND status = 'interrupted'`,
  [thread.id, thread.connector_id, userId, req.params.requestId]);
  if (!original.rows[0]) return fail(res, 409, 'review_not_required', '该运行无需人工核查');
  if (!original.rows[0].reviewed_at) return fail(res, 409, 'review_required', '请先完成人工核查');
  const connector = await ownedConnector(userId, thread.connector_id);
  if (!connector || connector.status !== 'active') return fail(res, 409, 'connector_offline', '连接器不可用');
  if (!hub.isOnline(connector.id)) return fail(res, 409, 'connector_offline', '连接器当前离线');
  const messages = await pool.query(`SELECT content FROM agent_messages
    WHERE thread_id = $1 AND role = 'user' ORDER BY id DESC LIMIT 1`, [thread.id]);
  const prompt = String(messages.rows[0]?.content || '');
  if (!prompt.trim() || sha256(prompt) !== original.rows[0].prompt_digest) {
    return fail(res, 409, 'review_conflict', '原始消息已变化，无法继续');
  }
  const requestId = `req_${randomUUID()}`;
  const client = await pool.connect();
  let run;
  try {
    await client.query('BEGIN');
    const busy = await client.query(`SELECT request_id FROM agent_connector_runs
      WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3 AND status = 'running' FOR UPDATE`,
    [thread.id, thread.connector_id, userId]);
    if (busy.rows[0]) {
      await client.query('ROLLBACK');
      return fail(res, 409, 'session_busy', '该会话已有活动运行');
    }
    run = (await client.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, status, prompt_digest)
      VALUES ($1, $2, $3, $4, 'running', $5) RETURNING *`,
    [thread.id, thread.connector_id, userId, requestId, sha256(prompt)])).rows[0];
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return fail(res, 409, 'session_busy', '该会话已有活动运行');
    throw error;
  } finally { client.release(); }
  try {
    const result = await hub.request(thread.connector_id, 'runs.start', {
      sessionId: thread.daemon_session_id,
      requestId,
      prompt,
    });
    if (!['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(result?.status)) {
      throw Object.assign(new Error('连接器返回无效运行状态'), { status: 502 });
    }
    const updated = await pool.query(`UPDATE agent_connector_runs
      SET run_id = COALESCE($1, run_id),
          status = CASE WHEN status = 'running' THEN $2::VARCHAR ELSE status END,
          last_sequence = GREATEST(last_sequence, $3), updated_at = now()
      WHERE id = $4 RETURNING status, run_id, last_sequence`,
    [isSafeId(result.runId) ? result.runId : null, result.status,
      Number.isSafeInteger(result.lastSequence) ? result.lastSequence : 0, run.id]);
    return res.status(202).json({ requestId, status: updated.rows[0].status, runId: updated.rows[0].run_id || null });
  } catch (error) {
    await pool.query(`UPDATE agent_connector_runs SET status = 'failed', updated_at = now()
      WHERE id = $1 AND status = 'running'`, [run.id]);
    return connectorErrorResponse(res, error);
  }
});

router.get('/threads/:threadId/events', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread) return fail(res, 404, 'thread_not_found', '会话不存在');
  if (!thread.connector_id || !thread.daemon_session_id) return fail(res, 409, 'thread_not_local', '该会话未绑定连接器');
  const after = Number(req.query.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) return fail(res, 400, 'invalid_cursor', '事件游标无效');
  const activeRun = await pool.query(`SELECT run_id FROM agent_connector_runs
    WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3 AND status = 'running' AND run_id IS NOT NULL
    ORDER BY id DESC LIMIT 1`, [thread.id, thread.connector_id, userId]);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  let subscriptionId = null;
  let closed = false;
  let deliveredSequence = after;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    if (subscriptionId) hub.request(thread.connector_id, 'events.unsubscribe', { subscriptionId }).catch(() => {});
    clearInterval(keepalive);
  };
  const unsubscribe = hub.subscribe(thread.id, (event) => {
    if (closed) return;
    const sequence = Number(event.sequence || event.event?.sequence || event.lastSequence || 0);
    // Canonical run events are resumable by sequence. Control events such as
    // run.status, approvals and input requests are live notifications without
    // their own cursor and must not be suppressed after a run event.
    if (event.kind === 'run.event') {
      if (!Number.isSafeInteger(sequence) || sequence <= deliveredSequence) return;
      deliveredSequence = sequence;
    }
    const id = event.kind === 'run.event' && sequence > 0 ? `id: ${sequence}\n` : '';
    res.write(`${id}data: ${JSON.stringify(event)}\n\n`);
  });
  const keepalive = setInterval(() => { if (!closed) res.write(': keepalive\n\n'); }, 15_000);
  keepalive.unref?.();
  req.once('close', cleanup);
  res.once('close', cleanup);
  try {
    const subscribed = await hub.request(thread.connector_id, 'events.subscribe', {
      sessionId: thread.daemon_session_id,
      ...(activeRun.rows[0]?.run_id ? { runId: activeRun.rows[0].run_id } : {}),
      after,
    });
    subscriptionId = subscribed?.subscriptionId;
    if (!isSafeId(subscriptionId)) throw Object.assign(new Error('连接器未返回订阅标识'), { status: 502 });
    res.write(`event: ready\ndata: ${JSON.stringify({ subscriptionId })}\n\n`);
  } catch (error) {
    if (!closed) res.write(`event: error\ndata: ${JSON.stringify({ code: error.code || 'connector_request_failed', error: error.message })}\n\n`);
    cleanup();
    res.end();
  }
});

router.get('/threads/:threadId/pending', requireAuth, async (req, res) => {
  const thread = await ownedThread(userIdOf(req), req.params.threadId);
  if (!thread) return fail(res, 404, 'thread_not_found', '会话不存在');
  if (!thread.connector_id || !thread.daemon_session_id) return fail(res, 409, 'thread_not_local', '该会话未绑定连接器');
  const runId = req.query.runId;
  if (runId !== undefined && (!isSafeId(runId) || String(runId).length > 128)) return fail(res, 400, 'invalid_request', '运行标识无效');
  try {
    const params = { sessionId: thread.daemon_session_id };
    if (runId) params.runId = runId;
    return res.json(await hub.request(thread.connector_id, 'pending.list', params));
  }
  catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/threads/:threadId/runs/:requestId/cancel', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-cancel', 30, 60_000)) return;
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) return fail(res, 404, 'thread_not_found', '会话不存在');
  if (!isSafeId(req.params.requestId)) return fail(res, 400, 'invalid_request', '运行标识无效');
  const run = await pool.query(`SELECT * FROM agent_connector_runs WHERE thread_id = $1 AND request_id = $2 AND connector_id = $3 AND user_id = $4`,
    [thread.id, req.params.requestId, thread.connector_id, userId]);
  if (!run.rows[0]) return fail(res, 404, 'run_not_found', '运行不存在');
  if (TERMINAL_RUN_STATUSES.has(run.rows[0].status)) return fail(res, 409, 'run_not_active', '运行已结束');
  try {
    const result = await hub.request(thread.connector_id, 'runs.cancel', { sessionId: thread.daemon_session_id, requestId: req.params.requestId });
    if (result?.cancelled !== true) throw Object.assign(new Error('连接器未确认取消'), { status: 502 });
    await pool.query(`UPDATE agent_connector_runs SET status = 'cancelled', run_id = COALESCE($1, run_id), updated_at = now() WHERE id = $2`, [isSafeId(result.runId) ? result.runId : null, run.rows[0].id]);
    hub.publish(thread.id, { kind: 'run.status', threadId: thread.id, requestId: req.params.requestId,
      status: 'cancelled', runId: result.runId || run.rows[0].run_id || null });
    return res.json(result);
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/threads/:threadId/pending/:id/approval', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-approval', 60, 60_000)) return;
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) return fail(res, 404, 'thread_not_found', '会话不存在');
  if (typeof req.body?.allow !== 'boolean' || !isSafeId(req.body?.runId) || !isSafeId(req.params.id)) return fail(res, 400, 'invalid_request', '审批参数无效');
  const run = await pool.query(`SELECT * FROM agent_connector_runs WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3 AND run_id = $4 AND status = 'running'`,
    [thread.id, thread.connector_id, userId, req.body.runId]);
  if (!run.rows[0]) return fail(res, 409, 'approval_expired', '审批已过期或运行不匹配');
  try {
    return res.json(await hub.request(thread.connector_id, 'approval.resolve', { sessionId: thread.daemon_session_id, runId: req.body.runId, approvalId: req.params.id, allow: req.body.allow }));
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/threads/:threadId/pending/:id/input', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-input', 60, 60_000)) return;
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) return fail(res, 404, 'thread_not_found', '会话不存在');
  const explicitRunId = req.body?.runId;
  if (!isSafeId(req.params.id)
    || (explicitRunId !== undefined && !isSafeId(explicitRunId))
    || (req.body?.answer !== null && req.body?.answer !== undefined
      && (typeof req.body.answer !== 'string' || Buffer.byteLength(req.body.answer, 'utf8') > 64 * 1024))) {
    return fail(res, 400, 'invalid_request', '提问响应参数无效');
  }
  const runs = await pool.query(`SELECT id, request_id, run_id FROM agent_connector_runs
    WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3
      AND status = 'running' AND run_id IS NOT NULL
    ORDER BY id DESC`,
  [thread.id, thread.connector_id, userId]);
  if (!runs.rows.length) return fail(res, 409, 'approval_expired', '提问已过期或运行不匹配');
  const run = explicitRunId ? runs.rows.find(item => item.run_id === explicitRunId) : runs.rows[0];
  if (!run || (runs.rows.length > 1 && explicitRunId === undefined)) {
    return fail(res, 409, 'approval_expired', '提问已过期或运行不匹配');
  }
  try {
    return res.json(await hub.request(thread.connector_id, 'input.answer', {
      sessionId: thread.daemon_session_id,
      runId: run.run_id,
      inputRequestId: req.params.id,
      answer: req.body.answer,
    }));
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/threads/:threadId/runs/:requestId/review', requireAuth, async (req, res) => {
  const thread = await ownedThread(userIdOf(req), req.params.threadId);
  if (!thread) return fail(res, 404, 'thread_not_found', '会话不存在');
  if (req.body?.reviewed !== true || !isSafeId(req.params.requestId)) return fail(res, 400, 'invalid_request', '核查确认参数无效');
  if (!thread.connector_id || !isSafeId(req.params.requestId)) return fail(res, 404, 'run_not_found', '运行不存在');
  const result = await pool.query(`UPDATE agent_connector_runs SET reviewed_at = now(), updated_at = now()
    WHERE thread_id = $1 AND request_id = $2 AND user_id = $3 AND connector_id = $4 AND status = 'interrupted' AND reviewed_at IS NULL RETURNING id`,
    [thread.id, req.params.requestId, userIdOf(req), thread.connector_id]);
  if (!result.rows[0]) return fail(res, 409, 'review_not_required', '该运行无需核查或已被处理');
  return res.json({ reviewed: true });
});

module.exports = router;
