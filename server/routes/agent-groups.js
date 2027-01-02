'use strict';

// Blora Agent 群聊（第一期：云端群聊；第二期：连接器 Agent 群聊）
// 群、成员、邀请码、消息、运行取消、SSE 实时事件。
// 所有接口仅限浏览器会话登录（API Key 不可访问，见 constants/route-access.js）。

const crypto = require('node:crypto');
const express = require('express');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { requireAuth } = require('../middleware/auth');
const { bus } = require('../utils/agent-group-bus');
const { CLOUD_AGENT, resolveGroupTrigger, displayNameForUser, normalizeMentionKey } = require('../utils/agent-group-logic');
const { enqueueGroup, abortActiveRun } = require('../utils/agent-group-runner');
const { hub } = require('../utils/agent-connector-hub');
const { isSafeId } = require('../utils/agent-connector-protocol');
const {
  ensureGroupBridge, detachThreadBridge, cancelConnectorGroupRun,
  listGroupApprovals, canResolveApproval, loadAgentRuntime, agentRuntimeProblem
} = require('../utils/agent-group-connector');
const { canConsumePoints } = require('../utils/points-deduct');
const { resolveAuthorizedModelConfig } = require('../utils/resolved-model-access');

const router = express.Router();

const MAX_MEMBERS = 100;
const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_SYSTEM_PROMPT_CHARS = 4000;
const DEFAULT_INVITE_HOURS = 24;
const MAX_INVITE_HOURS = 168;
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function userIdOf(req) {
  return Number(req.authUser?.id || req.session?.user?.id || 0);
}

function fail(res, status, code, message) {
  return res.status(status).json({ error: message, code });
}

const wrap = handler => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    Logger.error(`[Blora Agent 群聊] ${req.method} ${req.originalUrl}: ${error.message}`);
    if (!res.headersSent) fail(res, 500, 'internal_error', '服务器错误');
    else if (!res.writableEnded) res.end();
  }
};

// ---- 进程内限流（与连接器路由的 consumeRateLimit 同一思路） ----
const buckets = new Map();
function consumeRateLimit(key, limit, windowMs) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (buckets.size > 10_000) {
    for (const [bucketKey, value] of buckets) if (value.resetAt <= now) buckets.delete(bucketKey);
  }
  return {
    allowed: bucket.count <= limit,
    retryAfterMs: Math.max(1, bucket.resetAt - now)
  };
}

function rateLimit(req, res, scope, limit, windowMs) {
  const result = consumeRateLimit(`${scope}:${userIdOf(req) || req.ip}`, limit, windowMs);
  if (result.allowed) return true;
  res.setHeader('Retry-After', Math.ceil(result.retryAfterMs / 1000));
  fail(res, 429, 'rate_limited', '请求过于频繁，请稍后再试');
  return false;
}

// ---- 输入校验 ----
function cleanGroupName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || [...name].length > 100 || /[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

function validMessageText(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) return null;
  if (text.includes('\0')) return null;
  return text;
}

function normalizeClientMessageId(value) {
  if (value == null) return `g-${crypto.randomUUID()}`;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(value)) return null;
  return value;
}

function cleanModelId(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || Buffer.byteLength(id, 'utf8') > 200 || /[\u0000-\u001f\u007f]/.test(id)) return null;
  return id;
}

