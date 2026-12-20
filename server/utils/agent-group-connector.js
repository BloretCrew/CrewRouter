'use strict';

// 第二期：把群成员绑定的连接器 Agent（Blora 连接器）接入群聊运行链路。
// - 群内运行由 agent-group-runner 的队列调度，这里负责通过 ConnectorHub 启动/取消连接器运行；
// - 连接器线程事件（delta / 工具调用 / 审批 / 终态）经 hub.subscribe 桥接到群事件总线；
// - 费用发生在连接器主人自己的模型密钥/网关上（谁的 Agent 用谁的），这里只记录 trigger_user_id；
// - 终态时把 Agent 的最终文本镜像成一条群内 assistant 消息，并同步 group run 状态。

const crypto = require('node:crypto');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { hub } = require('./agent-connector-hub');
const { isSafeId } = require('./agent-connector-protocol');
const { bus } = require('./agent-group-bus');

const PERMISSION_ALIASES = Object.freeze({
  default: 'default', ask: 'default', normal: 'default', confirm: 'default',
  plan: 'plan', 'read-only': 'plan', readonly: 'plan', ro: 'plan',
  acceptedits: 'acceptEdits', 'auto-edit': 'acceptEdits', autoedit: 'acceptEdits',
  edit: 'acceptEdits', 'accept-edits': 'acceptEdits', edits: 'acceptEdits',
  auto: 'auto', reviewed: 'auto',
  bypasspermissions: 'bypassPermissions', yolo: 'bypassPermissions',
  'always-approve': 'bypassPermissions', bypass: 'bypassPermissions', yes: 'bypassPermissions',
  'full-access': 'bypassPermissions'
});

// 群聊触发的连接器运行不提供"全自动免审批"模式；线程里保存的 bypass 会被降级为 auto。
function groupRunPermission(stored) {
  const key = String(stored || '').trim().toLowerCase();
  const canonical = PERMISSION_ALIASES[key] || '';
  if (!canonical || canonical === 'bypassPermissions') return 'auto';
  return canonical;
}

const bridges = new Map();       // threadId -> { groupId, agentId, connectorId, unsubscribe }
const activeRuns = new Map();    // requestId -> entry
const runsByExternal = new Map(); // `${threadId}:${runId}` -> requestId

function publish(groupId, payload) {
  bus.publish(Number(groupId), payload);
}

function logError(scope, error) {
  try { Logger.warn(`[Blora Agent 群聊] 连接器桥接 ${scope}: ${error?.message || error}`); } catch (_) {}
}

// ---- 桥接订阅 ----

function ensureThreadBridge(groupId, threadId, agentId, connectorId) {
  const tid = Number(threadId);
  const existing = bridges.get(tid);
  if (existing) {
    existing.groupId = Number(groupId);
    existing.agentId = Number(agentId);
    existing.connectorId = connectorId;
    return existing;
  }
  const bridge = { threadId: tid, groupId: Number(groupId), agentId: Number(agentId), connectorId, unsubscribe: null };
  bridges.set(tid, bridge);
  bridge.unsubscribe = hub.subscribe(tid, (event) => {
    handleThreadEvent(bridge, event).catch(error => logError('event', error));
  });
  return bridge;
}

function detachThreadBridge(threadId) {
  const tid = Number(threadId);
  const bridge = bridges.get(tid);
  if (!bridge) return;
  bridges.delete(tid);
  try { bridge.unsubscribe?.(); } catch (_) {}
}

/**
 * 为群内的连接器 Agent 挂上事件桥（幂等）。群详情/SSE/启动运行时调用。
 */
async function ensureGroupBridge(groupId) {
  try {
    const rows = await pool.query(
      `SELECT id, thread_id, connector_id FROM agent_group_agents
       WHERE group_id = $1 AND kind = 'connector' AND status = 'active'
         AND thread_id IS NOT NULL AND connector_id IS NOT NULL`,
      [Number(groupId)]
    );
    for (const row of rows.rows) {
      ensureThreadBridge(groupId, row.thread_id, row.id, row.connector_id);
    }
  } catch (error) {
    logError('attach', error);
  }
}

// ---- 运行登记 ----

