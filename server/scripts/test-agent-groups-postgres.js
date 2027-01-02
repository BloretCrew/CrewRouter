'use strict';

// Blora Agent 群聊（第一期）集成测试：隔离 PostgreSQL + 假模型流式核心。
// 运行：node server/scripts/test-agent-groups-postgres.js
// 需要本机可执行 initdb / pg_ctl（同 test-agent-connector-hub.js 的隔离集群约定）。

const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const state = {
  authorized: new Map(),   // userId -> Set(modelId)
  insufficient: new Set(),
  chargeFailure: new Set(),
  charges: [],
  replyCalls: [],
  nextReplies: [],
  deltaDelayMs: 0,
  hangReply: false,
  replyFailure: false,
  activeReplies: 0,
  maxConcurrentReplies: 0,
  errors: []
};

let pool = null;

const noop = () => {};
const loggerMock = { info: noop, warn: noop, error: noop, debug: noop, stream: noop };

const mocks = new Map();
const mock = (relative, exports) => mocks.set(path.resolve(__dirname, '..', relative), exports);

function installMocks() {
  mock('models/database.js', { pool });
  mock('logger.js', loggerMock);
  mock('middleware/auth.js', {
    requireAuth(req, res, next) {
      const userId = Number(req.headers['x-test-user'] || 0);
      if (!userId) return res.status(401).json({ error: '请先登录' });
      req.authUser = { id: userId };
      return next();
    },
    requireAdmin(req, res, next) { return next(); }
  });
  mock('utils/points-deduct.js', {
    canConsumePoints: async ({ userId }) => !state.insufficient.has(Number(userId))
  });
  mock('utils/resolved-model-access.js', {
    resolveAuthorizedModelConfig: async (_db, userId, modelId) => {
      const allowed = state.authorized.get(Number(userId));
      if (!allowed || !allowed.has(String(modelId))) return null;
      return {
        id: String(modelId),
        name: String(modelId),
        provider: 'test-provider',
        upstream_model_id: String(modelId),
        output_kind: 'chat',
        model_multiplier: 1
      };
    }
  });
  mock('utils/agent-billing.js', {
    async recordAgentUsage(options) {
      const { userId, modelConfig, requestType, promptTokens, completionTokens, persist } = options;
      state.charges.push({
        userId: Number(userId), modelId: modelConfig.id, requestType, promptTokens, completionTokens
      });
      if (state.chargeFailure.has(Number(userId))) {
        throw Object.assign(new Error('积分不足'), { billingFailure: true, status: 402 });
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (persist) await persist(client);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { client.release(); }
      return 1;
    },
    async assertHasBalance() { return { ok: true }; },
    logAgentError(scope, error) { state.errors.push(`${scope}: ${error?.message || error}`); }
  });
  mock('utils/playground-chat-core.js', {
    async streamChatReply(options) {
      const { modelConfig, model, requestBody, signal, onDelta } = options;
      state.replyCalls.push({
        modelId: modelConfig.id,
        model,
        messages: JSON.parse(JSON.stringify(requestBody.messages || []))
      });
      state.activeReplies += 1;
      state.maxConcurrentReplies = Math.max(state.maxConcurrentReplies, state.activeReplies);
      const base = {
        stream: true, reasoning: '', normalized: null, finishReason: null,
        identity: {}, provider: 'test-provider', model
      };
      try {
        const lastUser = [...(requestBody.messages || [])].reverse().find(message => message.role === 'user');
        const snippet = String(lastUser?.content || '').slice(0, 40);
        const text = state.nextReplies.shift() || `回复：${snippet}`;
        {
          if (state.hangReply) {
            onDelta({ content: '部分' });
            await new Promise((resolve) => {
              if (signal.aborted) return resolve();
              signal.addEventListener('abort', resolve, { once: true });
            });
            return { ...base, status: 'aborted', content: '部分' };
          }
          if (state.deltaDelayMs) await sleep(state.deltaDelayMs);
          if (signal.aborted) return { ...base, status: 'aborted', content: '' };
          if (state.replyFailure) return { ...base, status: 'failed', content: '' };
          const half = Math.max(1, Math.ceil(text.length / 2));
          onDelta({ content: text.slice(0, half) });
          onDelta({ reasoning_content: '思考片段' });
          if (state.deltaDelayMs) await sleep(state.deltaDelayMs);
          if (signal.aborted) return { ...base, status: 'aborted', content: text.slice(0, half) };
          onDelta({ content: text.slice(half) });
          return {
            ...base,
            status: 'completed',
            content: text,
            reasoning: '思考片段',
            normalized: { promptTokens: 11, completionTokens: 7 },
            finishReason: 'stop',
            identity: { requested_model: model, resolved_model: model, response_model: model }
          };
        }
      } finally {
        state.activeReplies -= 1;
      }
    }
  });
}

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  const resolved = Module._resolveFilename(request, parent, isMain);
  if (mocks.has(resolved)) return mocks.get(resolved);
  return originalLoad.call(this, request, parent, isMain);
};

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function waitFor(predicate, label, timeoutMs = 6000) {
  const started = Date.now();
  while (true) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`wait timeout: ${label}`);
    await sleep(15);
  }
}