// ---- 邀请码 ----
function generateInviteCode() {
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (let index = 0; index < bytes.length; index += 1) raw += INVITE_ALPHABET[bytes[index] % INVITE_ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function normalizeInviteCode(value) {
  if (typeof value !== 'string') return '';
  const compact = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (compact.length !== 12) return '';
  return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// ---- 数据库助手 ----
async function membership(groupId, userId, db = pool) {
  const id = Number(groupId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const result = await db.query(
    `SELECT g.id, g.owner_id, g.name, g.trigger_mode, g.default_model_id, g.system_prompt,
            g.created_at, g.updated_at,
            m.role, m.joined_at, m.last_read_message_id
     FROM agent_groups g
     JOIN agent_group_members m ON m.group_id = g.id AND m.user_id = $2
     WHERE g.id = $1`,
    [id, userId]
  );
  return result.rows[0] || null;
}

function mapGroup(row) {
  return {
    id: Number(row.id),
    name: row.name,
    ownerId: Number(row.owner_id),
    triggerMode: row.trigger_mode,
    defaultModelId: row.default_model_id || '',
    systemPrompt: row.system_prompt || '',
    role: row.role || 'member',
    lastReadMessageId: Number(row.last_read_message_id || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapMessage(row) {
  return {
    id: Number(row.id),
    groupId: Number(row.group_id),
    senderType: row.sender_type,
    senderUserId: row.sender_user_id != null ? Number(row.sender_user_id) : null,
    senderName: row.sender_name || null,
    content: row.content || '',
    reasoning: row.reasoning || null,
    replyToMessageId: row.reply_to_message_id != null ? Number(row.reply_to_message_id) : null,
    agentId: row.agent_id != null ? Number(row.agent_id) : null,
    modelId: row.model_id || null,
    status: row.status || 'complete',
    error: row.error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapMember(row) {
  return {
    userId: Number(row.user_id),
    role: row.role,
    username: row.username || '',
    name: displayNameForUser({ id: row.user_id, username: row.username, display_name: row.display_name }),
    joinedAt: row.joined_at
  };
}

function mapRun(row) {
  return {
    id: Number(row.id),
    status: row.status,
    triggerMessageId: row.trigger_message_id != null ? Number(row.trigger_message_id) : null,
    assistantMessageId: row.assistant_message_id != null ? Number(row.assistant_message_id) : null,
    userId: Number(row.user_id),
    modelId: row.model_id || '',
    requestId: row.request_id,
    agentId: row.agent_id != null ? Number(row.agent_id) : null
  };
}

function mapAgent(row) {
  const kind = row.kind;
  const connectorId = row.connector_id || null;
  let online = true;
  if (kind === 'connector') {
    online = Boolean(connectorId) && hub.isOnline(connectorId);
  }
  return {
    id: Number(row.id),
    groupId: Number(row.group_id),
    kind,
    ownerUserId: Number(row.owner_user_id),
    ownerName: row.owner_name || '',
    connectorId,
    threadId: row.thread_id != null ? Number(row.thread_id) : null,
    displayName: row.display_name,
    mentionKey: row.mention_key,
    isDefault: row.is_default === true,
    approvalPolicy: row.approval_policy || 'owner',
    status: row.status || 'active',
    online,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function cleanDisplayName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || [...name].length > 60 || /[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

function cleanMentionKey(value) {
  if (typeof value !== 'string') return '';
  const key = normalizeMentionKey(value);
  if (!key || [...key].length > 60 || !/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(key)) return '';
  return key;
}

const AGENT_SELECT = `
  SELECT a.id, a.group_id, a.kind, a.owner_user_id, a.connector_id, a.thread_id,
         a.display_name, a.mention_key, a.is_default, a.approval_policy, a.status,
         a.created_at, a.updated_at,
         COALESCE(NULLIF(u.display_name, ''), u.username) AS owner_name
  FROM agent_group_agents a
  LEFT JOIN users u ON u.id = a.owner_user_id`;

async function loadActiveAgents(groupId, db = pool) {
  const result = await db.query(
    `${AGENT_SELECT}
     WHERE a.group_id = $1 AND a.status = 'active'
     ORDER BY (a.kind = 'cloud') DESC, a.created_at ASC, a.id ASC`,
    [Number(groupId)]
  );
  return result.rows;
}

const MESSAGE_SELECT = `
  SELECT m.id, m.group_id, m.sender_type, m.sender_user_id, m.content, m.reasoning,
         m.reply_to_message_id, m.model_id, m.status, m.error, m.created_at, m.updated_at, m.agent_id,
         COALESCE(NULLIF(u.display_name, ''), u.username) AS sender_name
  FROM agent_group_messages m
  LEFT JOIN users u ON u.id = m.sender_user_id`;

async function findIdempotentMessage(groupId, clientMessageId) {
  const existing = await pool.query(
    `${MESSAGE_SELECT}
     WHERE m.group_id = $1 AND m.client_message_id = $2 LIMIT 1`,
    [groupId, clientMessageId]
  );
  if (!existing.rows[0]) return null;
  const runResult = await pool.query(
    `SELECT id, status, trigger_message_id, assistant_message_id, user_id, model_id, request_id, agent_id
     FROM agent_group_runs WHERE group_id = $1 AND trigger_message_id = $2 ORDER BY id LIMIT 1`,
    [groupId, existing.rows[0].id]
  );
  return {
    message: mapMessage(existing.rows[0]),
    run: runResult.rows[0] ? mapRun(runResult.rows[0]) : null
  };
}

async function resolveGroupModel(userId, modelId) {
  const config = await resolveAuthorizedModelConfig(pool, userId, modelId, { allowUpstream: true });
  if (!config) return { error: [403, 'invalid_model', '当前模型不存在或你无权使用'] };
  if ((config.output_kind || 'chat') === 'image') return { error: [400, 'invalid_model', '请选择对话模型'] };
  return { config };
}

// ============ 邀请码入口（须在 /:id 路由之前） ============

router.get('/invites/:code', requireAuth, wrap(async (req, res) => {
  if (!rateLimit(req, res, 'agent-group-invite-preview', 60, 5 * 60_000)) return;
  const code = normalizeInviteCode(req.params.code);
  if (!code) return fail(res, 404, 'invite_not_found', '邀请码无效或已过期');
  const result = await pool.query(
    `SELECT i.id, i.group_id, i.expires_at, g.name,
            (SELECT COUNT(*)::int FROM agent_group_members m WHERE m.group_id = g.id) AS member_count
     FROM agent_group_invites i JOIN agent_groups g ON g.id = i.group_id
     WHERE i.code_hash = $1 AND i.revoked_at IS NULL AND i.used_at IS NULL AND i.expires_at > now()
     LIMIT 1`,
    [sha256(code)]
  );
  const invite = result.rows[0];
  if (!invite) return fail(res, 404, 'invite_not_found', '邀请码无效或已过期');
  return res.json({
    groupId: Number(invite.group_id),
    name: invite.name,
    memberCount: Number(invite.member_count || 0),
    expiresAt: invite.expires_at
  });
}));

router.post('/join', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'agent-group-join', 10, 5 * 60_000)) return;
  const code = normalizeInviteCode(req.body?.code);
  if (!code) return fail(res, 400, 'invalid_invite', '邀请码无效或已过期');
  const codeHash = sha256(code);

  const inviteResult = await pool.query(
    `SELECT i.id, i.group_id, i.expires_at, i.revoked_at, i.used_at
     FROM agent_group_invites i WHERE i.code_hash = $1 LIMIT 1`,
    [codeHash]
  );
  const invite = inviteResult.rows[0];
  const active = invite && !invite.revoked_at && !invite.used_at && new Date(invite.expires_at).getTime() > Date.now();
  if (!active) return fail(res, 400, 'invalid_invite', '邀请码无效或已过期');

  const existing = await membership(invite.group_id, userId);
  if (existing) return res.json({ groupId: Number(invite.group_id), alreadyMember: true });

  const client = await pool.connect();
  let joined = false;
  try {
    await client.query('BEGIN');
    const consumed = await client.query(
      `UPDATE agent_group_invites SET used_by = $1, used_at = now()
       WHERE id = $2 AND revoked_at IS NULL AND used_at IS NULL AND expires_at > now()
       RETURNING group_id`,
      [userId, invite.id]
    );
    if (!consumed.rows[0]) {
      await client.query('ROLLBACK');
      return fail(res, 400, 'invalid_invite', '邀请码无效或已过期');
    }
    const count = await client.query(`SELECT COUNT(*)::int AS total FROM agent_group_members WHERE group_id = $1`, [invite.group_id]);
    if (Number(count.rows[0]?.total || 0) >= MAX_MEMBERS) {
      await client.query('ROLLBACK');
      return fail(res, 400, 'group_full', '群成员已达上限');
    }
    const inserted = await client.query(
      `INSERT INTO agent_group_members (group_id, user_id, role) VALUES ($1, $2, 'member')
       ON CONFLICT (group_id, user_id) DO NOTHING RETURNING group_id`,
      [invite.group_id, userId]
    );
    joined = Boolean(inserted.rows[0]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  if (joined) {
    const userResult = await pool.query(`SELECT id, username, display_name FROM users WHERE id = $1`, [userId]);
    bus.publish(invite.group_id, {
      kind: 'membership.changed',
      groupId: Number(invite.group_id),
      action: 'added',
      userId,
      member: userResult.rows[0] ? mapMember({ user_id: userId, role: 'member', username: userResult.rows[0].username, display_name: userResult.rows[0].display_name }) : null
    });
  }
  return res.json({ groupId: Number(invite.group_id), alreadyMember: !joined });
}));

// ============ 群列表与创建 ============

router.get('/', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const result = await pool.query(
    `SELECT g.id, g.owner_id, g.name, g.trigger_mode, g.default_model_id, g.system_prompt,
            g.created_at, g.updated_at, m.role, m.last_read_message_id,
            (SELECT COUNT(*)::int FROM agent_group_members mm WHERE mm.group_id = g.id) AS member_count,
            (SELECT COUNT(*)::int FROM agent_group_messages msg
              WHERE msg.group_id = g.id AND msg.id > m.last_read_message_id
                AND msg.sender_type = 'user' AND msg.sender_user_id IS DISTINCT FROM $1
                AND msg.status = 'complete') AS unread_count,
            (SELECT json_build_object(
                      'id', msg.id, 'senderType', msg.sender_type, 'senderUserId', msg.sender_user_id,
                      'content', LEFT(msg.content, 200), 'status', msg.status)
               FROM agent_group_messages msg
              WHERE msg.group_id = g.id AND msg.status <> 'streaming'
              ORDER BY msg.id DESC LIMIT 1) AS last_message,
            EXISTS (SELECT 1 FROM agent_group_runs r
                     WHERE r.group_id = g.id AND r.status IN ('queued', 'running')) AS busy,
            COALESCE((SELECT MAX(msg.created_at) FROM agent_group_messages msg WHERE msg.group_id = g.id), g.created_at) AS activity_at
     FROM agent_groups g
     JOIN agent_group_members m ON m.group_id = g.id AND m.user_id = $1
     ORDER BY activity_at DESC
     LIMIT 100`,
    [userId]
  );
  res.json(result.rows.map(row => ({
    ...mapGroup(row),
    memberCount: Number(row.member_count || 0),
    unreadCount: Number(row.unread_count || 0),
    busy: row.busy === true,
    lastMessage: row.last_message || null,
    activityAt: row.activity_at
  })));
}));

router.post('/', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  if (!rateLimit(req, res, 'agent-group-create', 10, 60 * 60_000)) return;
  const name = cleanGroupName(req.body?.name);
  if (!name) return fail(res, 400, 'invalid_name', '群聊名称不能为空且不超过 100 字');
  const client = await pool.connect();
  let group;
  try {
    await client.query('BEGIN');
    const created = await client.query(
      `INSERT INTO agent_groups (owner_id, name) VALUES ($1, $2)
       RETURNING id, owner_id, name, trigger_mode, default_model_id, system_prompt, created_at, updated_at`,
      [userId, name]
    );
    group = created.rows[0];
    await client.query(
      `INSERT INTO agent_group_members (group_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [group.id, userId]
    );
    await client.query(
      `INSERT INTO agent_group_agents (group_id, kind, owner_user_id, display_name, mention_key, is_default, approval_policy)
       VALUES ($1, 'cloud', $2, 'Blora', 'blora', TRUE, 'owner')`,
      [group.id, userId]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  res.status(201).json({ group: mapGroup({ ...group, role: 'owner', last_read_message_id: 0 }) });
}));

// ============ 群详情与设置 ============

router.get('/:id', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  const [membersResult, runsResult, invitesResult, agentsResult] = await Promise.all([
    pool.query(
      `SELECT m.user_id, m.role, m.joined_at, u.username, u.display_name
       FROM agent_group_members m JOIN users u ON u.id = m.user_id
       WHERE m.group_id = $1 ORDER BY (m.role = 'owner') DESC, m.joined_at ASC`,
      [group.id]
    ),
    pool.query(
      `SELECT id, status, trigger_message_id, assistant_message_id, user_id, model_id, request_id, agent_id
       FROM agent_group_runs WHERE group_id = $1 AND status IN ('queued', 'running') ORDER BY id`,
      [group.id]
    ),
    pool.query(
      `SELECT i.id, i.group_id, i.created_by, i.expires_at, i.created_at, i.used_at, i.revoked_at,
              u.username AS created_by_username
       FROM agent_group_invites i LEFT JOIN users u ON u.id = i.created_by
       WHERE i.group_id = $1 AND ($2::boolean OR i.created_by = $3)
         AND i.revoked_at IS NULL AND i.used_at IS NULL AND i.expires_at > now()
       ORDER BY i.created_at DESC LIMIT 50`,
      [group.id, group.role === 'owner', userId]
    ),
    loadActiveAgents(group.id)
  ]);
  // 群详情打开时顺带挂上连接器 Agent 的事件桥
  void ensureGroupBridge(group.id);
  res.json({
    group: mapGroup(group),
    members: membersResult.rows.map(mapMember),
    runs: runsResult.rows.map(mapRun),
    agents: agentsResult.map(mapAgent),
    invites: invitesResult.rows.map(row => ({
      id: Number(row.id),
      createdBy: Number(row.created_by),
      createdByUsername: row.created_by_username || '',
      expiresAt: row.expires_at,
      createdAt: row.created_at
    }))
  });
}));

router.patch('/:id', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (group.role !== 'owner') return fail(res, 403, 'forbidden', '只有群主可以修改群设置');

  const updates = [];
  const values = [];
  const set = (column, value) => { values.push(value); updates.push(`${column} = $${values.length}`); };

  if (req.body?.name !== undefined) {
    const name = cleanGroupName(req.body.name);
    if (!name) return fail(res, 400, 'invalid_name', '群聊名称不能为空且不超过 100 字');
    set('name', name);
  }
  if (req.body?.triggerMode !== undefined) {
    if (!['mention', 'always'].includes(req.body.triggerMode)) return fail(res, 400, 'invalid_trigger_mode', '触发方式无效');
    set('trigger_mode', req.body.triggerMode);
  }
  if (req.body?.defaultModelId !== undefined) {
    const modelId = cleanModelId(req.body.defaultModelId);
    if (modelId === null) return fail(res, 400, 'invalid_model', '模型标识无效');
    if (modelId) {
      const resolved = await resolveGroupModel(userId, modelId);
      if (resolved.error) return fail(res, ...resolved.error);
    }
    set('default_model_id', modelId);
  }
  if (req.body?.systemPrompt !== undefined) {
    if (typeof req.body.systemPrompt !== 'string' || req.body.systemPrompt.length > MAX_SYSTEM_PROMPT_CHARS || req.body.systemPrompt.includes('\0')) {
      return fail(res, 400, 'invalid_system_prompt', `系统提示词不能超过 ${MAX_SYSTEM_PROMPT_CHARS} 字`);
    }
    set('system_prompt', req.body.systemPrompt);
  }
  if (!updates.length) return fail(res, 400, 'no_changes', '没有需要更新的内容');
  values.push(group.id);
  const updated = await pool.query(
    `UPDATE agent_groups SET ${updates.join(', ')}, updated_at = now() WHERE id = $${values.length}
     RETURNING id, owner_id, name, trigger_mode, default_model_id, system_prompt, created_at, updated_at`,
    values
  );
  const mapped = mapGroup({ ...updated.rows[0], role: group.role, last_read_message_id: group.last_read_message_id });
  bus.publish(group.id, { kind: 'group.updated', groupId: Number(group.id), group: mapped });
  res.json({ group: mapped });
}));

router.delete('/:id', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (group.role !== 'owner') return fail(res, 403, 'forbidden', '只有群主可以删除群聊');
  const running = await pool.query(
    `SELECT r.id, r.request_id, r.agent_id, a.kind AS agent_kind
     FROM agent_group_runs r LEFT JOIN agent_group_agents a ON a.id = r.agent_id
     WHERE r.group_id = $1 AND r.status = 'running'`,
    [group.id]
  );
  for (const row of running.rows) {
    if (row.agent_kind === 'connector') await cancelConnectorGroupRun(group.id, row).catch(() => {});
    else abortActiveRun(row.id);
  }
  const bridgeRows = await pool.query(
    `SELECT thread_id FROM agent_group_agents WHERE group_id = $1 AND thread_id IS NOT NULL`,
    [group.id]
  );
  for (const row of bridgeRows.rows) detachThreadBridge(row.thread_id);
  const deleted = await pool.query(`DELETE FROM agent_groups WHERE id = $1 RETURNING id`, [group.id]);
  if (!deleted.rows[0]) return fail(res, 404, 'group_not_found', '群聊不存在');
  bus.publish(group.id, { kind: 'group.deleted', groupId: Number(group.id) });
  res.json({ ok: true });
}));

// ============ 成员 ============

router.post('/:id/members', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (!rateLimit(req, res, 'agent-group-invite-member', 30, 60_000)) return;
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  if (!username || username.length > 100) return fail(res, 400, 'invalid_username', '请输入用户名');
  const target = await pool.query(`SELECT id, username, display_name FROM users WHERE username = $1 LIMIT 1`, [username]);
  const targetUser = target.rows[0];
  if (!targetUser) return fail(res, 404, 'user_not_found', '用户不存在');
  if (Number(targetUser.id) === userId) return fail(res, 400, 'already_member', '你已经在群聊中了');
  const existing = await pool.query(`SELECT role FROM agent_group_members WHERE group_id = $1 AND user_id = $2`, [group.id, targetUser.id]);
  if (existing.rows[0]) {
    return res.json({ member: mapMember({ user_id: targetUser.id, role: existing.rows[0].role, username: targetUser.username, display_name: targetUser.display_name }), alreadyMember: true });
  }
  const count = await pool.query(`SELECT COUNT(*)::int AS total FROM agent_group_members WHERE group_id = $1`, [group.id]);
  if (Number(count.rows[0]?.total || 0) >= MAX_MEMBERS) return fail(res, 400, 'group_full', '群成员已达上限');
  const inserted = await pool.query(
    `INSERT INTO agent_group_members (group_id, user_id, role) VALUES ($1, $2, 'member')
     ON CONFLICT (group_id, user_id) DO NOTHING RETURNING role`,
    [group.id, targetUser.id]
  );
  const member = mapMember({ user_id: targetUser.id, role: inserted.rows[0]?.role || 'member', username: targetUser.username, display_name: targetUser.display_name });
  if (inserted.rows[0]) {
    bus.publish(group.id, { kind: 'membership.changed', groupId: Number(group.id), action: 'added', userId: Number(targetUser.id), member });
  }
  res.status(inserted.rows[0] ? 201 : 200).json({ member, alreadyMember: !inserted.rows[0] });
}));

router.delete('/:id/members/:memberId', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (group.role !== 'owner') return fail(res, 403, 'forbidden', '只有群主可以移除成员');
  const memberId = Number(req.params.memberId);
  if (!Number.isSafeInteger(memberId) || memberId < 1) return fail(res, 400, 'invalid_member', '成员无效');
  if (memberId === userId) return fail(res, 400, 'invalid_member', '群主不能移除自己，请先转让群主或删除群聊');
  const removed = await pool.query(
    `DELETE FROM agent_group_members WHERE group_id = $1 AND user_id = $2 RETURNING user_id`,
    [group.id, memberId]
  );
  if (!removed.rows[0]) return fail(res, 404, 'member_not_found', '成员不在群中');
  bus.publish(group.id, { kind: 'membership.changed', groupId: Number(group.id), action: 'removed', userId: memberId, member: null });
  res.json({ ok: true });
}));

router.post('/:id/members/leave', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (group.role === 'owner') return fail(res, 400, 'owner_cannot_leave', '群主需先转让群主或删除群聊');
  const removed = await pool.query(
    `DELETE FROM agent_group_members WHERE group_id = $1 AND user_id = $2 RETURNING user_id`,
    [group.id, userId]
  );
  if (!removed.rows[0]) return fail(res, 404, 'member_not_found', '成员不在群中');
  bus.publish(group.id, { kind: 'membership.changed', groupId: Number(group.id), action: 'left', userId, member: null });
  res.json({ ok: true });
}));

router.post('/:id/members/:memberId/owner', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (group.role !== 'owner') return fail(res, 403, 'forbidden', '只有群主可以转让群主');
  const memberId = Number(req.params.memberId);
  if (!Number.isSafeInteger(memberId) || memberId < 1) return fail(res, 400, 'invalid_member', '成员无效');
  if (memberId === userId) return fail(res, 400, 'invalid_member', '对方已经是群主');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(
      `SELECT user_id FROM agent_group_members WHERE group_id = $1 AND user_id = $2 FOR UPDATE`,
      [group.id, memberId]
    );
    if (!target.rows[0]) {
      await client.query('ROLLBACK');
      return fail(res, 404, 'member_not_found', '成员不在群中');
    }
    await client.query(`UPDATE agent_group_members SET role = 'member' WHERE group_id = $1 AND user_id = $2`, [group.id, userId]);
    await client.query(`UPDATE agent_group_members SET role = 'owner' WHERE group_id = $1 AND user_id = $2`, [group.id, memberId]);
    await client.query(`UPDATE agent_groups SET owner_id = $1, updated_at = now() WHERE id = $2`, [memberId, group.id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  bus.publish(group.id, { kind: 'membership.changed', groupId: Number(group.id), action: 'owner', userId: memberId, previousOwnerId: userId, member: null });
  res.json({ ok: true, ownerId: memberId });
}));

// ============ 邀请码管理 ============

router.post('/:id/invites', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (!rateLimit(req, res, 'agent-group-invite-create', 10, 60 * 60_000)) return;
  let expiresHours = Number(req.body?.expiresHours ?? DEFAULT_INVITE_HOURS);
  if (!Number.isFinite(expiresHours) || expiresHours <= 0) expiresHours = DEFAULT_INVITE_HOURS;
  expiresHours = Math.min(MAX_INVITE_HOURS, Math.max(1, Math.round(expiresHours)));
  const code = generateInviteCode();
  const inserted = await pool.query(
    `INSERT INTO agent_group_invites (group_id, created_by, code_hash, expires_at)
     VALUES ($1, $2, $3, now() + ($4::int * interval '1 hour'))
     RETURNING id, group_id, created_by, expires_at, created_at`,
    [group.id, userId, sha256(code), expiresHours]
  );
  const row = inserted.rows[0];
  res.status(201).json({
    invite: {
      id: Number(row.id),
      createdBy: Number(row.created_by),
      expiresAt: row.expires_at,
      createdAt: row.created_at
    },
    code
  });
}));

router.delete('/:id/invites/:inviteId', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  const inviteId = Number(req.params.inviteId);
  if (!Number.isSafeInteger(inviteId) || inviteId < 1) return fail(res, 400, 'invalid_invite', '邀请码无效');
  const revoked = await pool.query(
    `UPDATE agent_group_invites SET revoked_at = now()
     WHERE id = $1 AND group_id = $2 AND revoked_at IS NULL AND used_at IS NULL
       AND ($3::boolean OR created_by = $4)
     RETURNING id`,
    [inviteId, group.id, group.role === 'owner', userId]
  );
  if (!revoked.rows[0]) return fail(res, 404, 'invite_not_found', '邀请码不存在或已失效');
  res.json({ ok: true });
}));

// ============ 群内 Agent（第二期：连接器 Agent） ============

function connectorFailure(res, error) {
  if (error?.code === 'connector_offline') return fail(res, 409, 'agent_offline', 'Agent 当前离线，无法运行');
  if (error?.code === 'request_timeout') return fail(res, 504, 'agent_timeout', 'Agent 响应超时，请稍后重试');
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 ? error.status : 502;
  const code = typeof error?.code === 'string' && /^[a-z0-9_]+$/.test(error.code) ? error.code : 'agent_error';
  return fail(res, status, code, status === 400 ? 'Agent 请求无效' : 'Agent 请求失败');
}

const APPROVAL_POLICIES = ['owner', 'trigger', 'any'];
const MAX_GROUP_AGENTS = 20;

router.get('/:id/approvals', requireAuth, wrap(async (req, res) => {
  const group = await membership(req.params.id, userIdOf(req));
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  const approvals = await listGroupApprovals(group.id);
  res.json({ approvals });
}));

router.post('/:id/approvals/:approvalId', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (!rateLimit(req, res, 'agent-group-approval', 60, 60_000)) return;
  const approvalId = req.params.approvalId;
  if (!isSafeId(approvalId)) return fail(res, 400, 'invalid_approval', '审批标识无效');
  const decision = req.body?.decision;
  if (!['allow', 'deny'].includes(decision)) return fail(res, 400, 'invalid_decision', '审批决定无效');
  const agentId = Number(req.body?.agentId);
  if (!Number.isSafeInteger(agentId) || agentId < 1) return fail(res, 400, 'invalid_agent', 'Agent 无效');
  const connectorRunId = typeof req.body?.connectorRunId === 'string' && isSafeId(req.body.connectorRunId)
    ? req.body.connectorRunId : '';
  if (!connectorRunId) return fail(res, 400, 'invalid_run', '运行标识无效');

  const agentResult = await pool.query(
    `${AGENT_SELECT} WHERE a.id = $1 AND a.group_id = $2 AND a.status = 'active'`,
    [agentId, group.id]
  );
  const agentRow = agentResult.rows[0];
  if (!agentRow || agentRow.kind !== 'connector') return fail(res, 404, 'agent_not_found', 'Agent 不在群中');
  const policy = agentRow.approval_policy || 'owner';
  const check = await canResolveApproval(group.id, agentId, policy, userId, { connectorRunId });
  if (!check.allowed) {
    return fail(res, 403, 'forbidden', '只有 Agent 主人或被授权的成员可以处理该审批');
  }
  const runtime = check.runtime;
  if (!hub.isOnline(agentRow.connector_id)) return fail(res, 409, 'agent_offline', 'Agent 当前离线，无法处理审批');
  try {
    const result = await hub.request(agentRow.connector_id, 'approval.resolve', {
      sessionId: runtime.daemon_session_id,
      runId: connectorRunId,
      approvalId,
      allow: decision === 'allow'
    });
    return res.json({ ok: true, result });
  } catch (error) {
    return connectorFailure(res, error);
  }
}));

router.post('/:id/agents', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (!rateLimit(req, res, 'agent-group-agents', 20, 60_000)) return;
  const connectorId = typeof req.body?.connectorId === 'string' ? req.body.connectorId.trim() : '';
  if (!isSafeId(connectorId)) return fail(res, 400, 'invalid_connector', '连接器无效');
  const approvalPolicy = req.body?.approvalPolicy === undefined ? 'owner' : req.body.approvalPolicy;
  if (!APPROVAL_POLICIES.includes(approvalPolicy)) return fail(res, 400, 'invalid_approval_policy', '审批策略无效');

  const connectorResult = await pool.query(
    `SELECT id, user_id, name, status FROM agent_connectors WHERE id = $1 AND user_id = $2`,
    [connectorId, userId]
  );
  const connector = connectorResult.rows[0];
  if (!connector) return fail(res, 404, 'connector_not_found', '连接器不存在或不属于你');
  if (connector.status !== 'active') return fail(res, 409, 'connector_inactive', '连接器已停用');
  if (!hub.isOnline(connector.id)) return fail(res, 409, 'agent_offline', '连接器当前离线，请先启动 Blora Agent 连接器');

  const displayName = req.body?.displayName === undefined || req.body?.displayName === ''
    ? String(connector.name || 'Agent').trim().slice(0, 60)
    : cleanDisplayName(req.body.displayName);
  if (!displayName) return fail(res, 400, 'invalid_display_name', 'Agent 名称不能为空且不超过 60 字');
  const mentionKey = req.body?.mentionKey === undefined || req.body?.mentionKey === ''
    ? cleanMentionKey(displayName)
    : cleanMentionKey(req.body.mentionKey);
  if (!mentionKey) return fail(res, 400, 'invalid_mention_key', '请填写有效的 @ 名称（字母、数字、中文、_ . - 组成）');
  if (mentionKey === CLOUD_AGENT.mentionKey) return fail(res, 409, 'mention_taken', '该 @ 名称已被占用');

  const activeAgents = await loadActiveAgents(group.id);
  if (activeAgents.length >= MAX_GROUP_AGENTS) return fail(res, 400, 'too_many_agents', '群内 Agent 数量已达上限');
  const keyTaken = await pool.query(
    `SELECT 1 FROM agent_group_agents WHERE group_id = $1 AND mention_key = $2 LIMIT 1`,
    [group.id, mentionKey]
  );
  if (keyTaken.rows[0]) return fail(res, 409, 'mention_taken', '该 @ 名称已被占用');

  // 1) 在连接器上创建专属会话（工作区/模型沿用连接器默认设置）
  let daemon;
  try {
    daemon = await hub.request(connector.id, 'sessions.create', {
      title: `群聊 ${group.name} · ${displayName}`.slice(0, 200)
    });
  } catch (error) {
    return connectorFailure(res, error);
  }
  if (!isSafeId(daemon?.sessionId)) return fail(res, 502, 'invalid_connector_response', '连接器返回无效会话');

  // 2) 绑定线程 + Agent 成员行
  const client = await pool.connect();
  let createdAgentId = null;
  let createdThreadId = null;
  try {
    await client.query('BEGIN');
    const thread = await client.query(
      `INSERT INTO agent_threads (user_id, mode, title, model_id, connector_id, daemon_session_id, connector_sequence, kind, parent_thread_id, group_id)
       VALUES ($1, 'local', $2, '', $3, $4, 0, 'main', NULL, $5)
       RETURNING id`,
      [userId, String(daemon.title || `群聊 ${group.name} · ${displayName}`).slice(0, 200), connector.id, daemon.sessionId, group.id]
    );
    createdThreadId = Number(thread.rows[0].id);
    const agent = await client.query(
      `INSERT INTO agent_group_agents (group_id, kind, owner_user_id, connector_id, thread_id, display_name, mention_key, is_default, approval_policy)
       VALUES ($1, 'connector', $2, $3, $4, $5, $6, FALSE, $7)
       RETURNING id`,
      [group.id, userId, connector.id, createdThreadId, displayName, mentionKey, approvalPolicy]
    );
    createdAgentId = Number(agent.rows[0].id);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return fail(res, 409, 'mention_taken', '该 @ 名称已被占用');
    throw error;
  } finally {
    client.release();
  }

  ensureThreadBridge(group.id, createdThreadId, createdAgentId, connector.id);
  const agentResult = await pool.query(`${AGENT_SELECT} WHERE a.id = $1`, [createdAgentId]);
  const agent = mapAgent(agentResult.rows[0]);
  bus.publish(group.id, { kind: 'agents.changed', groupId: Number(group.id), action: 'added', agentId: createdAgentId, agent });
  res.status(201).json({ agent });
}));

router.patch('/:id/agents/:agentId', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  const agentId = Number(req.params.agentId);
  if (!Number.isSafeInteger(agentId) || agentId < 1) return fail(res, 400, 'invalid_agent', 'Agent 无效');
  const agentResult = await pool.query(
    `${AGENT_SELECT} WHERE a.id = $1 AND a.group_id = $2 AND a.status = 'active'`,
    [agentId, group.id]
  );
  const row = agentResult.rows[0];
  if (!row) return fail(res, 404, 'agent_not_found', 'Agent 不在群中');
  const canEdit = row.kind === 'cloud' ? group.role === 'owner' : Number(row.owner_user_id) === userId;
  if (!canEdit) return fail(res, 403, 'forbidden', row.kind === 'cloud' ? '只有群主可以修改默认 Agent' : '只有 Agent 主人可以修改该 Agent');

  const updates = [];
  const values = [];
  const set = (column, value) => { values.push(value); updates.push(`${column} = $${values.length}`); };
  if (req.body?.displayName !== undefined) {
    const displayName = cleanDisplayName(req.body.displayName);
    if (!displayName) return fail(res, 400, 'invalid_display_name', 'Agent 名称不能为空且不超过 60 字');
    set('display_name', displayName);
  }
  if (req.body?.mentionKey !== undefined) {
    const mentionKey = cleanMentionKey(req.body.mentionKey);
    if (!mentionKey) return fail(res, 400, 'invalid_mention_key', '请填写有效的 @ 名称（字母、数字、中文、_ . - 组成）');
    if (mentionKey === CLOUD_AGENT.mentionKey && row.kind !== 'cloud') return fail(res, 409, 'mention_taken', '该 @ 名称已被占用');
    if (mentionKey !== row.mention_key) {
      const taken = await pool.query(
        `SELECT 1 FROM agent_group_agents WHERE group_id = $1 AND mention_key = $2 AND id <> $3 LIMIT 1`,
        [group.id, mentionKey, agentId]
      );
      if (taken.rows[0]) return fail(res, 409, 'mention_taken', '该 @ 名称已被占用');
      set('mention_key', mentionKey);
    }
  }
  if (req.body?.approvalPolicy !== undefined) {
    if (!APPROVAL_POLICIES.includes(req.body.approvalPolicy)) return fail(res, 400, 'invalid_approval_policy', '审批策略无效');
    set('approval_policy', req.body.approvalPolicy);
  }
  if (!updates.length) return fail(res, 400, 'no_changes', '没有需要更新的内容');
  values.push(agentId, group.id);
  let updated;
  try {
    updated = await pool.query(
      `UPDATE agent_group_agents SET ${updates.join(', ')}, updated_at = now()
       WHERE id = $${values.length - 1} AND group_id = $${values.length} RETURNING id`,
      values
    );
  } catch (error) {
    if (error.code === '23505') return fail(res, 409, 'mention_taken', '该 @ 名称已被占用');
    throw error;
  }
  if (!updated.rows[0]) return fail(res, 404, 'agent_not_found', 'Agent 不在群中');
  const fresh = await pool.query(`${AGENT_SELECT} WHERE a.id = $1`, [agentId]);
  const agent = mapAgent(fresh.rows[0]);
  bus.publish(group.id, { kind: 'agents.changed', groupId: Number(group.id), action: 'updated', agentId, agent });
  res.json({ agent });
}));

router.delete('/:id/agents/:agentId', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  const agentId = Number(req.params.agentId);
  if (!Number.isSafeInteger(agentId) || agentId < 1) return fail(res, 400, 'invalid_agent', 'Agent 无效');
  const agentResult = await pool.query(
    `${AGENT_SELECT} WHERE a.id = $1 AND a.group_id = $2 AND a.status = 'active'`,
    [agentId, group.id]
  );
  const row = agentResult.rows[0];
  if (!row) return fail(res, 404, 'agent_not_found', 'Agent 不在群中');
  if (row.kind === 'cloud') return fail(res, 400, 'cannot_remove_default', '默认 Agent 不能移除');
  if (Number(row.owner_user_id) !== userId && group.role !== 'owner') {
    return fail(res, 403, 'forbidden', '只有 Agent 主人或群主可以移除该 Agent');
  }
  const busy = await pool.query(
    `SELECT 1 FROM agent_group_runs WHERE group_id = $1 AND agent_id = $2 AND status IN ('queued', 'running') LIMIT 1`,
    [group.id, agentId]
  );
  if (busy.rows[0]) return fail(res, 409, 'agent_busy', 'Agent 正在回复，请等待完成或取消后再移除');
  // 保留行以维持历史消息的 Agent 归属，但释放 @ 名称并解除群关联
  await pool.query(
    `UPDATE agent_group_agents
     SET status = 'removed', mention_key = '~removed-' || id, updated_at = now()
     WHERE id = $1 AND group_id = $2`,
    [agentId, group.id]
  );
  if (row.thread_id != null) {
    await pool.query(`UPDATE agent_threads SET group_id = NULL WHERE id = $1`, [row.thread_id]).catch(() => {});
    detachThreadBridge(row.thread_id);
  }
  bus.publish(group.id, { kind: 'agents.changed', groupId: Number(group.id), action: 'removed', agentId });
  res.json({ ok: true });
}));

// ============ 消息与运行 ============

router.get('/:id/messages', requireAuth, wrap(async (req, res) => {
  const group = await membership(req.params.id, userIdOf(req));
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const after = req.query.after != null ? Number(req.query.after) : null;
  const before = req.query.before != null ? Number(req.query.before) : null;
  if ((after != null && (!Number.isSafeInteger(after) || after < 0))
    || (before != null && (!Number.isSafeInteger(before) || before < 0))) {
    return fail(res, 400, 'invalid_cursor', '消息游标无效');
  }
  let rows;
  let hasMore = false;
  if (after != null) {
    const result = await pool.query(
      `${MESSAGE_SELECT}
       WHERE m.group_id = $1 AND m.id > $2
       ORDER BY m.id ASC LIMIT $3`,
      [group.id, after, limit + 1]
    );
    rows = result.rows;
    hasMore = rows.length > limit;
    rows = rows.slice(0, limit);
  } else {
    const result = await pool.query(
      `${MESSAGE_SELECT}
       WHERE m.group_id = $1 ${before != null ? 'AND m.id < $2' : ''}
       ORDER BY m.id DESC LIMIT $${before != null ? 3 : 2}`,
      before != null ? [group.id, before, limit + 1] : [group.id, limit + 1]
    );
    rows = result.rows;
    hasMore = rows.length > limit;
    rows = rows.slice(0, limit).reverse();
  }
  res.json({ messages: rows.map(mapMessage), hasMore });
}));

router.post('/:id/messages', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  if (!rateLimit(req, res, 'agent-group-message', 30, 60_000)) return;

  const content = validMessageText(req.body?.content);
  if (!content) return fail(res, 400, 'invalid_message', `消息不能为空，且不超过 ${MAX_MESSAGE_BYTES / 1024} KB`);
  const clientMessageId = normalizeClientMessageId(req.body?.clientMessageId);
  if (!clientMessageId) return fail(res, 400, 'invalid_request', '消息标识无效');

  const duplicate = await findIdempotentMessage(group.id, clientMessageId);
  if (duplicate) return res.json(duplicate);

  const agents = await loadActiveAgents(group.id);
  const targetAgent = resolveGroupTrigger({
    triggerMode: group.trigger_mode,
    text: content,
    agents: agents.map(row => ({
      id: Number(row.id),
      kind: row.kind,
      mentionKey: row.mention_key,
      displayName: row.display_name,
      isDefault: row.is_default === true
    }))
  });
  const triggered = Boolean(targetAgent);

  let modelConfig = null;
  let runModelId = '';
  if (triggered && targetAgent.kind === 'connector') {
    // 连接器 Agent：费用由 Agent 主人（连接器持有者）承担，这里只校验在线与可用性。
    const runtime = await loadAgentRuntime(targetAgent.id, group.id).catch(() => null);
    const problem = agentRuntimeProblem(runtime);
    if (problem) {
      const code = problem.startsWith('Agent 离线') ? 'agent_offline'
        : problem.startsWith('连接器') ? 'connector_inactive'
          : problem === 'Agent 会话不可用' ? 'agent_unavailable' : 'agent_unavailable';
      return fail(res, problem.startsWith('Agent 离线') ? 409 : 409, code, problem);
    }
    runModelId = typeof runtime.thread_model_id === 'string' ? runtime.thread_model_id.trim() : '';
  } else if (triggered) {
    const providedModel = req.body?.model === undefined ? '' : cleanModelId(req.body.model);
    if (providedModel === null) return fail(res, 400, 'invalid_model', '模型标识无效');
    const modelId = providedModel || String(group.default_model_id || '').trim();
    if (!modelId) return fail(res, 400, 'model_required', '请选择要使用的模型');
    const resolved = await resolveGroupModel(userId, modelId);
    if (resolved.error) return fail(res, ...resolved.error);
    modelConfig = resolved.config;
    runModelId = modelConfig.id;
    const userResult = await pool.query('SELECT balance, team_id FROM users WHERE id = $1', [userId]);
    const account = userResult.rows[0];
    if (!account || !await canConsumePoints({ userId, teamId: account.team_id, balance: account.balance })) {
      return fail(res, 402, 'insufficient_points', '积分不足，无法触发 Blora 回复');
    }
  }

  const client = await pool.connect();
  let messageRow;
  let runRow = null;
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO agent_group_messages (group_id, sender_type, sender_user_id, content, status, client_message_id)
       VALUES ($1, 'user', $2, $3, 'complete', $4)
       RETURNING id, group_id, sender_type, sender_user_id, content, reasoning, reply_to_message_id, model_id, status, error, created_at, updated_at`,
      [group.id, userId, content, clientMessageId]
    );
    messageRow = inserted.rows[0];
    if (triggered) {
      const createdRun = await client.query(
        `INSERT INTO agent_group_runs (group_id, trigger_message_id, user_id, model_id, request_id, status, agent_id)
         VALUES ($1, $2, $3, $4, $5, 'queued', $6)
         RETURNING id, status, trigger_message_id, assistant_message_id, user_id, model_id, request_id, agent_id`,
        [group.id, messageRow.id, userId, runModelId, `gr-${crypto.randomUUID()}`, targetAgent.id ?? null]
      );
      runRow = createdRun.rows[0];
    }
    await client.query(`UPDATE agent_groups SET updated_at = now() WHERE id = $1`, [group.id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') {
      const winner = await findIdempotentMessage(group.id, clientMessageId);
      if (winner) return res.json(winner);
    }
    throw error;
  } finally {
    client.release();
  }

  const senderResult = await pool.query(`SELECT username, display_name FROM users WHERE id = $1`, [userId]);
  const sender = senderResult.rows[0];
  const message = mapMessage({
    ...messageRow,
    sender_name: sender ? displayNameForUser(sender) : '成员'
  });
  bus.publish(group.id, { kind: 'message.created', groupId: Number(group.id), message });
  const run = runRow ? mapRun(runRow) : null;
  if (run) {
    enqueueGroup(group.id).catch(error => Logger.error(`[Blora Agent 群聊] 调度失败: ${error.message}`));
  }
  res.status(201).json({ message, run });
}));

router.post('/:id/runs/:runId/cancel', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  const runId = Number(req.params.runId);
  if (!Number.isSafeInteger(runId) || runId < 1) return fail(res, 400, 'invalid_run', '运行无效');
  const runResult = await pool.query(
    `SELECT r.id, r.status, r.user_id, r.trigger_message_id, r.assistant_message_id, r.request_id, r.agent_id,
            a.kind AS agent_kind, a.owner_user_id AS agent_owner_id
     FROM agent_group_runs r
     LEFT JOIN agent_group_agents a ON a.id = r.agent_id
     WHERE r.id = $1 AND r.group_id = $2`,
    [runId, group.id]
  );
  const run = runResult.rows[0];
  if (!run) return fail(res, 404, 'run_not_found', '回复不存在');
  if (!['queued', 'running'].includes(run.status)) return fail(res, 409, 'run_not_active', '回复已结束');
  const isTriggerer = Number(run.user_id) === userId;
  const isAgentOwner = run.agent_kind === 'connector' && run.agent_owner_id != null && Number(run.agent_owner_id) === userId;
  if (!isTriggerer && group.role !== 'owner' && !isAgentOwner) {
    return fail(res, 403, 'forbidden', '只有触发者、Agent 主人或群主可以取消回复');
  }
  if (run.status === 'queued') {
    const cancelled = await pool.query(
      `UPDATE agent_group_runs SET status = 'cancelled', updated_at = now()
       WHERE id = $1 AND status = 'queued' RETURNING id`,
      [runId]
    );
    if (!cancelled.rows[0]) return fail(res, 409, 'run_not_active', '回复状态已变化，请刷新');
    bus.publish(group.id, {
      kind: 'run.status',
      groupId: Number(group.id),
      runId,
      triggerMessageId: run.trigger_message_id != null ? Number(run.trigger_message_id) : null,
      agentId: run.agent_id != null ? Number(run.agent_id) : null,
      status: 'cancelled'
    });
    return res.json({ ok: true, status: 'cancelled' });
  }
  if (run.agent_kind === 'connector') {
    const result = await cancelConnectorGroupRun(group.id, run);
    if (!result.ok) return fail(res, result.status, result.code, result.message);
    return res.json({ ok: true, status: result.status });
  }
  if (!abortActiveRun(runId)) return fail(res, 409, 'run_not_active', '回复状态已变化，请刷新');
  res.json({ ok: true, status: 'cancelling' });
}));

router.post('/:id/read', requireAuth, wrap(async (req, res) => {
  const userId = userIdOf(req);
  const group = await membership(req.params.id, userId);
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  const messageId = Number(req.body?.messageId);
  if (!Number.isSafeInteger(messageId) || messageId < 0) return fail(res, 400, 'invalid_message', '消息游标无效');
  const updated = await pool.query(
    `UPDATE agent_group_members m
     SET last_read_message_id = GREATEST(m.last_read_message_id,
           LEAST($3::bigint, (SELECT COALESCE(MAX(id), 0) FROM agent_group_messages WHERE group_id = $2)))
     WHERE m.group_id = $2 AND m.user_id = $1
     RETURNING last_read_message_id`,
    [userId, group.id, messageId]
  );
  res.json({ lastReadMessageId: Number(updated.rows[0]?.last_read_message_id || 0) });
}));

// ============ SSE 实时事件 ============

router.get('/:id/events', requireAuth, async (req, res) => {
  const userId = userIdOf(req);
  let group;
  try {
    group = await membership(req.params.id, userId);
  } catch (error) {
    Logger.error(`[Blora Agent 群聊] SSE 校验失败: ${error.message}`);
    return fail(res, 503, 'unavailable', '服务暂不可用');
  }
  if (!group) return fail(res, 404, 'group_not_found', '群聊不存在');
  const after = Number(req.query.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) return fail(res, 400, 'invalid_cursor', '事件游标无效');

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();
  res.socket?.setNoDelay?.(true);
  res.write(`retry: 3000\n:${' '.repeat(2048)}\n\n`);

  let closed = false;
  const groupId = Number(group.id);
  void ensureGroupBridge(groupId);
  const unsubscribers = [];
  let keepalive = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (keepalive) clearInterval(keepalive);
    for (const unsubscribe of unsubscribers) unsubscribe();
    req.removeListener('close', cleanup);
    res.removeListener('close', cleanup);
  };
  const end = () => {
    cleanup();
    if (!res.writableEnded) res.end();
  };
  res.once('close', cleanup);
  req.once('close', cleanup);

  const write = (event) => {
    if (closed || res.writableEnded) return;
    try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch (_) { cleanup(); }
  };

  unsubscribers.push(bus.subscribe(groupId, (event) => {
    if (closed) return;
    if (event.kind === 'group.deleted') { write(event); end(); return; }
    if (event.kind === 'membership.changed' && Number(event.userId) === userId
      && (event.action === 'removed' || event.action === 'left')) {
      write(event);
      end();
      return;
    }
    write(event);
  }));

  keepalive = setInterval(async () => {
    if (closed) return;
    try {
      if (res.write(': keepalive\n\n') === false) { /* 等待 drain，忽略 */ }
      const still = await membership(groupId, userId);
      if (!still) end();
    } catch (_) { /* 下一次心跳重试 */ }
  }, 15_000);
  keepalive.unref?.();

  try {
    const rows = await pool.query(
      `${MESSAGE_SELECT}
       WHERE m.group_id = $1 AND m.id > $2 ORDER BY m.id ASC LIMIT 200`,
      [groupId, after]
    );
    for (const row of rows.rows) {
      write({ kind: 'message.snapshot', groupId, message: mapMessage(row) });
    }
    const cursor = rows.rows.length ? Number(rows.rows[rows.rows.length - 1].id) : after;
    write({ kind: 'ready', groupId, cursor });
  } catch (error) {
    Logger.error(`[Blora Agent 群聊] SSE 快照失败: ${error.message}`);
    write({ kind: 'error', groupId, error: '读取消息失败' });
    end();
  }
});

module.exports = router;