function registerConnectorRun(entry) {
  const record = {
    requestId: entry.requestId,
    groupId: Number(entry.groupId),
    runId: Number(entry.runId),
    assistantMessageId: Number(entry.assistantMessageId),
    agentId: Number(entry.agentId),
    triggerUserId: entry.triggerUserId != null ? Number(entry.triggerUserId) : null,
    triggerMessageId: entry.triggerMessageId != null ? Number(entry.triggerMessageId) : null,
    threadId: Number(entry.threadId),
    connectorId: entry.connectorId,
    connectorRunId: Number(entry.connectorRunId),
    externalRunId: null,
    current: '',
    segments: [],
    approvals: new Map()
  };
  activeRuns.set(record.requestId, record);
  return record;
}

function dropConnectorRunEntry(entry) {
  if (!entry) return;
  activeRuns.delete(entry.requestId);
  if (entry.externalRunId) runsByExternal.delete(`${entry.threadId}:${entry.externalRunId}`);
}

function findActiveEntry(threadId, event) {
  const tid = Number(threadId);
  if (typeof event?.requestId === 'string' && activeRuns.has(event.requestId)) {
    const entry = activeRuns.get(event.requestId);
    if (entry.threadId === tid) return entry;
  }
  if (typeof event?.runId === 'string' && event.runId) {
    const requestId = runsByExternal.get(`${tid}:${event.runId}`);
    if (requestId && activeRuns.has(requestId)) return activeRuns.get(requestId);
    for (const entry of activeRuns.values()) {
      if (entry.threadId === tid && entry.externalRunId === event.runId) return entry;
    }
  }
  return null;
}

function accumulatedContent(entry) {
  const parts = entry.segments.slice();
  if (entry.current.trim()) parts.push(entry.current);
  return parts.join('\n\n').trim();
}

async function loadAssistantText(threadId) {
  try {
    const result = await pool.query(
      `SELECT content FROM agent_messages
       WHERE thread_id = $1 AND role = 'assistant'
         AND id > COALESCE((SELECT MAX(id) FROM agent_messages WHERE thread_id = $1 AND role = 'user'), 0)
       ORDER BY id`,
      [Number(threadId)]
    );
    return result.rows.map(row => String(row.content || '').trim()).filter(Boolean).join('\n\n');
  } catch (_) {
    return '';
  }
}

async function finalizeConnectorRun(entry, rawStatus) {
  if (!activeRuns.has(entry.requestId)) return;
  activeRuns.delete(entry.requestId);
  if (entry.externalRunId) runsByExternal.delete(`${entry.threadId}:${entry.externalRunId}`);

  const cancelled = rawStatus === 'cancelled';
  const failed = !cancelled && rawStatus !== 'succeeded';
  const messageStatus = cancelled ? 'cancelled' : failed ? 'failed' : 'complete';
  const runStatus = cancelled ? 'cancelled' : failed ? 'failed' : 'succeeded';
  const errorText = failed ? 'Agent 运行失败' : null;

  let content = accumulatedContent(entry);
  if (!content) content = await loadAssistantText(entry.threadId);

  try {
    await pool.query(
      `UPDATE agent_group_messages
       SET content = $1, status = $2, error = $3, updated_at = now()
       WHERE id = $4`,
      [content, messageStatus, errorText, entry.assistantMessageId]
    );
    await pool.query(
      `UPDATE agent_group_runs
       SET status = $1, error = $2, updated_at = now()
       WHERE id = $3 AND status = 'running'`,
      [runStatus, errorText, entry.runId]
    );
  } catch (error) {
    logError('finalize', error);
  }

  if (messageStatus === 'complete') {
    publish(entry.groupId, {
      kind: 'assistant.completed',
      groupId: entry.groupId,
      messageId: entry.assistantMessageId,
      runId: entry.runId,
      triggerMessageId: entry.triggerMessageId,
      agentId: entry.agentId,
      modelId: null,
      content,
      reasoning: '',
      usage: null
    });
  } else {
    publish(entry.groupId, {
      kind: 'assistant.failed',
      groupId: entry.groupId,
      messageId: entry.assistantMessageId,
      runId: entry.runId,
      triggerMessageId: entry.triggerMessageId,
      agentId: entry.agentId,
      status: messageStatus,
      content,
      reasoning: '',
      error: errorText
    });
  }
}

// ---- 线程事件处理 ----

