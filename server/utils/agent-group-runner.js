'use strict';

// Blora Agent 群聊的后台生成 runner。
// - 同群串行：agent_group_runs 表 + 唯一部分索引保证同一时刻只有一条 running；
// - 触发者付费：run.user_id 是触发消息的发送者，模型权限与积分都按该用户校验/扣除；
// - 流式增量经 agent-group-bus 实时发布，完成后与扣点在同一个事务里落库；
// - 生成不依赖 HTTP 连接，页面关闭后仍会继续完成并落库。

const { pool } = require('../models/database');
const Logger = require('../logger');
const { bus } = require('./agent-group-bus');
const { buildGroupModelMessages, CLOUD_AGENT } = require('./agent-group-logic');
const { streamChatReply } = require('./playground-chat-core');
const { recordAgentUsage, logAgentError } = require('./agent-billing');
const { resolveAuthorizedModelConfig } = require('./resolved-model-access');
const { ensureGroupBridge, startConnectorGroupRun } = require('./agent-group-connector');

const GROUP_AGENTS = [CLOUD_AGENT];
const RUN_ADVISORY_NAMESPACE = 7301; // pg_advisory_xact_lock 的固定命名空间
const DELTA_FLUSH_MS = 50;

const workers = new Map();      // groupId -> { wake, promise }
const activeRuns = new Map();   // runId -> AbortController

function redactErrorText(text) {
  return String(text || '')
    .replace(/\b(?:sk|key|tok)-[A-Za-z0-9_\-]{8,}\b/g, '[redacted]')
    .slice(0, 500);
}

function publish(groupId, payload) {
  bus.publish(Number(groupId), payload);
}

/**
 * 调度某群的生成队列。重复调用安全；同一群同一时刻只有一个处理循环。
 */
function enqueueGroup(groupId) {
  const id = Number(groupId);
  if (!Number.isSafeInteger(id) || id < 1) return Promise.resolve();
  const existing = workers.get(id);
  if (existing) {
    existing.wake = true;
    return existing.promise;
  }
  const state = { wake: false, promise: null };
  workers.set(id, state);
  state.promise = (async () => {
    try {
      while (true) {
        state.wake = false;
        const worked = await processNextRun(id).catch(async (error) => {
          logAgentError('group runner', error);
          // 避免数据库异常时紧密重试
          await new Promise(resolve => { const timer = setTimeout(resolve, 250); timer.unref?.(); });
          return false;
        });
        if (worked) continue;
        if (state.wake) continue;
        // 退出前再确认一次，避免与并发入队产生竞态丢消息。
        const pending = await pool.query(
          `SELECT 1 FROM agent_group_runs WHERE group_id = $1 AND status = 'queued' LIMIT 1`,
          [id]
        ).catch(() => ({ rows: [] }));
        if (pending.rows.length) continue;
        break;
      }
    } finally {
      if (workers.get(id) === state) workers.delete(id);
      if (state.wake) setImmediate(() => { void enqueueGroup(id); });
    }
  })();
  return state.promise;
}

