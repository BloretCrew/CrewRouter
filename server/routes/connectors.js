'use strict';

const { Buffer } = require('buffer');
const { randomUUID } = require('crypto');
const express = require('express');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { requireAuth } = require('../middleware/auth');
const { requireSudo } = require('../middleware/sudo');
const { logAction, ACTIONS } = require('../utils/audit-log');
const { hub } = require('../utils/agent-connector-hub');
const { isSafeId, isSafeImagePath } = require('../utils/agent-connector-protocol');
const {
  consumeRateLimit,
  pairingCode,
  connectorId,
  connectorToken,
  tokenPrefix,
  sha256,
  normalizeConnectorName,
} = require('../utils/agent-connector-security');
const { SCOPE_CONNECTOR_MANAGE } = require('../utils/step-up');
const { websocketUrl } = require('../utils/agent-connector-url');
const { registerTerminals, terminalEnabled } = require('../routes/connector-terminal');
const { readAgentUploads } = require('../utils/agent-attachments');

const router = express.Router();
const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const OFFLINE_APPROVAL_TIMEOUT_MS = 10_000;
const ATTACHMENT_CHUNK_BYTES = 512 * 1024;
const MAX_LOCAL_FILE_BYTES = 16 * 1024 * 1024;

function fail(res, status, code, message) {
  return res.status(status).json({ error: message, code });
}

function userIdOf(req) {
  return Number(req.authUser?.id || req.session?.user?.id || 0);
}

// The CR console selects a model from its own library; forward that binding to
// the connector so local runs use the same model. Returns '' when absent and
// null when malformed.
function connectorModel(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') return null;
  const model = value.trim();
  if (!model || Buffer.byteLength(model, 'utf8') > 200 || /[\u0000-\u001f\u007f]/.test(model)) return null;
  return model;
}

// Canonical Blora permission modes; aliases map to the same stored value.
const CONNECTOR_PERMISSIONS = Object.freeze({
  default: 'default', ask: 'default', normal: 'default', confirm: 'default',
  plan: 'plan', 'read-only': 'plan', readonly: 'plan', ro: 'plan',
  acceptedits: 'acceptEdits', 'auto-edit': 'acceptEdits', autoedit: 'acceptEdits',
  edit: 'acceptEdits', 'accept-edits': 'acceptEdits', edits: 'acceptEdits',
  auto: 'auto', reviewed: 'auto',
  bypasspermissions: 'bypassPermissions', yolo: 'bypassPermissions',
  'always-approve': 'bypassPermissions', bypass: 'bypassPermissions', yes: 'bypassPermissions',
  'full-access': 'bypassPermissions',
});

function connectorPermission(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') return null;
  return CONNECTOR_PERMISSIONS[value.trim().toLowerCase()] || null;
}

function effectiveConnectorPermission(value) {
  return connectorPermission(value) || 'auto';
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
    `SELECT id, user_id, connector_id, daemon_session_id, connector_sequence, title, model_id, permission_mode, plan, mode, kind, parent_thread_id
     FROM agent_threads WHERE id = $1 AND user_id = $2`,
    [numericId, userId]
  );
  return result.rows[0] || null;
}