async function main() {
  const cluster = createIsolatedPostgres('agent-groups');
  pool = new Pool({ ...cluster.connection, max: 8 });
  installMocks();
  const { ensureAgentGroupSchema } = require('../utils/agent-group-schema');
  // 第二期：群路由/runner 引用连接器 hub 与桥接模块，离线环境无 ws 时给出最小桩，
  // 保证第一期用例只走云端路径。
  mock('utils/agent-connector-hub.js', {
    hub: {
      isOnline: () => false,
      subscribe: () => () => {},
      publish: () => {},
      watchRun: async () => null,
      request: async () => { throw Object.assign(new Error('连接器当前离线'), { code: 'connector_offline', status: 409 }); }
    }
  });
  const express = require('express');
  const groupsRouter = require('../routes/agent-groups');
  const runner = require('../utils/agent-group-runner');

  await pool.query(`
    CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      username VARCHAR(100) NOT NULL,
      display_name VARCHAR(255),
      balance INTEGER NOT NULL DEFAULT 1000,
      team_id INTEGER
    );
    INSERT INTO users (id, username, display_name) VALUES
      (1, 'alice', 'Alice'), (2, 'bob', NULL), (3, 'carol', NULL), (4, 'dave', NULL), (5, 'erin', NULL);
    SELECT setval(pg_get_serial_sequence('users', 'id'), 5);
  `);
  await ensureAgentGroupSchema(pool);

  state.authorized.set(1, new Set(['m1', 'm2']));
  for (const id of [2, 3, 4, 5]) state.authorized.set(id, new Set(['m1']));

  const app = express();
  app.use(express.json());
  app.use('/api/agent/groups', groupsRouter);
  const server = require('node:http').createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(method, urlPath, { user, body } = {}) {
    const headers = {};
    if (user) headers['x-test-user'] = String(user);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${urlPath}`, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* 非 JSON */ }
    return { status: response.status, body: json };
  }

  const groupsBase = '/api/agent/groups';
  const A = 1, B = 2, C = 3, D = 4, E = 5;

  try {
    // ---------- 1. 创建与列表 ----------
    const created = await request('POST', groupsBase, { user: A, body: { name: '测试群' } });
    assert.equal(created.status, 201);
    const groupId = created.body.group.id;
    assert.equal(created.body.group.role, 'owner');
    const listA = await request('GET', groupsBase, { user: A });
    assert.equal(listA.status, 200);
    assert.equal(listA.body.length, 1);
    assert.equal(listA.body[0].memberCount, 1);
    const listB = await request('GET', groupsBase, { user: B });
    assert.equal(listB.body.length, 0);
    const badName = await request('POST', groupsBase, { user: A, body: { name: '  ' } });
    assert.equal(badName.status, 400);

    // ---------- 2. 非成员一律 404 ----------
    assert.equal((await request('GET', `${groupsBase}/${groupId}`, { user: B })).status, 404);
    assert.equal((await request('GET', `${groupsBase}/${groupId}/messages`, { user: B })).status, 404);
    assert.equal((await request('POST', `${groupsBase}/${groupId}/messages`, { user: B, body: { content: 'hi' } })).status, 404);
    assert.equal((await request('PATCH', `${groupsBase}/${groupId}`, { user: B, body: { name: 'x' } })).status, 404);
    assert.equal((await request('GET', `${groupsBase}/${groupId}/events`, { user: B })).status, 404);

    // ---------- 3. 按用户名拉人 ----------
    let res = await request('POST', `${groupsBase}/${groupId}/members`, { user: A, body: { username: 'bob' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.member.userId, B);
    assert.equal(res.body.member.role, 'member');
    res = await request('POST', `${groupsBase}/${groupId}/members`, { user: A, body: { username: 'bob' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.alreadyMember, true);
    assert.equal((await request('POST', `${groupsBase}/${groupId}/members`, { user: A, body: { username: 'nobody' } })).status, 404);
    assert.equal((await request('POST', `${groupsBase}/${groupId}/members`, { user: A, body: { username: 'alice' } })).status, 400);
    // 普通成员也可以拉人
    res = await request('POST', `${groupsBase}/${groupId}/members`, { user: B, body: { username: 'carol' } });
    assert.equal(res.status, 201);

    // ---------- 4. 群设置权限 ----------
    assert.equal((await request('PATCH', `${groupsBase}/${groupId}`, { user: B, body: { name: 'x' } })).status, 403);
    res = await request('PATCH', `${groupsBase}/${groupId}`, {
      user: A,
      body: { name: '测试群改', triggerMode: 'mention', defaultModelId: 'm1', systemPrompt: '自定义提示' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.group.name, '测试群改');
    assert.equal(res.body.group.defaultModelId, 'm1');
    assert.equal(res.body.group.systemPrompt, '自定义提示');
    assert.equal((await request('PATCH', `${groupsBase}/${groupId}`, { user: A, body: { defaultModelId: 'm9' } })).status, 403);
    assert.equal((await request('PATCH', `${groupsBase}/${groupId}`, { user: A, body: { triggerMode: 'bogus' } })).status, 400);

    // ---------- 5. 普通消息不触发；@Blora 触发并记在触发者名下 ----------
    res = await request('POST', `${groupsBase}/${groupId}/messages`, {
      user: B, body: { content: '大家早上好', clientMessageId: 'c-b-1' }
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.run, null);
    assert.equal(res.body.message.senderName, 'bob');
    const firstMessageId = res.body.message.id;
    const duplicate = await request('POST', `${groupsBase}/${groupId}/messages`, {
      user: B, body: { content: '大家早上好', clientMessageId: 'c-b-1' }
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.message.id, firstMessageId);
    assert.equal((await request('POST', `${groupsBase}/${groupId}/messages`, { user: C, body: { content: '你好' } })).status, 201);

    res = await request('POST', `${groupsBase}/${groupId}/messages`, {
      user: B, body: { content: '@Blora 帮我看看', model: 'm999' }
    });
    assert.equal(res.status, 403);

    res = await request('POST', `${groupsBase}/${groupId}/messages`, {
      user: B, body: { content: '@Blora 帮我看看', clientMessageId: 'c-b-mention' }
    });
    assert.equal(res.status, 201);
    assert.ok(res.body.run);
    assert.equal(res.body.run.status, 'queued');
    assert.equal(res.body.run.userId, B);

    await waitFor(async () => {
      const messages = (await request('GET', `${groupsBase}/${groupId}/messages`, { user: A })).body.messages;
      return messages.find(message => message.senderType === 'assistant' && message.status === 'complete');
    }, 'first assistant reply');

    const messagesAfterFirst = (await request('GET', `${groupsBase}/${groupId}/messages`, { user: A })).body.messages;
    const firstReply = messagesAfterFirst.find(message => message.senderType === 'assistant' && message.status === 'complete');
    assert.equal(firstReply.content, '回复：【bob】@Blora 帮我看看');
    assert.equal(firstReply.reasoning, '思考片段');
    assert.equal(state.charges.length, 1);
    assert.deepEqual(
      { userId: state.charges[0].userId, modelId: state.charges[0].modelId, requestType: state.charges[0].requestType },
      { userId: B, modelId: 'm1', requestType: 'agent_group' }
    );
    const call = state.replyCalls[state.replyCalls.length - 1];
    assert.match(call.messages[0].content, /测试群改/);
    assert.match(call.messages[0].content, /群成员：Alice、bob、carol/);
    assert.match(call.messages[0].content, /自定义提示/);
    assert.match(call.messages[call.messages.length - 1].content, /【bob】@Blora 帮我看看/);
    assert.match(call.messages[1].content, /【Alice】?|大家好|大家早上好/);

    // B 无权使用 m2；A 可以
    assert.equal((await request('POST', `${groupsBase}/${groupId}/messages`, { user: B, body: { content: '@Blora x', model: 'm2' } })).status, 403);
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora hi', model: 'm2' } });
    assert.equal(res.status, 201);
    await waitFor(async () => {
      const messages = (await request('GET', `${groupsBase}/${groupId}/messages`, { user: A })).body.messages;
      return messages.filter(message => message.senderType === 'assistant' && message.status === 'complete').length === 2;
    }, 'second assistant reply by A');
    assert.equal(state.charges.length, 2);
    assert.equal(state.charges[1].userId, A);
    assert.equal(state.charges[1].modelId, 'm2');

    // ---------- 6. 同群串行排队 ----------
    state.deltaDelayMs = 40;
    const [q1, q2] = await Promise.all([
      request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora 串联一' } }),
      request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora 串联二' } })
    ]);
    assert.ok(q1.body.run && q2.body.run);
    assert.equal(state.maxConcurrentReplies, 1, '同一群同一时刻只能有一个生成');
    await waitFor(async () => {
      const messages = (await request('GET', `${groupsBase}/${groupId}/messages`, { user: A })).body.messages;
      return messages.filter(message => message.senderType === 'assistant' && message.status === 'complete').length === 4;
    }, 'serial queue replies', 8000);
    const serialMessages = (await request('GET', `${groupsBase}/${groupId}/messages`, { user: A })).body.messages.filter(m => m.senderType === 'assistant' && m.status === 'complete');
    assert.match(serialMessages[2].content, /串联一/);
    assert.match(serialMessages[3].content, /串联二/);
    state.deltaDelayMs = 0;

    // ---------- 7. 余额不足前置拒绝 ----------
    state.insufficient.add(B);
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: B, body: { content: '@Blora 没钱了' } });
    assert.equal(res.status, 402);
    state.insufficient.delete(B);

    // ---------- 8. 取消排队中的 run ----------
    state.deltaDelayMs = 200;
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora 慢一点' } });
    const slowRun = res.body.run;
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora 排队的' } });
    const queuedRun = res.body.run;
    assert.equal(queuedRun.status, 'queued');
    res = await request('POST', `${groupsBase}/${groupId}/runs/${queuedRun.id}/cancel`, { user: A });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'cancelled');
    await waitFor(async () => {
      const messages = (await request('GET', `${groupsBase}/${groupId}/messages`, { user: A })).body.messages;
      return messages.filter(message => message.senderType === 'assistant' && message.status === 'complete').length === 5;
    }, 'slow run finishes');
    await sleep(120);
    const queuedRow = await pool.query('SELECT status, assistant_message_id FROM agent_group_runs WHERE id = $1', [queuedRun.id]);
    assert.equal(queuedRow.rows[0].status, 'cancelled');
    assert.equal(queuedRow.rows[0].assistant_message_id, null);
    assert.equal(state.replyCalls.some(call => JSON.stringify(call.messages).includes('排队的')), false);
    state.deltaDelayMs = 0;

    // ---------- 9. 取消运行中的 run ----------
    state.hangReply = true;
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora 卡住' } });
    const hangingRun = res.body.run;
    await waitFor(async () => {
      const messages = (await request('GET', `${groupsBase}/${groupId}/messages`, { user: A })).body.messages;
      return messages.find(message => message.senderType === 'assistant' && message.status === 'streaming');
    }, 'streaming message exists');
    const chargesBeforeCancel = state.charges.length;
    res = await request('POST', `${groupsBase}/${groupId}/runs/${hangingRun.id}/cancel`, { user: A });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'cancelling');
    await waitFor(async () => {
      const row = await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [hangingRun.id]);
      return row.rows[0].status === 'cancelled';
    }, 'hanging run cancelled');
    const cancelledMessage = await pool.query('SELECT status, content FROM agent_group_messages WHERE id = (SELECT assistant_message_id FROM agent_group_runs WHERE id = $1)', [hangingRun.id]);
    assert.equal(cancelledMessage.rows[0].status, 'cancelled');
    assert.equal(cancelledMessage.rows[0].content, '部分');
    assert.equal(state.charges.length, chargesBeforeCancel, '取消的运行不计费');
    state.hangReply = false;

    // 权限：只有触发者或群主能取消
    state.hangReply = true;
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora 群主取消测试' } });
    const ownerCancelRun = res.body.run;
    await waitFor(async () => {
      const row = await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [ownerCancelRun.id]);
      return row.rows[0].status === 'running';
    }, 'owner cancel test run running');
    assert.equal((await request('POST', `${groupsBase}/${groupId}/runs/${ownerCancelRun.id}/cancel`, { user: B })).status, 403);
    assert.equal((await request('POST', `${groupsBase}/${groupId}/runs/${ownerCancelRun.id}/cancel`, { user: E })).status, 404);
    assert.equal((await request('POST', `${groupsBase}/${groupId}/runs/${ownerCancelRun.id}/cancel`, { user: A })).status, 200);
    await waitFor(async () => {
      const row = await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [ownerCancelRun.id]);
      return row.rows[0].status === 'cancelled';
    }, 'owner cancelled run');
    state.hangReply = false;

    // ---------- 10. 结算失败 / 回复失败 ----------
    state.chargeFailure.add(A);
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora 计费失败' } });
    await waitFor(async () => {
      const row = await pool.query('SELECT status, error FROM agent_group_runs WHERE id = $1', [res.body.run.id]);
      return row.rows[0].status === 'failed';
    }, 'billing failure run failed');
    assert.equal(state.charges.length >= 1, true);
    state.chargeFailure.delete(A);
    state.replyFailure = true;
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora 回复失败' } });
    await waitFor(async () => {
      const row = await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [res.body.run.id]);
      return row.rows[0].status === 'failed';
    }, 'reply failure run failed');
    state.replyFailure = false;

    // ---------- 11. 已读游标 ----------
    const maxMessageId = (await pool.query('SELECT MAX(id) AS id FROM agent_group_messages WHERE group_id = $1', [groupId])).rows[0].id;
    res = await request('POST', `${groupsBase}/${groupId}/read`, { user: B, body: { messageId: maxMessageId } });
    assert.equal(res.status, 200);
    assert.equal(Number(res.body.lastReadMessageId), Number(maxMessageId));
    const listBAfterRead = await request('GET', groupsBase, { user: B });
    assert.equal(listBAfterRead.body.find(g => g.id === groupId).unreadCount, 0);

    // ---------- 12. 邀请码 ----------
    res = await request('POST', `${groupsBase}/${groupId}/invites`, { user: B, body: { expiresHours: 1 } });
    assert.equal(res.status, 201);
    const code1 = res.body.code;
    const preview = await request('GET', `${groupsBase}/invites/${encodeURIComponent(code1)}`, { user: D });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.groupId, groupId);
    const inviteRow = await pool.query('SELECT code_hash FROM agent_group_invites WHERE id = $1', [res.body.invite.id]);
    assert.notEqual(inviteRow.rows[0].code_hash, code1, '邀请码只存哈希');
    res = await request('POST', `${groupsBase}/join`, { user: D, body: { code: code1 } });
    assert.equal(res.status, 200);
    assert.equal(res.body.groupId, groupId);
    assert.equal((await request('GET', `${groupsBase}/${groupId}`, { user: D })).status, 200);
    // 一次性：E 再用同一个码失败
    assert.equal((await request('POST', `${groupsBase}/join`, { user: E, body: { code: code1 } })).status, 400);
    // 已入群用户用有效码：幂等且不消耗
    res = await request('POST', `${groupsBase}/${groupId}/invites`, { user: A, body: {} });
    const code2 = res.body.code;
    res = await request('POST', `${groupsBase}/join`, { user: D, body: { code: code2 } });
    assert.equal(res.status, 200);
    assert.equal(res.body.alreadyMember, true);
    // 撤销
    res = await request('POST', `${groupsBase}/${groupId}/invites`, { user: A, body: {} });
    const revokeId = res.body.invite.id;
    assert.equal((await request('DELETE', `${groupsBase}/${groupId}/invites/${revokeId}`, { user: A })).status, 200);
    assert.equal((await request('GET', `${groupsBase}/invites/${encodeURIComponent(res.body.code)}`, { user: E })).status, 404);
    assert.equal((await request('POST', `${groupsBase}/join`, { user: E, body: { code: res.body.code } })).status, 400);
    // 过期
    res = await request('POST', `${groupsBase}/${groupId}/invites`, { user: A, body: {} });
    const expiredCode = res.body.code;
    await pool.query(`UPDATE agent_group_invites SET expires_at = now() - interval '1 hour' WHERE id = $1`, [res.body.invite.id]);
    assert.equal((await request('POST', `${groupsBase}/join`, { user: E, body: { code: expiredCode } })).status, 400);
    assert.equal((await request('POST', `${groupsBase}/join`, { user: E, body: { code: 'AAAA-BBBB-CCCC' } })).status, 400);

    // ---------- 13. SSE 事件 ----------
    const sseController = new AbortController();
    const sseEvents = [];
    const sseResponse = await fetch(`${base}${groupsBase}/${groupId}/events?after=0`, {
      headers: { 'x-test-user': String(B) }, signal: sseController.signal
    });
    assert.equal(sseResponse.status, 200);
    const sseReader = sseResponse.body.getReader();
    const decoder = new TextDecoder();
    const ssePump = (async () => {
      let buffer = '';
      try {
        while (true) {
          const chunk = await sseReader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data:')) continue;
              try { sseEvents.push(JSON.parse(line.slice(5).trim())); } catch (_) { /* ignore */ }
            }
          }
        }
      } catch (_) { /* aborted */ }
    })();
    await waitFor(() => sseEvents.some(event => event.kind === 'ready'), 'sse ready');
    await waitFor(() => sseEvents.some(event => event.kind === 'message.snapshot'), 'sse snapshots');
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: 'sse 测试' } });
    await waitFor(() => sseEvents.some(event => event.kind === 'message.created' && event.message.content === 'sse 测试'), 'sse message.created');
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: A, body: { content: '@Blora SSE 回复' } });
    await waitFor(() => sseEvents.some(event => event.kind === 'assistant.completed'), 'sse assistant.completed');
    assert.ok(sseEvents.some(event => event.kind === 'assistant.started'));
    assert.ok(sseEvents.some(event => event.kind === 'assistant.delta'));
    sseController.abort();
    await ssePump;

    // ---------- 14. 成员管理与转让 ----------
    assert.equal((await request('DELETE', `${groupsBase}/${groupId}/members/${C}`, { user: B })).status, 403);
    assert.equal((await request('DELETE', `${groupsBase}/${groupId}/members/${C}`, { user: A })).status, 200);
    assert.equal((await request('GET', `${groupsBase}/${groupId}`, { user: C })).status, 404);
    assert.equal((await request('POST', `${groupsBase}/${groupId}/members/leave`, { user: C })).status, 404);
    assert.equal((await request('POST', `${groupsBase}/${groupId}/members/leave`, { user: A })).status, 400);
    assert.equal((await request('POST', `${groupsBase}/${groupId}/members/leave`, { user: B })).status, 200);
    assert.equal((await request('GET', `${groupsBase}/${groupId}`, { user: B })).status, 404);
    res = await request('POST', `${groupsBase}/${groupId}/members/${D}/owner`, { user: A });
    assert.equal(res.status, 200);
    assert.equal((await request('GET', `${groupsBase}/${groupId}`, { user: A })).body.group.role, 'member');
    assert.equal((await request('PATCH', `${groupsBase}/${groupId}`, { user: A, body: { name: 'nope' } })).status, 403);
    res = await request('PATCH', `${groupsBase}/${groupId}`, { user: D, body: { triggerMode: 'always' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.group.triggerMode, 'always');
    assert.equal((await request('DELETE', `${groupsBase}/${groupId}`, { user: A })).status, 403);

    // ---------- 15. always 模式每条消息都触发 ----------
    res = await request('POST', `${groupsBase}/${groupId}/members`, { user: D, body: { username: 'erin' } });
    assert.equal(res.status, 201);
    res = await request('POST', `${groupsBase}/${groupId}/messages`, { user: E, body: { content: '普通消息也触发' } });
    assert.equal(res.status, 201);
    assert.ok(res.body.run);
    await waitFor(async () => {
      const row = await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [res.body.run.id]);
      return row.rows[0].status === 'succeeded';
    }, 'always trigger reply');
    const lastCharge = state.charges[state.charges.length - 1];
    assert.equal(lastCharge.userId, E);

    // ---------- 16. 启动恢复 ----------
    const recovered = await request('POST', groupsBase, { user: D, body: { name: '恢复测试群' } });
    const recoveredId = recovered.body.group.id;
    const triggerInsert = await pool.query(
      `INSERT INTO agent_group_messages (group_id, sender_type, sender_user_id, content, status)
       VALUES ($1, 'user', $2, '@Blora 重启前', 'complete') RETURNING id`,
      [recoveredId, D]
    );
    const staleMsg = await pool.query(
      `INSERT INTO agent_group_messages (group_id, sender_type, content, status, reply_to_message_id, model_id)
       VALUES ($1, 'assistant', '', 'streaming', $2, 'm1') RETURNING id`,
      [recoveredId, triggerInsert.rows[0].id]
    );
    await pool.query(
      `INSERT INTO agent_group_runs (group_id, trigger_message_id, assistant_message_id, user_id, model_id, request_id, status)
       VALUES ($1, $2, $3, $4, 'm1', 'stale-run-1', 'running')`,
      [recoveredId, triggerInsert.rows[0].id, staleMsg.rows[0].id, D]
    );
    const queuedTrigger = await pool.query(
      `INSERT INTO agent_group_messages (group_id, sender_type, sender_user_id, content, status)
       VALUES ($1, 'user', $2, '@Blora 排队等待恢复', 'complete') RETURNING id`,
      [recoveredId, D]
    );
    const queuedInsert = await pool.query(
      `INSERT INTO agent_group_runs (group_id, trigger_message_id, user_id, model_id, request_id, status)
       VALUES ($1, $2, $3, 'm1', 'queued-run-1', 'queued') RETURNING id`,
      [recoveredId, queuedTrigger.rows[0].id, D]
    );
    await runner.recoverAgentGroupRuns();
    const staleState = await pool.query(
      `SELECT r.status AS run_status, m.status AS message_status, m.error AS message_error
       FROM agent_group_runs r JOIN agent_group_messages m ON m.id = r.assistant_message_id
       WHERE r.request_id = 'stale-run-1'`
    );
    assert.equal(staleState.rows[0].run_status, 'failed');
    assert.equal(staleState.rows[0].message_status, 'failed');
    assert.equal(staleState.rows[0].message_error, '服务重启中断');
    await waitFor(async () => {
      const row = await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [queuedInsert.rows[0].id]);
      return row.rows[0].status === 'succeeded';
    }, 'queued run re-enqueued after recovery');

    // ---------- 17. 删除群聊级联 ----------
    res = await request('DELETE', `${groupsBase}/${groupId}`, { user: D });
    assert.equal(res.status, 200);
    assert.equal((await request('GET', `${groupsBase}/${groupId}`, { user: D })).status, 404);
    const leftovers = await pool.query('SELECT COUNT(*)::int AS total FROM agent_group_messages WHERE group_id = $1', [groupId]);
    assert.equal(leftovers.rows[0].total, 0);
    const memberLeft = await pool.query('SELECT COUNT(*)::int AS total FROM agent_group_members WHERE group_id = $1', [groupId]);
    assert.equal(memberLeft.rows[0].total, 0);

    assert.equal(state.errors.filter(message => !message.includes('group run')).length, 0, `unexpected runner errors: ${state.errors.join('\n')}`);
    console.log('Blora Agent 群聊（第一期）集成测试全部通过');
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await pool.end().catch(() => {});
    cluster.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