async function claimNextRun(groupId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [RUN_ADVISORY_NAMESPACE, Number(groupId)]);
    const running = await client.query(
      `SELECT 1 FROM agent_group_runs WHERE group_id = $1 AND status = 'running' LIMIT 1`,
      [groupId]
    );
    if (running.rows.length) {
      await client.query('COMMIT');
      return null;
    }
    const next = await client.query(
      `SELECT * FROM agent_group_runs WHERE group_id = $1 AND status = 'queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [groupId]
    );
    if (!next.rows[0]) {
      await client.query('COMMIT');
      return null;
    }
    const run = next.rows[0];
    const created = await client.query(
      `INSERT INTO agent_group_messages (group_id, sender_type, content, status, reply_to_message_id, model_id, agent_id)
       VALUES ($1, 'assistant', '', 'streaming', $2, $3, $4) RETURNING id`,
      [groupId, run.trigger_message_id, run.model_id, run.agent_id ?? null]
    );
    const assistantMessageId = Number(created.rows[0].id);
    const claimed = await client.query(
      `UPDATE agent_group_runs
       SET status = 'running', assistant_message_id = $1, error = NULL, updated_at = now()
       WHERE id = $2 RETURNING *`,
      [assistantMessageId, run.id]
    );
    await client.query('COMMIT');
    return { run: claimed.rows[0], assistantMessageId };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function processNextRun(groupId) {
  const claim = await claimNextRun(groupId);
  if (!claim) return false;
  await executeRun(groupId, claim.run, claim.assistantMessageId);
  return true;
}

async function finalizeStopped(groupId, run, assistantMessageId, { status, content, reasoning, error }) {
  const messageStatus = status === 'cancelled' ? 'cancelled' : 'failed';
  const runStatus = status === 'cancelled' ? 'cancelled' : 'failed';
  const errorText = messageStatus === 'failed' ? error : null;
  try {
    await pool.query(
      `UPDATE agent_group_messages
       SET content = $1, reasoning = $2, status = $3, error = $4, updated_at = now()
       WHERE id = $5`,
      [content || '', reasoning || null, messageStatus, errorText, assistantMessageId]
    );
    await pool.query(
      `UPDATE agent_group_runs SET status = $1, error = $2, updated_at = now() WHERE id = $3`,
      [runStatus, errorText, run.id]
    );
  } catch (dbError) {
    logAgentError('group run finalize', dbError);
  }
  publish(groupId, {
    kind: 'assistant.failed',
    groupId: Number(groupId),
    messageId: Number(assistantMessageId),
    runId: Number(run.id),
    triggerMessageId: run.trigger_message_id != null ? Number(run.trigger_message_id) : null,
    agentId: run.agent_id != null ? Number(run.agent_id) : null,
    status: messageStatus,
    content: content || '',
    reasoning: reasoning || '',
    error: errorText
  });
}

async function loadGroupAgent(groupId, agentId) {
  if (agentId == null) return null;
  const result = await pool.query(
    `SELECT id, group_id, kind, display_name, mention_key, owner_user_id, connector_id, thread_id
     FROM agent_group_agents WHERE id = $1 AND group_id = $2`,
    [Number(agentId), Number(groupId)]
  );
  return result.rows[0] || null;
}

// 连接器 Agent 的运行由连接器 daemon 执行（工具/工作区/审批都在主人环境内），
// 群 runner 只负责启动、镜像事件和终态落库；模型费用由 Agent 主人的连接器承担。
async function executeConnectorRun(groupId, run, assistantMessageId, agent) {
  const gid = Number(groupId);
  // 占位：同一群的队列由 agent_group_runs 唯一索引保证串行
  activeRuns.set(Number(run.id), new AbortController());
  try {
    await ensureGroupBridge(gid);
    await startConnectorGroupRun({ groupId: gid, run, assistantMessageId, agent });
  } catch (error) {
    logAgentError('group connector run', error);
    const raw = error?.userFacing ? error.message : 'Agent 启动失败';
    await finalizeStopped(gid, run, assistantMessageId, {
      status: 'failed', content: '', reasoning: '', error: redactErrorText(raw)
    });
  } finally {
    activeRuns.delete(Number(run.id));
  }
}

async function executeRun(groupId, run, assistantMessageId) {
  const gid = Number(groupId);
  let agentRow = null;
  try {
    agentRow = await loadGroupAgent(gid, run.agent_id);
  } catch (error) {
    logAgentError('group agent load', error);
  }
  const agentId = agentRow ? Number(agentRow.id) : null;
  const agentName = agentRow ? agentRow.display_name : null;
  publish(gid, {
    kind: 'assistant.started',
    groupId: gid,
    messageId: Number(assistantMessageId),
    runId: Number(run.id),
    triggerMessageId: run.trigger_message_id != null ? Number(run.trigger_message_id) : null,
    userId: Number(run.user_id),
    modelId: run.model_id,
    agentId,
    agentName
  });
  if (agentRow && agentRow.kind === 'connector') {
    await executeConnectorRun(gid, run, assistantMessageId, agentRow);
    return;
  }

  const controller = new AbortController();
  activeRuns.set(Number(run.id), controller);

  let content = '';
  let reasoning = '';
  let flushedContent = 0;
  let flushedReasoning = 0;
  let flushTimer = null;

  const flushDeltas = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    const nextContent = content.slice(flushedContent);
    const nextReasoning = reasoning.slice(flushedReasoning);
    if (!nextContent && !nextReasoning) return;
    flushedContent = content.length;
    flushedReasoning = reasoning.length;
    publish(gid, {
      kind: 'assistant.delta',
      groupId: gid,
      messageId: Number(assistantMessageId),
      runId: Number(run.id),
      agentId: agentId ?? null,
      content: nextContent,
      reasoning: nextReasoning
    });
  };
  const queueDelta = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(flushDeltas, DELTA_FLUSH_MS);
    flushTimer.unref?.();
  };

  try {
    if (!run.trigger_message_id) throw Object.assign(new Error('触发消息已不存在'), { userFacing: true });
    const modelConfig = await resolveAuthorizedModelConfig(pool, run.user_id, run.model_id, { allowUpstream: true });
    if (!modelConfig) throw Object.assign(new Error('模型不存在、已禁用或当前用户无权使用'), { userFacing: true });
    if ((modelConfig.output_kind || 'chat') === 'image') throw Object.assign(new Error('请选择对话模型'), { userFacing: true });

    const [groupResult, history] = await Promise.all([
      pool.query(
        `SELECT g.id, g.name, g.system_prompt,
                COALESCE(json_agg(json_build_object('id', u.id, 'username', u.username, 'display_name', u.display_name) ORDER BY m.joined_at)
                  FILTER (WHERE u.id IS NOT NULL), '[]'::json) AS members
         FROM agent_groups g
         LEFT JOIN agent_group_members m ON m.group_id = g.id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE g.id = $1
         GROUP BY g.id`,
        [gid]
      ),
      pool.query(
        `SELECT id, sender_type, sender_user_id, content, status
         FROM agent_group_messages WHERE group_id = $1 AND id < $2 ORDER BY id`,
        [gid, assistantMessageId]
      )
    ]);
    const group = groupResult.rows[0];
    if (!group) throw Object.assign(new Error('群聊不存在或已删除'), { userFacing: true });
    const messages = buildGroupModelMessages({ group, messages: history.rows, members: group.members || [] });
    if (!messages.some(message => message.role === 'user')) {
      throw Object.assign(new Error('没有可回复的消息'), { userFacing: true });
    }

    const outcome = await streamChatReply({
      modelConfig,
      model: modelConfig.upstream_model_id || modelConfig.id,
      requestedModel: run.model_id,
      requestBody: { messages, temperature: 1, max_tokens: 4096, thinking: true, stream: true },
      signal: controller.signal,
      onDelta: (delta) => {
        if (delta.content) content += delta.content;
        if (delta.reasoning_content) reasoning += delta.reasoning_content;
        queueDelta();
      }
    });

    if (outcome.status === 'completed') {
      flushDeltas();
      const promptTokens = Number(outcome.normalized?.promptTokens || 0);
      const completionTokens = Number(outcome.normalized?.completionTokens || 0);
      await recordAgentUsage({
        userId: run.user_id,
        modelConfig,
        requestType: 'agent_group',
        promptTokens,
        completionTokens,
        req: { headers: {} },
        identity: outcome.identity || {},
        requestBody: null,
        persist: async (client) => {
          await client.query(
            `UPDATE agent_group_messages
             SET content = $1, reasoning = $2, status = 'complete', error = NULL, updated_at = now()
             WHERE id = $3`,
            [content, reasoning || null, assistantMessageId]
          );
          await client.query(
            `UPDATE agent_group_runs SET status = 'succeeded', error = NULL, updated_at = now() WHERE id = $1`,
            [run.id]
          );
        }
      });
      publish(gid, {
        kind: 'assistant.completed',
        groupId: gid,
        messageId: Number(assistantMessageId),
        runId: Number(run.id),
        triggerMessageId: run.trigger_message_id != null ? Number(run.trigger_message_id) : null,
        agentId: agentId ?? null,
        agentName: agentName ?? null,
        modelId: run.model_id,
        content,
        reasoning,
        usage: { promptTokens, completionTokens }
      });
    } else if (outcome.status === 'aborted' || controller.signal.aborted) {
      flushDeltas();
      await finalizeStopped(gid, run, assistantMessageId, { status: 'cancelled', content, reasoning, error: null });
    } else {
      flushDeltas();
      const reason = outcome.status === 'timeout' ? '模型响应超时' : '模型生成失败';
      await finalizeStopped(gid, run, assistantMessageId, { status: 'failed', content, reasoning, error: reason });
    }
  } catch (error) {
    flushDeltas();
    if (controller.signal.aborted) {
      await finalizeStopped(gid, run, assistantMessageId, { status: 'cancelled', content, reasoning, error: null });
    } else {
      const raw = error?.userFacing ? error.message : (error?.billingFailure ? error.message : (error?.message || '生成失败'));
      logAgentError('group run', error);
      await finalizeStopped(gid, run, assistantMessageId, {
        status: 'failed', content, reasoning, error: redactErrorText(raw || '生成失败')
      });
    }
  } finally {
    if (flushTimer) clearTimeout(flushTimer);
    activeRuns.delete(Number(run.id));
  }
}

/** 中止一个正在运行的 run（取消接口调用）。返回是否找到活动的运行控制器。 */
function abortActiveRun(runId) {
  const controller = activeRuns.get(Number(runId));
  if (!controller) return false;
  controller.abort(new DOMException('cancelled', 'AbortError'));
  return true;
}

/**
 * 服务启动后恢复：遗留的 running 运行无法继续，标为 failed；
 * 仍有 queued 的群重新调度。
 */
async function recoverAgentGroupRuns() {
  try {
    const tables = await pool.query("SELECT to_regclass('public.agent_group_runs') AS name");
    if (!tables.rows[0]?.name) return;
    await pool.query(
      `WITH stale AS (
         UPDATE agent_group_runs
         SET status = 'failed', error = '服务重启中断', updated_at = now()
         WHERE status = 'running'
         RETURNING assistant_message_id
       )
       UPDATE agent_group_messages
       SET status = 'failed', error = '服务重启中断', updated_at = now()
       WHERE id IN (SELECT assistant_message_id FROM stale WHERE assistant_message_id IS NOT NULL)`
    );
    const queued = await pool.query(`SELECT DISTINCT group_id FROM agent_group_runs WHERE status = 'queued'`);
    for (const row of queued.rows) {
      enqueueGroup(row.group_id).catch(error => logAgentError('group recovery', error));
    }
    if (queued.rows.length) Logger.info(`[Blora Agent 群聊] 启动恢复：重新调度 ${queued.rows.length} 个群的排队回复`);
  } catch (error) {
    logAgentError('group recovery', error);
  }
}

module.exports = {
  GROUP_AGENTS,
  enqueueGroup,
  abortActiveRun,
  recoverAgentGroupRuns
};