function mapLocalThread(row) {
  const permissionMode = connectorPermission(row.permission_mode) || 'auto';
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    parentThreadId: row.parent_thread_id,
    connectorId: row.connector_id,
    daemonSessionId: row.daemon_session_id,
    connectorSequence: row.connector_sequence,
    modelId: row.model_id || '',
    permissionMode,
    plan: row.plan || null,
    running: row.running === true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function connectorErrorResponse(res, error) {
  const status = error?.code === 'revision_conflict' ? 409 : Number(error?.status) || 502;
  return fail(res, status, error?.code || 'connector_request_failed', status >= 500 ? '连接器请求失败' : String(error?.message || '请求失败').slice(0, 300));
}

function attachmentKindOf(mime) {
  const value = String(mime || '').toLowerCase();
  if (value.startsWith('image/')) return 'image';
  if (value.startsWith('audio/')) return 'audio';
  if (value.startsWith('video/')) return 'video';
  return 'file';
}

async function uploadFileToConnector(connectorId, sessionId, file) {
  const kind = attachmentKindOf(file.mimetype);
  const mime = String(file.mimetype || 'application/octet-stream').slice(0, 128);
  const name = String(file.filename || 'file').slice(0, 200);
  const begin = await hub.request(connectorId, 'attachments.upload.begin', {
    sessionId,
    kind,
    mime,
    name,
    bytes: file.data.length,
  }, { timeoutMs: 15000 });
  const uploadId = typeof begin?.uploadId === 'string' && isSafeId(begin.uploadId) ? begin.uploadId : '';
  if (!uploadId) throw Object.assign(new Error('连接器返回无效附件上传标识'), { status: 502, code: 'invalid_connector_response' });
  try {
    for (let offset = 0; offset < file.data.length; offset += ATTACHMENT_CHUNK_BYTES) {
      const chunk = file.data.subarray(offset, Math.min(offset + ATTACHMENT_CHUNK_BYTES, file.data.length));
      const result = await hub.request(connectorId, 'attachments.upload.chunk', {
        uploadId,
        offset,
        data: chunk.toString('base64'),
      }, { timeoutMs: 15000 });
      if (Number(result?.received) !== offset + chunk.length) {
        throw Object.assign(new Error('连接器附件上传进度不一致'), { status: 502, code: 'invalid_connector_response' });
      }
    }
    const reference = await hub.request(connectorId, 'attachments.upload.finish', { uploadId }, { timeoutMs: 20000 });
    if (!reference || typeof reference !== 'object' || !reference.id || !reference.path) {
      throw Object.assign(new Error('连接器返回无效附件'), { status: 502, code: 'invalid_connector_response' });
    }
    return reference;
  } catch (error) {
    hub.request(connectorId, 'attachments.upload.abort', { uploadId }, { timeoutMs: 5000 }).catch(() => {});
    throw error;
  }
}

async function localThreadForAttachment(userId, threadId) {
  const thread = await ownedThread(userId, threadId);
  if (!thread || thread.mode !== 'local' || !thread.connector_id || !isSafeId(thread.daemon_session_id)) return null;
  const connector = await ownedConnector(userId, thread.connector_id);
  if (!connector || connector.status !== 'active') return null;
  return { thread, connector };
}

router.post('/threads/:threadId/attachments', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const context = await localThreadForAttachment(userId, req.params.threadId);
  if (!context) return fail(res, 404, 'thread_not_found', '会话不存在');
  if (!hub.isOnline(context.connector.id)) return fail(res, 409, 'connector_offline', '连接器当前离线');
  if (!hub.supportsCapability(context.connector.id, 'runs.attachments')) {
    return fail(res, 409, 'unsupported_capability', '连接器版本过旧，不支持发送图片附件，请更新本机 Blora Agent');
  }
  if (!rateLimit(req, res, 'connector-attachment', 30, 60_000)) return;
  try {
    const upload = await readAgentUploads(req);
    if (upload.threadId !== undefined && upload.threadId !== null && String(upload.threadId).trim() !== ''
      && Number(upload.threadId) !== context.thread.id) {
      return fail(res, 400, 'invalid_thread_id', '附件会话与目标会话不一致');
    }
    if (upload.files.some(file => file.data.length > MAX_LOCAL_FILE_BYTES)) {
      return fail(res, 413, 'file_too_large', '单个附件不能超过 16 MiB');
    }
    const attachments = [];
    for (const file of upload.files) {
      attachments.push(await uploadFileToConnector(context.connector.id, context.thread.daemon_session_id, file));
    }
    res.status(201).json({ attachments });
  } catch (error) {
    if (error?.code === 'unsupported_capability' || error?.code === 'connector_offline' || error?.code === 'connector_request_failed'
      || error?.code === 'request_timeout' || error?.code === 'invalid_connector_response' || error?.code === 'request_conflict') {
      return connectorErrorResponse(res, error);
    }
    Logger.error(`[连接器] 上传本地附件失败 thread=${req.params.threadId}: ${error.message}`);
    return fail(res, error?.status || 500, error?.code || 'attachment_upload_failed', error?.message || '上传附件失败');
  }
});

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
  const normalizedCode = String(code || '').trim().toUpperCase();
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(normalizedCode)) {
    return fail(res, 400, 'invalid_pairing', '配对码或连接器名称无效');
  }
  if (normalizedCode.length > 9 || String(platform || '').length > 40 || String(version || '').length > 40) {
    return fail(res, 400, 'invalid_pairing', '配对参数无效');
  }
  const client = await pool.connect();
  let pairing;
  let token;
  let id;
  let name;
  let replacedConnector = null;
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT id, user_id, expires_at, consumed_at, attempts, name, purpose, replaces_connector_id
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
    // 配对码创建时记录的建议设备名可被客户端显式名称覆盖。
    name = normalizeConnectorName(rawName) || normalizeConnectorName(pairing.name);
    if (!name) {
      await client.query('ROLLBACK');
      return fail(res, 400, 'invalid_pairing', '连接器名称无效');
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
    await client.query(`UPDATE agent_connector_pairings SET connector_id = $1 WHERE id = $2`, [id, pairing.id]);
    if (pairing.replaces_connector_id) {
      const revoked = await client.query(
        `UPDATE agent_connectors SET status = 'revoked', revoked_at = now()
         WHERE id = $1 AND user_id = $2 AND status = 'active'
         RETURNING id, name, token_prefix`,
        [pairing.replaces_connector_id, consumed.rows[0].user_id]
      );
      replacedConnector = revoked.rows[0] || null;
      if (replacedConnector) {
        await client.query(
          `UPDATE agent_connector_runs SET status = 'interrupted', updated_at = now()
           WHERE connector_id = $1 AND user_id = $2 AND status = 'running'`,
          [replacedConnector.id, consumed.rows[0].user_id]
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error(`[连接器] 配对失败: ${error.message}`);
    return fail(res, 500, 'pairing_failed', '配对失败');
  } finally { client.release(); }
  if (replacedConnector) {
    // 安全轮换：旧连接器在新连接器完成配对后才撤销并断开。
    await denyPendingApprovals(replacedConnector.id, pairing.user_id, OFFLINE_APPROVAL_TIMEOUT_MS);
    await hub.disconnect(replacedConnector.id, 'connector replaced');
    const interrupted = await pool.query(
      `SELECT thread_id, request_id FROM agent_connector_runs
       WHERE connector_id = $1 AND user_id = $2 AND status = 'interrupted'`,
      [replacedConnector.id, pairing.user_id]
    );
    for (const row of interrupted.rows) hub.publish(row.thread_id, {
      kind: 'run.status', threadId: row.thread_id, requestId: row.request_id, status: 'interrupted', reason: 'connector_rotated',
    });
  }
  await logAction({
    userId: pairing.user_id,
    username: '连接器配对',
    action: ACTIONS.CONNECTOR_PAIR,
    resourceType: 'agent_connector',
    resourceId: id,
    description: `连接器 ${name} 完成配对`,
    details: {
      connectorId: id,
      pairingId: pairing.id,
      purpose: pairing.purpose || 'pair',
      replacedConnectorId: replacedConnector?.id || null,
      tokenPrefix: tokenPrefix(token),
      platform: String(platform || '').slice(0, 40),
      version: String(version || '').slice(0, 40),
    },
    ip: req.ip,
    userAgent: req.get('user-agent'),
  });
  return res.json({ connectorId: id, token, wsUrl: websocketUrl(req), replacedConnectorId: replacedConnector?.id || null });
});

router.post('/pairing', requireAuth, requireSudo(SCOPE_CONNECTOR_MANAGE, {
  before: (req, res) => rateLimit(req, res, 'connector-pairing', 5, 60 * 60_000),
}), async (req, res) => {
  const userId = userIdOf(req);
  const name = normalizeConnectorName(req.body?.name);
  if (!name) return fail(res, 400, 'invalid_name', '请输入连接器设备名称');
  const code = pairingCode();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  const client = await pool.connect();
  let pairingId = null;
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
    const inserted = await client.query(
      `INSERT INTO agent_connector_pairings (user_id, code_hash, expires_at, name, purpose)
       VALUES ($1, $2, $3, $4, 'pair') RETURNING id`,
      [userId, sha256(code), expiresAt, name]
    );
    pairingId = inserted.rows[0].id;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  await audit(req, ACTIONS.CONNECTOR_PAIRING_CREATE, String(pairingId), '生成连接器配对码', {
    pairingId,
    name,
    expiresAt: expiresAt.toISOString(),
    sudoMethod: req.sudo?.method || null,
  });
  return res.json({ code, expiresAt: expiresAt.toISOString(), pairingId, name });
});

router.get('/pairings/:pairingId', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const pairingId = Number(req.params.pairingId);
  if (!Number.isSafeInteger(pairingId) || pairingId < 1) {
    return fail(res, 400, 'invalid_pairing_id', '配对记录无效');
  }
  const result = await pool.query(
    `SELECT id, name, purpose, expires_at, consumed_at, connector_id, replaces_connector_id, created_at
     FROM agent_connector_pairings WHERE id = $1 AND user_id = $2`,
    [pairingId, userId]
  );
  const pairing = result.rows[0];
  if (!pairing) return fail(res, 404, 'pairing_not_found', '配对记录不存在');
  const expiresAt = new Date(pairing.expires_at).getTime();
  let status = 'pending';
  if (pairing.consumed_at && pairing.connector_id) status = 'paired';
  else if (!pairing.consumed_at && expiresAt <= Date.now()) status = 'expired';
  let connector = null;
  if (pairing.connector_id) {
    const found = await pool.query(
      `SELECT id, name, status, last_seen_at FROM agent_connectors WHERE id = $1 AND user_id = $2`,
      [pairing.connector_id, userId]
    );
    connector = found.rows[0] || null;
  }
  return res.json({
    pairingId: pairing.id,
    status,
    name: pairing.name,
    purpose: pairing.purpose,
    createdAt: pairing.created_at,
    expiresAt: pairing.expires_at,
    remainingMs: status === 'pending' ? Math.max(0, expiresAt - Date.now()) : 0,
    connectorId: pairing.connector_id || null,
    replacesConnectorId: pairing.replaces_connector_id || null,
    connector: connector ? {
      id: connector.id,
      name: connector.name,
      status: connector.status,
      lastSeenAt: connector.last_seen_at,
      online: connector.status === 'active' && hub.isOnline(connector.id),
    } : null,
  });
});