async function handleThreadEvent(bridge, event) {
  if (!event || typeof event !== 'object') return;
  const kind = event.kind;
  if (kind === 'run.event') {
    const entry = findActiveEntry(event.threadId || bridge.threadId, event);
    if (!entry) return; // 连接器上直接发起的 TUI 运行，不属于群聊
    if (typeof event.runId === 'string' && event.runId && !isSafeId(event.runId)) return;
    const type = event.event?.type;
    const payload = event.event?.payload || {};
    if (type === 'assistant.delta' && typeof payload.text === 'string' && payload.text) {
      entry.current += payload.text;
      publish(entry.groupId, {
        kind: 'assistant.delta',
        groupId: entry.groupId,
        messageId: entry.assistantMessageId,
        runId: entry.runId,
        agentId: entry.agentId,
        content: payload.text,
        reasoning: ''
      });
    } else if (type === 'assistant.message.completed' && typeof payload.text === 'string') {
      if (payload.text.trim()) {
        entry.segments.push(payload.text);
        entry.current = '';
      } else {
        entry.current = '';
      }
      publish(entry.groupId, {
        kind: 'assistant.delta',
        groupId: entry.groupId,
        messageId: entry.assistantMessageId,
        runId: entry.runId,
        agentId: entry.agentId,
        content: accumulatedContent(entry),
        reasoning: '',
        replace: true
      });
    } else if (type === 'tool.requested') {
      publish(entry.groupId, {
        kind: 'agent.tool',
        groupId: entry.groupId,
        messageId: entry.assistantMessageId,
        runId: entry.runId,
        agentId: entry.agentId,
        callId: typeof payload.call_id === 'string' ? payload.call_id : null,
        tool: typeof payload.tool === 'string' && payload.tool ? payload.tool.slice(0, 200) : 'tool',
        status: 'running'
      });
    } else if (type === 'tool.completed' || type === 'tool.failed') {
      publish(entry.groupId, {
        kind: 'agent.tool',
        groupId: entry.groupId,
        messageId: entry.assistantMessageId,
        runId: entry.runId,
        agentId: entry.agentId,
        callId: typeof payload.call_id === 'string' ? payload.call_id : null,
        tool: '',
        status: type === 'tool.completed' ? (payload.ok === false ? 'failed' : 'succeeded') : 'failed'
      });
    }
    return;
  }

  if (kind === 'run.status') {
    const entry = findActiveEntry(event.threadId, event);
    if (!entry) return;
    if (event.status === 'running') {
      if (typeof event.runId === 'string' && event.runId) {
        entry.externalRunId = event.runId;
        runsByExternal.set(`${entry.threadId}:${event.runId}`, entry.requestId);
      }
      return;
    }
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(event.status)) {
      if (event.status !== 'succeeded' && !accumulatedContent(entry)) {
        // 事件可能错过 delta（如重连补发），终态时尽量保留 DB 里的文本
        const fallback = await loadAssistantText(entry.threadId);
        if (fallback) entry.current = fallback;
      }
      await finalizeConnectorRun(entry, event.status);
    }
    return;
  }

  if (kind === 'approval.requested') {
    const entry = findActiveEntry(event.threadId, event);
    if (!entry || !isSafeId(event.approvalId)) return;
    entry.approvals.set(event.approvalId, event);
    publish(entry.groupId, {
      kind: 'agent.approval',
      groupId: entry.groupId,
      agentId: entry.agentId,
      messageId: entry.assistantMessageId,
      runId: entry.runId,
      triggerUserId: entry.triggerUserId,
      approvalId: event.approvalId,
      connectorRunId: typeof event.runId === 'string' ? event.runId : null,
      capability: String(event.capability || ''),
      summary: String(event.summary || '')
    });
    return;
  }

  if (kind === 'approval.resolved') {
    if (!isSafeId(event.approvalId)) return;
    for (const entry of activeRuns.values()) {
      if (entry.threadId !== Number(event.threadId)) continue;
      entry.approvals.delete(event.approvalId);
      publish(entry.groupId, {
        kind: 'agent.approval.resolved',
        groupId: entry.groupId,
        agentId: entry.agentId,
        runId: entry.runId,
        approvalId: event.approvalId,
        decision: String(event.decision || '')
      });
    }
  }
}

// ---- 启动 / 取消连接器运行 ----

async function loadAgentRuntime(agentId, groupId) {
  const result = await pool.query(
    `SELECT a.id, a.group_id, a.kind, a.owner_user_id, a.connector_id, a.thread_id,
            a.display_name, a.mention_key, a.is_default, a.approval_policy, a.status,
            t.daemon_session_id, t.permission_mode, t.model_id AS thread_model_id,
            t.user_id AS thread_user_id, t.title AS thread_title,
            c.name AS connector_name, c.status AS connector_status, c.user_id AS connector_user_id
     FROM agent_group_agents a
     LEFT JOIN agent_threads t ON t.id = a.thread_id
     LEFT JOIN agent_connectors c ON c.id = a.connector_id
     WHERE a.id = $1 AND a.group_id = $2`,
    [Number(agentId), Number(groupId)]
  );
  return result.rows[0] || null;
}