router.get('/', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const result = await pool.query(
    `SELECT id, name, status, token_prefix, last_seen_at, created_at
     FROM agent_connectors WHERE user_id = $1 ORDER BY created_at DESC`, [userId]
  );
  const rotations = await pool.query(
    `SELECT DISTINCT ON (replaces_connector_id) replaces_connector_id, id, name, expires_at
     FROM agent_connector_pairings
     WHERE user_id = $1 AND purpose = 'rotate' AND consumed_at IS NULL AND expires_at > now()
     ORDER BY replaces_connector_id, created_at DESC`, [userId]
  );
  const pendingByConnector = new Map(rotations.rows.map(row => [row.replaces_connector_id, row]));
  return res.json(result.rows.map(row => {
    const rotation = pendingByConnector.get(row.id);
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      tokenPrefix: row.token_prefix,
      lastSeenAt: row.last_seen_at,
      createdAt: row.created_at,
      online: row.status === 'active' && hub.isOnline(row.id),
      version: row.status === 'active' ? hub.connectorVersion(row.id) : null,
      capabilities: row.status === 'active' ? hub.connectorCapabilities(row.id).filter(cap => cap !== 'terminal.pty' || terminalEnabled()) : [],
      supportsRecap: row.status === 'active' && hub.supportsCapability(row.id, 'runs.recap'),
      supportsModelPin: row.status === 'active' && hub.supportsCapability(row.id, 'runs.model'),
      rotationPending: Boolean(rotation),
      rotationPairingId: rotation?.id || null,
      rotationExpiresAt: rotation?.expires_at || null,
    };
  }));
});