function agentRuntimeProblem(runtime) {
  if (!runtime || runtime.kind !== 'connector' || runtime.status !== 'active') return 'Agent 不在群中';
  if (!runtime.connector_id || !runtime.connector_status) return 'Agent 未绑定连接器';
  if (runtime.connector_status !== 'active') return '连接器已停用';
  if (!runtime.thread_id || !runtime.daemon_session_id) return 'Agent 会话不可用';
  if (!hub.isOnline(runtime.connector_id)) return 'Agent 当前离线，无法运行';
  return '';
}

/**
 * 由 runner 调用：通过连接器启动一次群内运行。
 * 抛出的错误带 userFacing=true 时由 runner 直接展示给群成员。
 */
async function startConnectorGroupRun({ groupId, run, assistantMessageId, agent }) {
  const gid = Number(groupId);
  const runtime = await loadAgentRuntime(agent.id, gid);
  const problem = agentRuntimeProblem(runtime);
  if (problem) throw Object.assign(new Error(problem), { userFacing: true });

  if (!isSafeId(run.request_id)) throw Object.assign(new Error('运行标识无效'), { userFacing: true });
  const triggerResult = await pool.query(`SELECT content FROM agent_group_messages WHERE id = $1`, [run.trigger_message_id]);
  const prompt = String(triggerResult.rows[0]?.content || '').trim();
  if (!prompt) throw Object.assign(new Error('触发消息已不存在'), { userFacing: true });

  const requestId = run.request_id;
  const digest = crypto.createHash('sha256').update(prompt).digest('hex');
  const ownerUserId = Number(runtime.connector_user_id ?? runtime.owner_user_id);
  const triggerUserId = Number(run.user_id);

  // 1) 账本 + 线程内用户消息（与个人连接器运行同一套约束）
  const client = await pool.connect();
  let connectorRun;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [Number(runtime.thread_id), requestId]);
    const existing = await client.query(
      `SELECT id, status FROM agent_connector_runs
       WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3 AND request_id = $4 FOR UPDATE`,
      [Number(runtime.thread_id), runtime.connector_id, ownerUserId, requestId]
    );
    if (existing.rows[0]) {
      await client.query('ROLLBACK');
      throw Object.assign(new Error('运行标识冲突'), { userFacing: true });
    }
    const busy = await client.query(
      `SELECT request_id FROM agent_connector_runs
       WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3 AND status = 'running' FOR UPDATE`,
      [Number(runtime.thread_id), runtime.connector_id, ownerUserId]
    );
    if (busy.rows[0]) {
      await client.query('ROLLBACK');
      throw Object.assign(new Error('Agent 会话正在执行其他任务'), { userFacing: true });
    }
    const unreviewed = await client.query(
      `SELECT request_id FROM agent_connector_runs
       WHERE thread_id = $1 AND connector_id = $2 AND user_id = $3
         AND status = 'interrupted' AND reviewed_at IS NULL ORDER BY id DESC LIMIT 1`,
      [Number(runtime.thread_id), runtime.connector_id, ownerUserId]
    );
    if (unreviewed.rows[0]) {
      await client.query('ROLLBACK');
      throw Object.assign(new Error('Agent 上次运行异常中断，需由 Agent 主人在 Blora Agent 中核查后继续'), { userFacing: true });
    }
    connectorRun = (await client.query(
      `INSERT INTO agent_connector_runs (thread_id, connector_id, user_id, trigger_user_id, request_id, status, prompt_digest)
       VALUES ($1, $2, $3, $4, $5, 'running', $6) RETURNING *`,
      [Number(runtime.thread_id), runtime.connector_id, ownerUserId, triggerUserId, requestId, digest]
    )).rows[0];
    await client.query(
      `INSERT INTO agent_messages (thread_id, role, content, sender_user_id) VALUES ($1, 'user', $2, $3)`,
      [Number(runtime.thread_id), prompt, triggerUserId]
    );
    await client.query(`UPDATE agent_threads SET updated_at = now() WHERE id = $1`, [Number(runtime.thread_id)]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') throw Object.assign(new Error('Agent 会话正在执行其他任务'), { userFacing: true });
    throw error;
  } finally {
    client.release();
  }

  // 2) 先挂桥接 + 登记活动运行，再向连接器发起 runs.start（避免漏掉早期事件）
  ensureThreadBridge(gid, runtime.thread_id, agent.id, runtime.connector_id);
  const entry = registerConnectorRun({
    requestId,
    groupId: gid,
    runId: run.id,
    assistantMessageId,
    agentId: agent.id,
    triggerUserId: run.user_id,
    triggerMessageId: run.trigger_message_id,
    threadId: runtime.thread_id,
    connectorId: runtime.connector_id,
    connectorRunId: connectorRun.id
  });

  const permission = groupRunPermission(runtime.permission_mode);
  const model = typeof runtime.thread_model_id === 'string' && runtime.thread_model_id.trim() ? runtime.thread_model_id.trim() : '';
  const params = {
    sessionId: runtime.daemon_session_id,
    requestId,
    prompt,
    permission
  };
  if (model) params.model = model;

  try {
    const result = await hub.request(runtime.connector_id, 'runs.start', params);
    if (!['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(result?.status)) {
      throw Object.assign(new Error('连接器返回无效运行状态'), { userFacing: true });
    }
    const updated = await pool.query(
      `UPDATE agent_connector_runs
       SET run_id = COALESCE($1, run_id),
           status = CASE WHEN status = 'running' THEN $2::VARCHAR ELSE status END,
           last_sequence = GREATEST(last_sequence, $3),
           updated_at = now()
       WHERE id = $4 RETURNING status, run_id, last_sequence`,
      [isSafeId(result.runId) ? result.runId : null, result.status,
        Number.isSafeInteger(result.lastSequence) ? result.lastSequence : 0, connectorRun.id]
    );
    const effectiveStatus = updated.rows[0]?.status || result.status;
    if (effectiveStatus === 'running') {
      if (isSafeId(result.runId)) {
        entry.externalRunId = result.runId;
        runsByExternal.set(`${entry.threadId}:${result.runId}`, requestId);
      }
      hub.watchRun(runtime.connector_id, entry.threadId, runtime.daemon_session_id,
        updated.rows[0]?.run_id || (isSafeId(result.runId) ? result.runId : null)).catch(() => {});
      return;
    }
    await finalizeConnectorRun(entry, effectiveStatus);
  } catch (error) {
    dropConnectorRunEntry(entry);
    await pool.query(
      `UPDATE agent_connector_runs SET status = 'failed', updated_at = now() WHERE id = $1 AND status = 'running'`,
      [connectorRun.id]
    ).catch(() => {});
    if (error?.userFacing) throw error;
    logError('start', error);
    const offline = error?.code === 'connector_offline';
    throw Object.assign(new Error(offline ? 'Agent 当前离线，无法运行' : 'Agent 启动失败'), { userFacing: true });
  }
}