router.patch('/:id', requireAuth, requireSudo(SCOPE_CONNECTOR_MANAGE, {
  before: (req, res) => rateLimit(req, res, 'connector-rename', 30, 10 * 60_000),
}), async (req, res) => {
  const userId = userIdOf(req);
  if (typeof req.body?.name !== 'string') return fail(res, 400, 'invalid_name', '请输入连接器设备名称');
  const name = normalizeConnectorName(req.body.name);
  if (!name) return fail(res, 400, 'invalid_name', '请输入连接器设备名称');
  const connector = await ownedConnector(userId, req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  if (name === connector.name) return res.json({ id: connector.id, name });
  await pool.query(
    `UPDATE agent_connectors SET name = $1 WHERE id = $2 AND user_id = $3`,
    [name, connector.id, userId]
  );
  await audit(req, ACTIONS.CONNECTOR_RENAME, connector.id, `重命名连接器 ${connector.name} → ${name}`, {
    previousName: connector.name,
    name,
    tokenPrefix: connector.token_prefix,
    sudoMethod: req.sudo?.method || null,
  });
  return res.json({ id: connector.id, name });
});

router.post('/:id/revoke', requireAuth, requireSudo(SCOPE_CONNECTOR_MANAGE, {
  before: (req, res) => rateLimit(req, res, 'connector-revoke', 10, 10 * 60_000),
}), async (req, res) => {
  const userId = userIdOf(req);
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
  await audit(req, ACTIONS.CONNECTOR_REVOKE, connector.id, `撤销连接器 ${connector.name}`, {
    tokenPrefix: connector.token_prefix,
    sudoMethod: req.sudo?.method || null,
  });
  return res.json({ success: true, status: 'revoked' });
});

router.post('/:id/rotate', requireAuth, requireSudo(SCOPE_CONNECTOR_MANAGE, {
  before: (req, res) => rateLimit(req, res, 'connector-rotate', 10, 10 * 60_000),
}), async (req, res) => {
  const userId = userIdOf(req);
  const connector = await ownedConnector(userId, req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  const name = normalizeConnectorName(req.body?.name) || connector.name;
  const code = pairingCode();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  const client = await pool.connect();
  let pairingId = null;
  try {
    await client.query('BEGIN');
    // 同一连接器只保留最新的待配对轮换码；旧连接器保持可用直到新连接器完成配对。
    await client.query(
      `UPDATE agent_connector_pairings SET expires_at = now()
       WHERE user_id = $1 AND replaces_connector_id = $2 AND consumed_at IS NULL AND expires_at > now()`,
      [userId, connector.id]
    );
    const inserted = await client.query(
      `INSERT INTO agent_connector_pairings (user_id, code_hash, expires_at, name, purpose, replaces_connector_id)
       VALUES ($1, $2, $3, $4, 'rotate', $5) RETURNING id`,
      [userId, sha256(code), expiresAt, name, connector.id]
    );
    pairingId = inserted.rows[0].id;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error(`[连接器] 创建轮换配对码失败 connector=${connector.id}: ${error.message}`);
    return fail(res, 500, 'rotation_failed', '轮换失败');
  } finally { client.release(); }
  await audit(req, ACTIONS.CONNECTOR_ROTATE, connector.id, `生成轮换配对码 ${connector.name}`, {
    tokenPrefix: connector.token_prefix,
    pairingId,
    name,
    expiresAt: expiresAt.toISOString(),
    sudoMethod: req.sudo?.method || null,
  });
  return res.json({
    code,
    expiresAt: expiresAt.toISOString(),
    pairingId,
    name,
    connectorId: connector.id,
    replacesConnectorId: connector.id,
    wsUrl: websocketUrl(req),
  });
});

async function mainThread(userId, id) {
  if (!['string', 'number'].includes(typeof id)) return null;
  const thread = await ownedThread(userId, id);
  return thread?.kind === 'main' && thread.mode === 'local' && thread.connector_id
    && isSafeId(thread.daemon_session_id) ? thread : null;
}

router.get('/threads', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const { kind = 'main', parentThreadId } = req.query;
  if (!['main', 'side'].includes(kind) || (kind === 'side') !== (parentThreadId != null)) {
    return fail(res, 400, 'invalid_kind', '会话类型或父会话无效');
  }
  const parent = kind === 'side' ? await mainThread(userId, parentThreadId) : null;
  if (kind === 'side' && !parent) return fail(res, 404, 'thread_not_found', '父会话不存在');
  const result = await pool.query(
    `SELECT t.id, t.title, t.connector_id, t.daemon_session_id, t.connector_sequence,
            t.model_id, t.permission_mode, t.kind, t.parent_thread_id, t.created_at, t.updated_at,
            EXISTS(
              SELECT 1 FROM agent_connector_runs r
              WHERE r.thread_id = t.id AND r.connector_id = t.connector_id
                AND r.user_id = t.user_id AND r.status = 'running'
            ) AS running
     FROM agent_threads t
     JOIN agent_connectors c ON c.id = t.connector_id AND c.user_id = t.user_id
     WHERE t.user_id = $1 AND t.mode = 'local' AND t.kind = $2
       AND t.parent_thread_id IS NOT DISTINCT FROM $3::integer
     ORDER BY t.updated_at DESC LIMIT 100`,
    [userId, kind, parent?.id ?? null]
  );
  return res.json(result.rows.map(mapLocalThread));
});

function threadRelay(method, capability) {
  return async (req, res) => {
    const userId = userIdOf(req);
    const thread = await ownedThread(userId, req.params.threadId);
    if (thread?.mode !== 'local' || !isSafeId(thread.daemon_session_id)) {
      return fail(res, 404, 'thread_not_found', '会话不存在');
    }
    const connector = await ownedConnector(userId, thread.connector_id);
    if (connector?.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
    if (!hub.isOnline(connector.id)) return fail(res, 409, 'connector_offline', '连接器当前离线');
    if (!hub.supportsCapability(connector.id, capability)) {
      return fail(res, 409, 'unsupported_capability', '连接器版本过旧，不支持此操作');
    }
    const params = { sessionId: thread.daemon_session_id };
    if (method.startsWith('files.')) {
      const path = method === 'files.write' ? req.body?.path : req.query.path ?? '';
      if (typeof path !== 'string' || (!path && method !== 'files.list') || path.includes('\0') || Buffer.byteLength(path) > 4096) {
        return fail(res, 400, 'invalid_path', '文件路径无效');
      }
      params.path = path;
      if (method === 'files.write') {
        const { contents, expectedRevision } = req.body;
        if (typeof contents !== 'string' || typeof expectedRevision !== 'string' || !expectedRevision || Buffer.byteLength(expectedRevision) > 64) {
          return fail(res, 400, 'invalid_request', '文件内容或版本无效');
        }
        params.contents = contents;
        params.expectedRevision = expectedRevision;
      }
    } else if (method !== 'processes.list') {
      if (!isSafeId(req.params.processId)) return fail(res, 400, 'invalid_process', '进程标识无效');
      params.processId = req.params.processId;
    }
    try {
      return res.json(await hub.request(connector.id, method, params));
    } catch (error) { return connectorErrorResponse(res, error); }
  };
}

// Stream image bytes from the remote workspace through the connector RPC so
// browser clients never have to reach the daemon's loopback HTTP server.
router.get('/threads/:threadId/files/image', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || thread.mode !== 'local' || !isSafeId(thread.daemon_session_id)) {
    return fail(res, 404, 'thread_not_found', '会话不存在');
  }
  const connector = await ownedConnector(userId, thread.connector_id);
  if (connector?.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  if (!hub.isOnline(connector.id)) return fail(res, 409, 'connector_offline', '连接器当前离线');
  if (!hub.supportsCapability(connector.id, 'files.binary')) {
    return fail(res, 409, 'unsupported_capability', '连接器版本过旧，请升级 Blora 后重试');
  }
  const imagePath = req.query.path;
  if (!isSafeImagePath(imagePath)) return fail(res, 400, 'invalid_path', '图片路径无效');
  try {
    const chunks = [];
    let mime = 'image/png';
    let expected = null;
    let offset = 0;
    for (let step = 0; step < 64; step++) {
      const part = await hub.request(connector.id, 'files.read_binary', {
        sessionId: thread.daemon_session_id,
        path: imagePath,
        offset,
      }, { timeoutMs: 20000 });
      if (part.offset !== offset || typeof part.data !== 'string') {
        return fail(res, 502, 'invalid_response', '读取远端图片失败');
      }
      const bytes = Buffer.from(part.data, 'base64');
      if (!bytes.length) return fail(res, 502, 'invalid_response', '读取远端图片失败');
      chunks.push(bytes);
      expected = Number(part.bytes);
      if (part.mime) mime = String(part.mime);
      offset += bytes.length;
      if (part.eof || offset >= expected) break;
      if (offset > 20 * 1024 * 1024) return fail(res, 413, 'image_too_large', '图片过大');
    }
    const body = Buffer.concat(chunks);
    if (!body.length || (expected !== null && body.length !== expected)) {
      return fail(res, 502, 'incomplete_image', '图片内容不完整');
    }
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (typeof res.send === 'function') return res.send(body);
    res.payload = body;
    return res;
  } catch (error) {
    return connectorErrorResponse(res, error);
  }
});

router.get('/threads/:threadId/files', requireAuth, threadRelay('files.list', 'files.read'));
router.get('/threads/:threadId/files/content', requireAuth, threadRelay('files.read', 'files.read'));
router.put('/threads/:threadId/files/content', requireAuth, threadRelay('files.write', 'files.write'));
router.get('/threads/:threadId/processes', requireAuth, threadRelay('processes.list', 'processes.read'));
router.get('/threads/:threadId/processes/:processId/output', requireAuth, threadRelay('processes.output', 'processes.read'));
router.post('/threads/:threadId/processes/:processId/kill', requireAuth, threadRelay('processes.kill', 'processes.kill'));

router.get('/threads/:threadId', requireAuth, async (req, res) => {
  const thread = await ownedThread(userIdOf(req), req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) {
    return fail(res, 404, 'thread_not_found', '会话不存在');
  }
  const connector = await ownedConnector(userIdOf(req), thread.connector_id);
  if (!connector) return fail(res, 404, 'thread_not_found', '会话不存在');
  let opened = null;
  if (hub.isOnline(connector.id)) {
    // The local TUI may have changed the session permission since CR last
    // stored it; the daemon setting is authoritative for the next run.
    // Keep both enrichment RPCs bounded and concurrent so a slow daemon
    // cannot block loading the persisted transcript indefinitely.
    const settle = task => task().catch(() => null);
    const [openResult] = await Promise.all([
      settle(() => hub.request(connector.id, 'sessions.open',
        { sessionId: thread.daemon_session_id }, { timeoutMs: 5000 })),
      settle(() => hub.importSessionHistory(connector.id, thread.id, {
        sessionId: thread.daemon_session_id,
        after: Number(thread.connector_sequence) || 0,
        maxPages: 10,
        timeoutMs: 8000,
      })),
    ]);
    opened = openResult;
    const remotePermission = connectorPermission(opened?.permissionMode);
    if (remotePermission && remotePermission !== (connectorPermission(thread.permission_mode) || 'auto')) {
      await pool.query('UPDATE agent_threads SET permission_mode = $1 WHERE id = $2', [remotePermission, thread.id]);
      thread.permission_mode = remotePermission;
    }
    // The daemon projection keeps the latest checklist even for sessions
    // whose plan events already sit below CR's import cursor.
    const remotePlan = opened?.plan;
    if (remotePlan && Array.isArray(remotePlan.steps) && remotePlan.steps.length) {
      const serialized = JSON.stringify(remotePlan);
      if (serialized !== JSON.stringify(thread.plan || null)) {
        await pool.query('UPDATE agent_threads SET plan = $1::jsonb WHERE id = $2', [serialized, thread.id]);
        thread.plan = remotePlan;
      }
    }
    hub.watchThread(connector.id, thread.id, thread.daemon_session_id).catch(() => {});
  }
  // The history import above may advance the thread cursor; return the fresh
  // value so the browser SSE resumes exactly after the returned messages.
  const cursor = await pool.query('SELECT connector_sequence, plan FROM agent_threads WHERE id = $1', [thread.id]);
  if (cursor.rows[0]) {
    thread.connector_sequence = cursor.rows[0].connector_sequence;
    // History import above may have stored the latest plan event.
    thread.plan = cursor.rows[0].plan;
  }
  const messages = await pool.query(
    `SELECT role, content, tool_calls, attachments, tool_call_id, tool_name, connector_sequence, created_at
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
    running: thread.running === true || run.rows[0]?.status === 'running',
    connector: { id: connector.id, name: connector.name, status: connector.status, online: hub.isOnline(connector.id) },
    messages: messages.rows.map(row => {
      let attachments = row.attachments;
      if (typeof attachments === 'string') {
        try { attachments = JSON.parse(attachments); } catch (_) { attachments = null; }
      }
      return {
        role: row.role,
        content: row.content || '',
        tool_calls: row.tool_calls || null,
        attachments: Array.isArray(attachments) ? attachments : null,
        tool_call_id: row.tool_call_id || null,
        tool_name: row.tool_name || null,
        connector_sequence: row.connector_sequence,
        created_at: row.created_at,
      };
    }),
    latestRun: run.rows[0] || null,
    agentMode: opened?.mode || null,
    workspace: opened?.workspace || null,
    workspaceId: opened?.workspaceId || null,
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
    const result = await hub.request(connector.id, 'sessions.list', {}, { timeoutMs: 10000 });
    if (!Array.isArray(result?.sessions)) return fail(res, 502, 'invalid_connector_response', '连接器返回无效会话列表');
    const side = await pool.query(
      `SELECT daemon_session_id FROM agent_threads WHERE connector_id = $1 AND user_id = $2 AND kind = 'side'`,
      [connector.id, userIdOf(req)]
    );
    const hidden = new Set(side.rows.map(row => row.daemon_session_id));
    return res.json({ ...result, sessions: result.sessions.filter(session => !hidden.has(session.sessionId)) });
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.get('/:id/daemon', requireAuth, async (req, res) => {
  const connector = await ownedConnector(userIdOf(req), req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  if (!hub.supportsCapability(connector.id, 'daemon.status')) {
    return fail(res, 409, 'unsupported_capability', '连接器版本过旧，不支持读取 daemon 状态');
  }
  try {
    const result = await hub.request(connector.id, 'daemon.status', {});
    return res.json(result);
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/:id/sessions/bind', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const connector = await ownedConnector(userId, req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
  if (!isSafeId(sessionId)) return fail(res, 400, 'invalid_session', '会话标识无效');
  let opened;
  try {
    opened = await hub.request(connector.id, 'sessions.open', { sessionId });
  } catch (error) { return connectorErrorResponse(res, error); }
  if (!opened?.sessionId) return fail(res, 502, 'invalid_connector_response', '连接器返回无效会话');
  const existing = await pool.query(
    `SELECT id, title, connector_id, daemon_session_id, connector_sequence, model_id, permission_mode, kind, parent_thread_id, created_at, updated_at
     FROM agent_threads WHERE connector_id = $1 AND daemon_session_id = $2 AND user_id = $3 AND mode = 'local'`,
    [connector.id, sessionId, userId]
  );
  let thread = existing.rows[0];
  if (thread?.kind === 'side') return fail(res, 409, 'session_already_bound', '该本机会话已绑定侧聊');
  let created = false;
  if (!thread) {
    thread = (await pool.query(
      `INSERT INTO agent_threads (user_id, mode, title, model_id, connector_id, daemon_session_id, connector_sequence, permission_mode)
       VALUES ($1, 'local', $2, '', $3, $4, 0, $5)
       RETURNING id, title, connector_id, daemon_session_id, connector_sequence, model_id, permission_mode, kind, parent_thread_id, created_at, updated_at`,
      [userId, String(opened.title || '本机会话').slice(0, 200), connector.id, sessionId,
        effectiveConnectorPermission(opened.permissionMode)]
    )).rows[0];
    created = true;
  }
  try {
    await hub.importSessionHistory(connector.id, thread.id, { sessionId, after: 0, maxPages: 20 });
  } catch (_) {}
  const fresh = await pool.query(
    `SELECT id, title, connector_id, daemon_session_id, connector_sequence, model_id, permission_mode, kind, parent_thread_id, created_at, updated_at
     FROM agent_threads WHERE id = $1`, [thread.id]
  );
  return res.status(created ? 201 : 200).json({
    ...mapLocalThread(fresh.rows[0] || thread),
    connector: { id: connector.id, name: connector.name },
  });
});

router.get('/:id/workspaces/browse', requireAuth, async (req, res) => {
  const connector = await ownedConnector(userIdOf(req), req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  const path = typeof req.query?.path === 'string' ? req.query.path.trim() : '';
  if (Buffer.byteLength(path, 'utf8') > 4096) return fail(res, 400, 'invalid_path', '项目路径无效');
  try {
    return res.json(await hub.request(connector.id, 'workspaces.browse', path ? { path } : {}));
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.get('/:id/workspaces', requireAuth, async (req, res) => {
  const connector = await ownedConnector(userIdOf(req), req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  try {
    return res.json(await hub.request(connector.id, 'workspaces.list', {}));
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/:id/workspaces', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-workspace', 30, 60_000)) return;
  const connector = await ownedConnector(userId, req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  const path = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
  if (!path || Buffer.byteLength(path, 'utf8') > 4096) return fail(res, 400, 'invalid_path', '项目路径无效');
  try {
    return res.json(await hub.request(connector.id, 'workspaces.add', { path }));
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/:id/sessions', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const connector = await ownedConnector(userId, req.params.id);
  if (!connector || connector.status !== 'active') return fail(res, 404, 'connector_not_found', '连接器不存在');
  const title = req.body?.title == null || req.body.title === '' ? undefined : String(req.body.title).trim();
  if (title !== undefined && (!title || Buffer.byteLength(title, 'utf8') > 256)) return fail(res, 400, 'invalid_title', '会话标题无效');
  const workspaceId = req.body?.workspaceId == null || req.body.workspaceId === '' ? undefined : String(req.body.workspaceId).trim();
  if (workspaceId !== undefined && (!isSafeId(workspaceId) || workspaceId.length > 128)) {
    return fail(res, 400, 'invalid_workspace', '项目标识无效');
  }
  const mode = req.body?.mode == null || req.body.mode === '' ? undefined : String(req.body.mode);
  if (mode !== undefined && !['code', 'work', 'agent'].includes(mode)) return fail(res, 400, 'invalid_mode', '模式无效');
  const { kind = 'main', parentThreadId } = req.body || {};
  if (!['main', 'side'].includes(kind) || (kind === 'side') !== (parentThreadId != null)) {
    return fail(res, 400, 'invalid_kind', '会话类型或父会话无效');
  }
  const parent = kind === 'side' ? await mainThread(userId, parentThreadId) : null;
  if (kind === 'side' && parent?.connector_id !== connector.id) return fail(res, 404, 'thread_not_found', '父会话不存在');
  let daemon;
  try {
    if (parent) {
      if (!workspaceId || mode !== 'code') return fail(res, 400, 'invalid_request', '侧聊需要指定工作区和代码模式');
      const opened = await hub.request(connector.id, 'sessions.open', { sessionId: parent.daemon_session_id });
      if (opened?.sessionId !== parent.daemon_session_id || opened.workspaceId !== workspaceId) {
        return fail(res, 409, 'workspace_mismatch', '侧聊必须使用父会话的工作区');
      }
    }
    const params = {};
    if (title) params.title = title;
    if (workspaceId) params.workspaceId = workspaceId;
    if (mode) params.mode = mode;
    daemon = await hub.request(connector.id, 'sessions.create', params);
  } catch (error) { return connectorErrorResponse(res, error); }
  if (!isSafeId(daemon?.sessionId) || (parent && daemon.workspaceId !== workspaceId)) return fail(res, 502, 'invalid_connector_response', '连接器返回无效会话');
  const client = await pool.connect();
  let thread;
  try {
    await client.query('BEGIN');
    const existing = await client.query(`SELECT id FROM agent_threads WHERE connector_id = $1 AND daemon_session_id = $2 AND user_id = $3`, [connector.id, daemon.sessionId, userId]);
    if (existing.rows[0]) {
      await client.query('ROLLBACK');
      const threadId = existing.rows[0].id;
      const existingThread = await pool.query(
        `SELECT id, title, connector_id, daemon_session_id, connector_sequence, model_id, permission_mode, kind, parent_thread_id, created_at, updated_at
         FROM agent_threads WHERE id = $1 AND user_id = $2 AND connector_id = $3 AND mode = 'local'`,
        [threadId, userId, connector.id]
      );
      if (existingThread.rows[0]?.kind !== kind || existingThread.rows[0].parent_thread_id !== (parent?.id ?? null)) return fail(res, 409, 'session_already_bound', '该本机会话已绑定');
      return res.json({ ...mapLocalThread(existingThread.rows[0]), connector: { id: connector.id, name: connector.name },
        agentMode: daemon.mode || null, workspace: daemon.workspace || null, workspaceId: daemon.workspaceId || null });
    }
    thread = await client.query(
      `INSERT INTO agent_threads (user_id, mode, title, model_id, connector_id, daemon_session_id, connector_sequence, kind, parent_thread_id)
       VALUES ($1, 'local', $2, '', $3, $4, 0, $5, $6) RETURNING id, title, connector_id, daemon_session_id, connector_sequence, model_id, permission_mode, kind, parent_thread_id, created_at, updated_at`,
      [userId, String(daemon.title || title || '本机会话').slice(0, 200), connector.id, daemon.sessionId, kind, parent?.id ?? null]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  return res.status(201).json({ ...mapLocalThread(thread.rows[0]), connector: { id: connector.id, name: connector.name },
    agentMode: daemon.mode || null, workspace: daemon.workspace || null, workspaceId: daemon.workspaceId || null });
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
  const recap = req.body?.recap;
  if (recap !== undefined && typeof recap !== 'boolean') return fail(res, 400, 'invalid_recap', '复核开关必须是布尔值');
  if (recap !== undefined && !hub.supportsCapability(thread.connector_id, 'runs.recap')) {
    return fail(res, 409, 'unsupported_capability', '当前连接器不支持单次复核设置，请更新 Blora Agent');
  }
  const rawAttachments = req.body?.attachments;
  if (rawAttachments !== undefined && !Array.isArray(rawAttachments)) {
    return fail(res, 400, 'invalid_attachments', '附件列表格式无效');
  }
  if (Array.isArray(rawAttachments) && rawAttachments.length > 10) {
    return fail(res, 400, 'too_many_attachments', '一次最多发送 10 个附件');
  }
  const attachments = [];
  for (const raw of Array.isArray(rawAttachments) ? rawAttachments : []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(res, 400, 'invalid_attachment', '附件信息无效');
    const id = typeof raw.id === 'string' ? raw.id : '';
    const kind = typeof raw.kind === 'string' ? raw.kind : '';
    const mime = typeof raw.mime === 'string' ? raw.mime : '';
    const path = typeof raw.path === 'string' ? raw.path : '';
    const digest = typeof raw.sha256 === 'string' ? raw.sha256 : '';
    const bytes = Number(raw.bytes);
    const prefix = `.blora/attachments/${thread.daemon_session_id}/`;
    if (!['image', 'file', 'audio', 'video'].includes(kind) || !mime || mime.length > 128
      || !path.startsWith(prefix) || path.length > 512 || path.includes('..')
      || !/^[a-f0-9]{64}$/.test(digest) || id !== `att_${digest}`
      || !Number.isInteger(bytes) || bytes < 1 || bytes > 20 * 1024 * 1024
      || (raw.name != null && (typeof raw.name !== 'string' || raw.name.length > 255))) {
      return fail(res, 400, 'invalid_attachment', '附件标识无效');
    }
    const attachment = { id, kind, mime, name: raw.name || '', path, sha256: digest, bytes };
    if (Number.isInteger(raw.width) && raw.width > 0) attachment.width = raw.width;
    if (Number.isInteger(raw.height) && raw.height > 0) attachment.height = raw.height;
    attachments.push(attachment);
  }
  if (attachments.length && !hub.supportsCapability(thread.connector_id, 'runs.attachments')) {
    return fail(res, 409, 'unsupported_capability', '连接器版本过旧，不支持发送图片附件，请更新本机 Blora Agent');
  }
  const model = connectorModel(req.body?.model);
  if (model === null) return fail(res, 400, 'invalid_model', '模型标识无效');
  const permission = connectorPermission(req.body?.permission ?? req.body?.permission_mode);
  if (permission === null) return fail(res, 400, 'invalid_permission', '运行权限无效');
  const effectivePermission = permission || effectiveConnectorPermission(thread.permission_mode);
  // 新版 daemon 要求 bypass 权限每次运行都带显式确认（44c23b4 收紧一次性授权）。
  const confirmed = req.body?.confirmed === true;
  if (effectivePermission === 'bypassPermissions' && !confirmed) {
    return fail(res, 400, 'confirmation_required', '全自动权限需要每次运行前确认');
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
  const digest = sha256(attachments.length ? JSON.stringify({ prompt, attachments }) : prompt);
  const attachmentMeta = attachments.map(item => ({
    id: item.id,
    kind: item.kind,
    filename: item.name || '',
    mime: item.mime,
    byte_size: item.bytes,
    ...(item.width ? { width: item.width } : {}),
    ...(item.height ? { height: item.height } : {}),
  }));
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
        await client.query(`INSERT INTO agent_messages (thread_id, role, content, attachments) VALUES ($1, 'user', $2, $3::jsonb)`,
          [thread.id, prompt, attachmentMeta.length ? JSON.stringify(attachmentMeta) : null]);
        await client.query(`UPDATE agent_threads SET updated_at = now() WHERE id = $1`, [thread.id]);
      }
    }
    // Remember the model selected in the CR console as this local thread's
    // binding; it is forwarded on every run so the connector stays in sync.
    if (model) {
      await client.query(`UPDATE agent_threads SET model_id = $1 WHERE id = $2`, [model, thread.id]);
    }
    if (permission) {
      await client.query(`UPDATE agent_threads SET permission_mode = $1 WHERE id = $2`, [permission, thread.id]);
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
      ...(model ? { model } : {}),
      ...(recap !== undefined ? { recap } : {}),
      ...(attachments.length ? { attachments } : {}),
      permission: effectivePermission,
      ...(confirmed ? { confirmed: true } : {}),
    });
    if (!['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(result?.status)) throw Object.assign(new Error('连接器返回无效运行状态'), { status: 502 });
    const updated = await pool.query(`UPDATE agent_connector_runs
      SET run_id = COALESCE($1, run_id),
          status = CASE WHEN status = 'running' THEN $2::VARCHAR ELSE status END,
          last_sequence = GREATEST(last_sequence, $3), updated_at = now()
      WHERE id = $4 RETURNING status, run_id, last_sequence`,
    [isSafeId(result.runId) ? result.runId : null, result.status,
      Number.isSafeInteger(result.lastSequence) ? result.lastSequence : 0, run.id]);
    if (updated.rows[0].status === 'running') {
      // Keep a server-side subscription so the run keeps being persisted and
      // notifies completion even after the browser tab is closed.
      hub.watchRun(thread.connector_id, thread.id, thread.daemon_session_id,
        updated.rows[0].run_id || (isSafeId(result.runId) ? result.runId : null)).catch(() => {});
    }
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
  const requestedPermission = connectorPermission(req.body?.permission ?? req.body?.permission_mode);
  if (requestedPermission === null) return fail(res, 400, 'invalid_permission', '运行权限无效');
  const storedPermission = effectiveConnectorPermission(thread.permission_mode);
  const effectivePermission = requestedPermission || storedPermission;
  const confirmed = req.body?.confirmed === true;
  if (effectivePermission === 'bypassPermissions' && !confirmed) {
    return fail(res, 400, 'confirmation_required', '全自动权限需要每次运行前确认');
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
      ...(thread.model_id ? { model: thread.model_id } : {}),
      permission: effectivePermission,
      ...(confirmed ? { confirmed: true } : {}),
    });
    if (effectivePermission !== storedPermission) {
      await pool.query('UPDATE agent_threads SET permission_mode = $1 WHERE id = $2', [effectivePermission, thread.id]);
    }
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
    if (updated.rows[0].status === 'running') {
      // Keep a server-side subscription so the run keeps being persisted and
      // notifies completion even after the browser tab is closed.
      hub.watchRun(thread.connector_id, thread.id, thread.daemon_session_id,
        updated.rows[0].run_id || (isSafeId(result.runId) ? result.runId : null)).catch(() => {});
    }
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
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  // Proxies may buffer small SSE responses until the stream closes. A retry
  // hint plus a padding comment forces the first bytes out; clients ignore the
  // comment and only see the subsequent data frames.
  res.socket?.setNoDelay?.(true);
  res.write(`retry: 3000\n:${' '.repeat(2048)}\n\n`);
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
  // Keep a TTL subscription on the server as well so closing the browser does
  // not lose approvals/completion for a session still used by the TUI.
  hub.watchThread(thread.connector_id, thread.id, thread.daemon_session_id).catch(() => {});
  try {
    // Subscribe at session level so runs started from the local TUI are
    // mirrored live, not just runs started from this CR page.
    const subscribed = await hub.request(thread.connector_id, 'events.subscribe', {
      sessionId: thread.daemon_session_id,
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
  const runId = req.query.runId || undefined;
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
  if (run.rows[0] && TERMINAL_RUN_STATUSES.has(run.rows[0].status)) return fail(res, 409, 'run_not_active', '运行已结束');
  try {
    // TUI-origin runs are not in the CR ledger; the connector validates the
    // request id and confirms cancellation either way.
    const result = await hub.request(thread.connector_id, 'runs.cancel', { sessionId: thread.daemon_session_id, requestId: req.params.requestId });
    if (result?.cancelled !== true) throw Object.assign(new Error('连接器未确认取消'), { status: 502 });
    if (run.rows[0]) {
      await pool.query(`UPDATE agent_connector_runs SET status = 'cancelled', run_id = COALESCE($1, run_id), updated_at = now() WHERE id = $2`, [isSafeId(result.runId) ? result.runId : null, run.rows[0].id]);
    }
    hub.publish(thread.id, { kind: 'run.status', threadId: thread.id, requestId: req.params.requestId,
      status: 'cancelled', runId: result.runId || run.rows[0]?.run_id || null, external: !run.rows[0] });
    return res.json(result);
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/threads/:threadId/mode', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-mode', 60, 60_000)) return;
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) return fail(res, 404, 'thread_not_found', '会话不存在');
  const mode = typeof req.body?.mode === 'string' ? req.body.mode : '';
  if (!['code', 'work', 'agent'].includes(mode)) return fail(res, 400, 'invalid_mode', '模式无效');
  try {
    return res.json(await hub.request(thread.connector_id, 'sessions.mode', {
      sessionId: thread.daemon_session_id,
      mode,
    }));
  } catch (error) { return connectorErrorResponse(res, error); }
});

// 运行中发送：经会话收件箱排队（steer 注入当前任务 / follow_up 任务后独立执行）。
router.post('/threads/:threadId/inputs', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-input', 60, 60_000)) return;
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) return fail(res, 404, 'thread_not_found', '会话不存在');
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || Buffer.byteLength(text, 'utf8') > 256 * 1024) return fail(res, 400, 'invalid_request', '消息无效');
  const mode = req.body?.mode === 'follow_up' ? 'follow_up' : 'steer';
  const clientMessageId = typeof req.body?.clientMessageId === 'string' && isSafeId(req.body.clientMessageId)
    ? req.body.clientMessageId : `cr-${randomUUID()}`;
  const connector = await ownedConnector(userId, thread.connector_id);
  if (!connector || connector.status !== 'active') return fail(res, 409, 'connector_offline', '连接器不可用');
  if (!hub.isOnline(connector.id)) return fail(res, 409, 'connector_offline', '连接器当前离线');
  try {
    const result = await hub.request(connector.id, 'inputs.submit', {
      sessionId: thread.daemon_session_id,
      mode,
      text,
      clientMessageId,
    });
    return res.json({ id: result?.id ?? null, mode: result?.mode || mode, status: result?.status || 'pending', clientMessageId });
  } catch (error) {
    if (error?.code === 'unsupported_capability') {
      return fail(res, 409, 'unsupported_capability', '当前连接器版本过旧，不支持运行中排队，请升级本机 Blora');
    }
    return connectorErrorResponse(res, error);
  }
});

router.get('/threads/:threadId/inputs', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) return fail(res, 404, 'thread_not_found', '会话不存在');
  const connector = await ownedConnector(userId, thread.connector_id);
  if (!connector || connector.status !== 'active' || !hub.isOnline(connector.id)) {
    return res.json({ inputs: [] });
  }
  try {
    const result = await hub.request(connector.id, 'inputs.list', { sessionId: thread.daemon_session_id });
    return res.json({ inputs: Array.isArray(result?.inputs) ? result.inputs : [] });
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/threads/:threadId/permission', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-permission', 60, 60_000)) return;
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) return fail(res, 404, 'thread_not_found', '会话不存在');
  const permission = connectorPermission(req.body?.permission ?? req.body?.permission_mode);
  if (!permission) return fail(res, 400, 'invalid_permission', '运行权限无效');
  if (permission === 'bypassPermissions' && req.body?.confirmed !== true) {
    return fail(res, 400, 'confirmation_required', '全自动权限需要明确确认');
  }
  const connector = await ownedConnector(userId, thread.connector_id);
  if (!connector || connector.status !== 'active') return fail(res, 409, 'connector_offline', '连接器不可用');
  try {
    const result = await hub.request(connector.id, 'sessions.permission', {
      sessionId: thread.daemon_session_id,
      permission,
      ...(permission === 'bypassPermissions' ? { confirmed: true } : {}),
    });
    await pool.query('UPDATE agent_threads SET permission_mode = $1, updated_at = now() WHERE id = $2', [permission, thread.id]);
    hub.publish(thread.id, { kind: 'permission.changed', threadId: thread.id,
      permissionMode: permission, source: 'cr' });
    const saved = connectorPermission(result?.permissionMode) || permission;
    return res.json({ permissionMode: saved });
  } catch (error) { return connectorErrorResponse(res, error); }
});

router.post('/threads/:threadId/pending/:id/approval', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'connector-approval', 60, 60_000)) return;
  const thread = await ownedThread(userId, req.params.threadId);
  if (!thread || !thread.connector_id || !thread.daemon_session_id) return fail(res, 404, 'thread_not_found', '会话不存在');
  if (typeof req.body?.allow !== 'boolean' || !isSafeId(req.body?.runId) || !isSafeId(req.params.id)) return fail(res, 400, 'invalid_request', '审批参数无效');
  // TUI-origin runs have no CR ledger row. The connector is authoritative for
  // whether this approval still belongs to an active run, so resolve directly.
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
  const run = explicitRunId
    ? runs.rows.find(item => item.run_id === explicitRunId)
    : runs.rows[0];
  if (!run && !explicitRunId) {
    return fail(res, 409, 'approval_expired', '提问已过期或运行不匹配');
  }
  try {
    return res.json(await hub.request(thread.connector_id, 'input.answer', {
      sessionId: thread.daemon_session_id,
      runId: run?.run_id || explicitRunId,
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

registerTerminals(router, { hub, requireAuth, ownedThread, ownedConnector, rateLimit, fail });

module.exports = router;