/**
 * 由群取消接口调用：向连接器请求取消运行。返回 { ok, status } 或抛错。
 */
async function cancelConnectorGroupRun(groupId, run) {
  const runtime = await loadAgentRuntime(run.agent_id, groupId);
  if (!runtime || runtime.kind !== 'connector' || !runtime.connector_id || !runtime.daemon_session_id) {
    return { ok: false, status: 409, code: 'agent_unavailable', message: 'Agent 不可用' };
  }
  if (!hub.isOnline(runtime.connector_id)) {
    return { ok: false, status: 409, code: 'agent_offline', message: 'Agent 当前离线，无法取消' };
  }
  try {
    const result = await hub.request(runtime.connector_id, 'runs.cancel', {
      sessionId: runtime.daemon_session_id,
      requestId: run.request_id
    });
    if (result?.cancelled !== true) {
      return { ok: false, status: 502, code: 'cancel_not_confirmed', message: '连接器未确认取消' };
    }
    // 与个人连接器路由一致：把账本标为 cancelled 并经 hub 发布终态，
    // 桥接监听到 run.status 后完成群内消息镜像。
    await pool.query(
      `UPDATE agent_connector_runs SET status = 'cancelled', run_id = COALESCE($1, run_id), updated_at = now()
       WHERE thread_id = $2 AND connector_id = $3 AND request_id = $4 AND status = 'running'`,
      [isSafeId(result.runId) ? result.runId : null, runtime.thread_id, runtime.connector_id, run.request_id]
    ).catch(() => {});
    hub.publish(Number(runtime.thread_id), {
      kind: 'run.status',
      threadId: Number(runtime.thread_id),
      requestId: run.request_id,
      status: 'cancelled',
      runId: result.runId || null
    });
    return { ok: true, status: 'cancelling' };
  } catch (error) {
    logError('cancel', error);
    return {
      ok: false,
      status: error?.status && error.status >= 400 && error.status < 600 ? error.status : 502,
      code: error?.code || 'cancel_failed',
      message: error?.code === 'connector_offline' ? 'Agent 当前离线，无法取消' : '取消运行失败'
    };
  }
}

// ---- 审批 ----

async function listGroupApprovals(groupId) {
  const rows = await pool.query(
    `SELECT a.id AS agent_id, a.connector_id, a.thread_id, a.display_name, t.daemon_session_id
     FROM agent_group_agents a
     JOIN agent_threads t ON t.id = a.thread_id
     WHERE a.group_id = $1 AND a.kind = 'connector' AND a.status = 'active'
       AND a.connector_id IS NOT NULL AND t.daemon_session_id IS NOT NULL`,
    [Number(groupId)]
  );
  const approvals = [];
  for (const row of rows.rows) {
    if (!hub.isOnline(row.connector_id)) continue;
    try {
      const result = await hub.request(row.connector_id, 'pending.list', { sessionId: row.daemon_session_id });
      const list = Array.isArray(result?.approvals) ? result.approvals : [];
      for (const item of list) {
        if (!item || !isSafeId(item.approvalId)) continue;
        let triggerUserId = null;
        const connectorRunId = typeof item.runId === 'string' ? item.runId : '';
        if (connectorRunId) {
          const ledger = await pool.query(
            `SELECT trigger_user_id FROM agent_connector_runs
             WHERE thread_id = $1 AND connector_id = $2 AND run_id = $3
             ORDER BY id DESC LIMIT 1`,
            [Number(row.thread_id), row.connector_id, connectorRunId]
          ).catch(() => ({ rows: [] }));
          if (ledger.rows[0]?.trigger_user_id != null) triggerUserId = Number(ledger.rows[0].trigger_user_id);
        }
        approvals.push({
          agentId: Number(row.agent_id),
          agentName: row.display_name,
          approvalId: item.approvalId,
          connectorRunId: connectorRunId || null,
          triggerUserId,
          capability: String(item.capability || ''),
          summary: String(item.summary || '')
        });
      }
    } catch (error) {
      logError('pending', error);
    }
  }
  return approvals;
}

/**
 * 判断某成员是否可处理指定 Agent 的审批。
 * - owner：审批策略属主为 agent owner；Agent 主人总是可以处理；
 * - trigger：本次运行的触发者可以处理；
 * - any：任意群成员可以处理。
 * @returns {Promise<{ allowed: boolean, runtime?: object, reason?: string }>}
 */
async function canResolveApproval(groupId, agentId, approvalPolicy, userId, { runId = null, connectorRunId = null } = {}) {
  const runtime = await loadAgentRuntime(agentId, groupId);
  if (!runtime || runtime.kind !== 'connector' || runtime.status !== 'active') {
    return { allowed: false, reason: 'Agent 不在群中' };
  }
  if (Number(runtime.owner_user_id) === Number(userId) || Number(runtime.connector_user_id) === Number(userId)) {
    return { allowed: true, runtime };
  }
  if (approvalPolicy === 'any') return { allowed: true, runtime };
  if (approvalPolicy === 'trigger') {
    const ledger = await pool.query(
      `SELECT trigger_user_id FROM agent_connector_runs
       WHERE thread_id = $1 AND connector_id = $2
         AND (($3::varchar IS NOT NULL AND run_id = $3) OR ($4::varchar IS NOT NULL AND request_id = $4))
       ORDER BY id DESC LIMIT 1`,
      [Number(runtime.thread_id), runtime.connector_id, connectorRunId, runId]
    );
    if (ledger.rows[0] && Number(ledger.rows[0].trigger_user_id) === Number(userId)) {
      return { allowed: true, runtime };
    }
  }
  return { allowed: false, runtime };
}

module.exports = {
  ensureGroupBridge,
  ensureThreadBridge,
  detachThreadBridge,
  startConnectorGroupRun,
  cancelConnectorGroupRun,
  listGroupApprovals,
  canResolveApproval,
  loadAgentRuntime,
  agentRuntimeProblem,
  groupRunPermission,
  _activeRuns: activeRuns
};
