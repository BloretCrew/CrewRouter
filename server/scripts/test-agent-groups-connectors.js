'use strict';

// Blora Agent 群聊（第二期）集成测试：隔离 PostgreSQL + 内存连接器 Hub 桩。
// 验证：群内绑定个人连接器 Agent、@ 触发、runs.start 转发、账本 trigger_user_id、
// 事件桥接（delta / tool / approval / 终态镜像）、审批策略（owner / trigger / any）、取消、移除。
// 运行：node server/scripts/test-agent-groups-connectors.js

const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const state = {
  online: new Set(),
  requests: [],
  listeners: new Map(),
  pendingApprovals: [],
  sessionCounter: 0,
  runCounter: 0,
  replyCalls: [],
  charges: [],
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
  mock('utils/points-deduct.js', { canConsumePoints: async () => true });
  mock('utils/resolved-model-access.js', {
    resolveAuthorizedModelConfig: async (_db, _userId, modelId) => ({
      id: String(modelId || 'm1'), name: String(modelId || 'm1'), provider: 'test-provider',
      upstream_model_id: String(modelId || 'm1'), output_kind: 'chat', model_multiplier: 1
    })
  });
  mock('utils/agent-billing.js', {
    async recordAgentUsage(options) {
      state.charges.push({ userId: Number(options.userId), requestType: options.requestType });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (options.persist) await options.persist(client);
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
    async streamChatReply({ requestBody, onDelta }) {
      state.replyCalls.push(JSON.parse(JSON.stringify(requestBody.messages || [])));
      onDelta({ content: '云回复' });
      return {
        stream: true, status: 'completed', content: '云回复', reasoning: '', normalized: { promptTokens: 1, completionTokens: 1 },
        finishReason: 'stop', identity: {}, provider: 'test', model: 'm1'
      };
    }
  });
  mock('utils/agent-connector-hub.js', {
    hub: {
      isOnline: (connectorId) => state.online.has(connectorId),
      subscribe(threadId, listener) {
        const tid = Number(threadId);
        let set = state.listeners.get(tid);
        if (!set) { set = new Set(); state.listeners.set(tid, set); }
        set.add(listener);
        return () => { set.delete(listener); };
      },
      publish(threadId, payload) {
        const set = state.listeners.get(Number(threadId));
        if (!set) return;
        for (const listener of Array.from(set)) {
          try { listener(payload); } catch (_) {}
        }
      },
      async watchRun() { return {}; },
      async request(connectorId, method, params) {
        state.requests.push({ connectorId, method, params: JSON.parse(JSON.stringify(params || {})) });
        if (!state.online.has(connectorId)) {
          throw Object.assign(new Error('连接器当前离线'), { code: 'connector_offline', status: 409 });
        }
        if (method === 'sessions.create') {
          state.sessionCounter += 1;
          return { sessionId: `sess-${state.sessionCounter}`, title: params.title };
        }
        if (method === 'runs.start') {
          state.runCounter += 1;
          return { status: 'running', runId: `ext-run-${state.runCounter}`, lastSequence: 0 };
        }
        if (method === 'runs.cancel') return { cancelled: true, runId: null };
        if (method === 'pending.list') return { approvals: state.pendingApprovals };
        if (method === 'approval.resolve') return { ok: true };
        return {};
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

async function waitFor(predicate, label, timeoutMs = 8000) {
  const started = Date.now();
  while (true) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`wait timeout: ${label}`);
    await sleep(20);
  }
}

async function main() {
  const cluster = createIsolatedPostgres('agent-group-connectors');
  pool = new Pool({ ...cluster.connection, max: 8 });
  installMocks();

  const express = require('express');
  const { bus } = require('../utils/agent-group-bus');
  const { ensureAgentGroupSchema } = require('../utils/agent-group-schema');
  const groupsRouter = require('../routes/agent-groups');
  const runner = require('../utils/agent-group-runner');

  // 最小依赖表：真实环境由 agent-schema / agent-connector-schema 创建
  await pool.query(`
    CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      username VARCHAR(100) NOT NULL,
      display_name VARCHAR(255),
      balance INTEGER NOT NULL DEFAULT 1000,
      team_id INTEGER
    );
    INSERT INTO users (id, username, display_name) VALUES
      (1, 'alice', 'Alice'), (2, 'bob', 'Bob'), (3, 'carol', 'Carol');
    SELECT setval(pg_get_serial_sequence('users', 'id'), 3);

    CREATE TABLE agent_threads (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      mode VARCHAR(16) NOT NULL DEFAULT 'local',
      title VARCHAR(255) NOT NULL DEFAULT '',
      model_id VARCHAR(100) NOT NULL DEFAULT '',
      connector_id TEXT,
      daemon_session_id VARCHAR(100),
      connector_sequence INTEGER NOT NULL DEFAULT 0,
      permission_mode VARCHAR(32) NOT NULL DEFAULT '',
      plan JSONB,
      kind VARCHAR(16) NOT NULL DEFAULT 'main',
      parent_thread_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE agent_messages (
      id BIGSERIAL PRIMARY KEY,
      thread_id INTEGER NOT NULL,
      role VARCHAR(16) NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      tool_call_id VARCHAR(120),
      tool_name VARCHAR(200),
      tool_calls JSONB,
      attachments JSONB,
      connector_sequence INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE agent_connectors (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      name VARCHAR(100) NOT NULL,
      token_hash CHAR(64) NOT NULL,
      token_prefix VARCHAR(16) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
    CREATE TABLE agent_connector_runs (
      id BIGSERIAL PRIMARY KEY,
      thread_id INTEGER NOT NULL,
      connector_id TEXT,
      user_id INTEGER NOT NULL,
      request_id VARCHAR(100) NOT NULL,
      run_id VARCHAR(100),
      status VARCHAR(16) NOT NULL,
      last_sequence INTEGER NOT NULL DEFAULT 0,
      prompt_digest CHAR(64) NOT NULL,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (thread_id, request_id)
    );
    CREATE UNIQUE INDEX idx_test_connector_runs_one_running ON agent_connector_runs (thread_id) WHERE status = 'running';
    INSERT INTO agent_connectors (id, user_id, name, token_hash, token_prefix, status) VALUES
      ('conn-1', 1, 'Alice 的电脑', repeat('a', 64), 'crc_test', 'active'),
      ('conn-revoked', 1, '旧连接器', repeat('b', 64), 'crc_rev', 'revoked');
  `);
  await ensureAgentGroupSchema(pool);
  state.online.add('conn-1');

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

  const gb = '/api/agent/groups';
  const A = 1, B = 2, C = 3;
  let events = [];
  let unsubscribeBus = null;

  try {
    // ---------- 1. 建群自带云端 Blora Agent ----------
    let res = await request('POST', gb, { user: A, body: { name: '项目群' } });
    assert.equal(res.status, 201);
    const groupId = res.body.group.id;
    res = await request('GET', `${gb}/${groupId}`, { user: A });
    assert.equal(res.status, 200);
    assert.equal(res.body.agents.length, 1);
    assert.equal(res.body.agents[0].kind, 'cloud');
    assert.equal(res.body.agents[0].mentionKey, 'blora');
    assert.equal(res.body.agents[0].isDefault, true);
    assert.equal(res.body.agents[0].online, true);

    await request('POST', `${gb}/${groupId}/members`, { user: A, body: { username: 'bob' } });
    unsubscribeBus = bus.subscribe(groupId, event => events.push(event));

    // ---------- 2. 添加连接器 Agent 的校验 ----------
    res = await request('POST', `${gb}/${groupId}/agents`, { user: B, body: { connectorId: 'conn-1' } });
    assert.equal(res.status, 404, '非连接器主人不能添加');
    res = await request('POST', `${gb}/${groupId}/agents`, { user: A, body: { connectorId: 'conn-revoked' } });
    assert.equal(res.status, 409);
    state.online.delete('conn-1');
    res = await request('POST', `${gb}/${groupId}/agents`, { user: A, body: { connectorId: 'conn-1' } });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'agent_offline');
    state.online.add('conn-1');
    res = await request('POST', `${gb}/${groupId}/agents`, { user: A, body: { connectorId: 'conn-1', mentionKey: 'blora' } });
    assert.equal(res.status, 409);
    res = await request('POST', `${gb}/${groupId}/agents`, { user: A, body: { connectorId: 'conn-1', approvalPolicy: 'bogus' } });
    assert.equal(res.status, 400);

    // ---------- 3. 成功添加 Agent：创建连接器会话并绑定线程 ----------
    res = await request('POST', `${gb}/${groupId}/agents`, {
      user: A, body: { connectorId: 'conn-1', displayName: '代码助手', mentionKey: 'coder', approvalPolicy: 'owner' }
    });
    assert.equal(res.status, 201);
    const agent = res.body.agent;
    assert.equal(agent.kind, 'connector');
    assert.equal(agent.mentionKey, 'coder');
    assert.equal(agent.ownerUserId, A);
    assert.equal(agent.online, true);
    assert.ok(agent.threadId);
    const createReq = state.requests.find(item => item.method === 'sessions.create');
    assert.ok(createReq);
    assert.match(createReq.params.title, /项目群/);
    const threadRow = (await pool.query('SELECT * FROM agent_threads WHERE id = $1', [agent.threadId])).rows[0];
    assert.equal(Number(threadRow.group_id), groupId);
    assert.equal(threadRow.daemon_session_id, `sess-${state.sessionCounter}`);
    assert.equal(Number(threadRow.user_id), A);
    const dupKey = await request('POST', `${gb}/${groupId}/agents`, { user: A, body: { connectorId: 'conn-1', mentionKey: 'coder' } });
    assert.equal(dupKey.status, 409);

    // 非主人不能修改/移除
    assert.equal((await request('PATCH', `${gb}/${groupId}/agents/${agent.id}`, { user: B, body: { approvalPolicy: 'any' } })).status, 403);
    assert.equal((await request('DELETE', `${gb}/${groupId}/agents/${agent.id}`, { user: B })).status, 403);

    // ---------- 4. 普通消息不触发；@coder 触发连接器运行（触发者 B，付费归属主人 A） ----------
    res = await request('POST', `${gb}/${groupId}/messages`, { user: B, body: { content: '大家好' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.run, null);

    res = await request('POST', `${gb}/${groupId}/messages`, { user: B, body: { content: '@coder 帮我改一下', clientMessageId: 'conn-msg-1' } });
    assert.equal(res.status, 201);
    const firstRun = res.body.run;
    assert.ok(firstRun);
    assert.equal(firstRun.agentId, agent.id);
    assert.equal(firstRun.userId, B);
    const triggerMessageId = res.body.message.id;

    const ledgerRow = await waitFor(async () => {
      const row = (await pool.query('SELECT * FROM agent_connector_runs WHERE request_id = $1', [firstRun.requestId])).rows[0];
      return row && row.run_id ? row : null;
    }, 'connector ledger running');
    assert.equal(Number(ledgerRow.user_id), A, '账本归属连接器主人');
    assert.equal(Number(ledgerRow.trigger_user_id), B, 'trigger_user_id 记录触发者');
    assert.equal(Number(ledgerRow.thread_id), Number(agent.threadId));
    assert.equal(ledgerRow.status, 'running');
    const startReq = state.requests.find(item => item.method === 'runs.start');
    assert.ok(startReq);
    assert.equal(startReq.params.requestId, firstRun.requestId);
    assert.equal(startReq.params.sessionId, threadRow.daemon_session_id);
    assert.equal(startReq.params.prompt, '@coder 帮我改一下');
    assert.equal(startReq.params.permission, 'auto');
    const userMsgRow = (await pool.query(
      `SELECT content, sender_user_id FROM agent_messages WHERE thread_id = $1 AND role = 'user' ORDER BY id DESC LIMIT 1`,
      [agent.threadId]
    )).rows[0];
    assert.equal(userMsgRow.content, '@coder 帮我改一下');
    assert.equal(Number(userMsgRow.sender_user_id), B);
    const extRunId = ledgerRow.run_id;

    // ---------- 5. 事件桥接：delta / tool / approval ----------
    const threadId = Number(agent.threadId);
    const emitRunEvent = (type, payload) => {
      bus; // no-op
      const set = state.listeners.get(threadId);
      assert.ok(set && set.size, '群内应已挂上线程事件桥');
      for (const listener of Array.from(set)) {
        listener({
          kind: 'run.event', threadId, requestId: firstRun.requestId, runId: extRunId,
          event: { type, payload, sequence: Math.floor(Math.random() * 1e6) }
        });
      }
    };
    emitRunEvent('assistant.delta', { text: '正在检查' });
    emitRunEvent('assistant.delta', { text: '代码' });
    emitRunEvent('tool.requested', { tool: 'shell', call_id: 'call-1', arguments: { cmd: 'ls' } });
    emitRunEvent('tool.completed', { call_id: 'call-1', ok: true });
    state.pendingApprovals = [{ approvalId: 'appr-1', runId: extRunId, capability: 'shell', summary: '执行 rm -rf' }];
    for (const listener of Array.from(state.listeners.get(threadId))) {
      listener({ kind: 'approval.requested', threadId, runId: extRunId, approvalId: 'appr-1', capability: 'shell', summary: '执行 rm -rf' });
    }

    await waitFor(() => events.some(event => event.kind === 'agent.tool' && event.status === 'running'), 'tool event');
    await waitFor(() => events.some(event => event.kind === 'agent.approval'), 'approval event');
    const approvalEvent = events.find(event => event.kind === 'agent.approval');
    assert.equal(approvalEvent.agentId, agent.id);
    assert.equal(approvalEvent.triggerUserId, B);
    assert.equal(approvalEvent.connectorRunId, extRunId);
    await waitFor(async () => {
      const row = (await pool.query(
        'SELECT content, status FROM agent_group_messages WHERE id = (SELECT assistant_message_id FROM agent_group_runs WHERE id = $1)',
        [firstRun.id]
      )).rows[0];
      return row && row.status === 'streaming' && row.content === '正在检查代码';
    }, 'streaming content mirrored');

    // 审批列表带触发者
    res = await request('GET', `${gb}/${groupId}/approvals`, { user: B });
    assert.equal(res.status, 200);
    assert.equal(res.body.approvals.length, 1);
    assert.equal(res.body.approvals[0].triggerUserId, B);
    assert.equal(res.body.approvals[0].connectorRunId, extRunId);

    // 默认审批策略 owner：触发者 B 不能处理，主人 A 可以
    res = await request('POST', `${gb}/${groupId}/approvals/appr-1`, {
      user: B, body: { decision: 'allow', agentId: agent.id, connectorRunId: extRunId }
    });
    assert.equal(res.status, 403);
    res = await request('POST', `${gb}/${groupId}/approvals/appr-1`, {
      user: A, body: { decision: 'allow', agentId: agent.id, connectorRunId: extRunId }
    });
    assert.equal(res.status, 200);
    const resolveReq = state.requests.find(item => item.method === 'approval.resolve');
    assert.equal(resolveReq.connectorId, 'conn-1');
    assert.deepEqual(resolveReq.params, { sessionId: threadRow.daemon_session_id, runId: extRunId, approvalId: 'appr-1', allow: true });

    // ---------- 6. 终态镜像：completed 覆盖文本、run.status 落库 ----------
    for (const listener of Array.from(state.listeners.get(threadId))) {
      listener({ kind: 'run.event', threadId, requestId: firstRun.requestId, runId: extRunId,
        event: { type: 'assistant.message.completed', payload: { text: '已完成修改' }, sequence: 999999 } });
      listener({ kind: 'approval.resolved', threadId, approvalId: 'appr-1', decision: 'allow' });
      listener({ kind: 'run.status', threadId, requestId: firstRun.requestId, runId: extRunId, status: 'succeeded' });
    }
    await waitFor(async () => {
      const row = (await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [firstRun.id])).rows[0];
      return row && row.status === 'succeeded';
    }, 'group run succeeded');
    const doneMessage = (await pool.query(
      'SELECT content, status, agent_id, reply_to_message_id FROM agent_group_messages WHERE id = (SELECT assistant_message_id FROM agent_group_runs WHERE id = $1)',
      [firstRun.id]
    )).rows[0];
    assert.equal(doneMessage.status, 'complete');
    assert.equal(doneMessage.content, '已完成修改');
    assert.equal(Number(doneMessage.agent_id), agent.id);
    assert.equal(Number(doneMessage.reply_to_message_id), triggerMessageId);
    assert.equal(state.charges.length, 0, '连接器运行不由云端扣费');
    assert.ok(events.some(event => event.kind === 'assistant.completed' && event.agentId === agent.id));
    assert.ok(events.some(event => event.kind === 'agent.approval.resolved'));
    state.pendingApprovals = [];

    // ---------- 7. 审批策略 trigger：触发者可审批 ----------
    res = await request('PATCH', `${gb}/${groupId}/agents/${agent.id}`, { user: A, body: { approvalPolicy: 'trigger' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.agent.approvalPolicy, 'trigger');
    res = await request('POST', `${gb}/${groupId}/messages`, { user: B, body: { content: '@coder 再改一下' } });
    const secondRun = res.body.run;
    const secondLedger = await waitFor(async () => {
      const row = (await pool.query('SELECT * FROM agent_connector_runs WHERE request_id = $1', [secondRun.requestId])).rows[0];
      return row && row.run_id ? row : null;
    }, 'second ledger');
    state.pendingApprovals = [{ approvalId: 'appr-2', runId: secondLedger.run_id, capability: 'write', summary: '写入文件' }];
    for (const listener of Array.from(state.listeners.get(threadId))) {
      listener({ kind: 'approval.requested', threadId, runId: secondLedger.run_id, approvalId: 'appr-2', capability: 'write', summary: '写入文件' });
    }
    await waitFor(() => events.some(event => event.kind === 'agent.approval' && event.approvalId === 'appr-2'), 'second approval');
    // 非成员 carol → 404；加入后策略 trigger 下仍不能审批
    assert.equal((await request('POST', `${gb}/${groupId}/approvals/appr-2`, {
      user: C, body: { decision: 'deny', agentId: agent.id, connectorRunId: secondLedger.run_id }
    })).status, 404);
    await request('POST', `${gb}/${groupId}/members`, { user: A, body: { username: 'carol' } });
    assert.equal((await request('POST', `${gb}/${groupId}/approvals/appr-2`, {
      user: C, body: { decision: 'deny', agentId: agent.id, connectorRunId: secondLedger.run_id }
    })).status, 403);
    res = await request('POST', `${gb}/${groupId}/approvals/appr-2`, {
      user: B, body: { decision: 'deny', agentId: agent.id, connectorRunId: secondLedger.run_id }
    });
    assert.equal(res.status, 200);
    const denyReq = state.requests.filter(item => item.method === 'approval.resolve').pop();
    assert.equal(denyReq.params.allow, false);
    for (const listener of Array.from(state.listeners.get(threadId))) {
      listener({ kind: 'run.status', threadId, requestId: secondRun.requestId, runId: secondLedger.run_id, status: 'succeeded' });
    }
    await waitFor(async () => {
      const row = (await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [secondRun.id])).rows[0];
      return row && row.status === 'succeeded';
    }, 'second run succeeded');
    state.pendingApprovals = [];

    // ---------- 8. 取消运行 ----------
    res = await request('POST', `${gb}/${groupId}/messages`, { user: B, body: { content: '@coder 跑久一点' } });
    const thirdRun = res.body.run;
    const thirdLedger = await waitFor(async () => {
      const row = (await pool.query('SELECT * FROM agent_connector_runs WHERE request_id = $1', [thirdRun.requestId])).rows[0];
      return row && row.run_id ? row : null;
    }, 'third ledger');
    assert.equal((await request('POST', `${gb}/${groupId}/runs/${thirdRun.id}/cancel`, { user: C })).status, 403);
    res = await request('POST', `${gb}/${groupId}/runs/${thirdRun.id}/cancel`, { user: B });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'cancelling');
    const cancelReq = state.requests.filter(item => item.method === 'runs.cancel').pop();
    assert.ok(cancelReq);
    assert.equal(cancelReq.params.requestId, thirdRun.requestId);
    await waitFor(async () => {
      const row = (await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [thirdRun.id])).rows[0];
      return row && row.status === 'cancelled';
    }, 'third run cancelled');
    const cancelledMessage = (await pool.query(
      'SELECT status FROM agent_group_messages WHERE id = (SELECT assistant_message_id FROM agent_group_runs WHERE id = $1)',
      [thirdRun.id]
    )).rows[0];
    assert.equal(cancelledMessage.status, 'cancelled');

    // ---------- 9. 离线检查 ----------
    state.online.delete('conn-1');
    res = await request('POST', `${gb}/${groupId}/messages`, { user: B, body: { content: '@coder 离线了' } });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'agent_offline');
    state.online.add('conn-1');

    // ---------- 10. 云端 Blora 仍可 @ 触发（群内多 Agent 共存） ----------
    res = await request('POST', `${gb}/${groupId}/messages`, { user: C, body: { content: '@blora 云端你好', model: 'm1' } });
    assert.equal(res.status, 201);
    assert.ok(res.body.run);
    assert.notEqual(res.body.run.agentId, agent.id);
    await waitFor(async () => {
      const row = (await pool.query('SELECT status FROM agent_group_runs WHERE id = $1', [res.body.run.id])).rows[0];
      return row && row.status === 'succeeded';
    }, 'cloud run succeeded');
    assert.equal(state.charges.length, 1);
    assert.equal(state.charges[0].userId, C);

    // ---------- 11. 移除 Agent 与默认 Agent 保护 ----------
    res = await request('GET', `${gb}/${groupId}`, { user: A });
    const cloudAgent = res.body.agents.find(item => item.kind === 'cloud');
    assert.equal((await request('DELETE', `${gb}/${groupId}/agents/${cloudAgent.id}`, { user: A })).status, 400);
    res = await request('DELETE', `${gb}/${groupId}/agents/${agent.id}`, { user: A });
    assert.equal(res.status, 200);
    res = await request('GET', `${gb}/${groupId}`, { user: A });
    assert.equal(res.body.agents.some(item => item.id === agent.id), false);
    const threadAfter = (await pool.query('SELECT group_id FROM agent_threads WHERE id = $1', [agent.threadId])).rows[0];
    assert.equal(threadAfter.group_id, null);
    res = await request('POST', `${gb}/${groupId}/messages`, { user: B, body: { content: '@coder 还在吗' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.run, null, '移除后不再触发');
    assert.equal(state.listeners.get(threadId)?.size || 0, 0, '桥接订阅已解除');

    // ---------- 12. 级联清理 ----------
    assert.equal((await request('DELETE', `${gb}/${groupId}`, { user: A })).status, 200);
    const agentLeft = (await pool.query('SELECT COUNT(*)::int AS total FROM agent_group_agents WHERE group_id = $1', [groupId])).rows[0];
    assert.equal(agentLeft.total, 0);

    assert.equal(state.errors.filter(message => !message.includes('group run')).length, 0, `unexpected errors: ${state.errors.join('\n')}`);
    console.log('Blora Agent 群聊（第二期）集成测试全部通过');
  } finally {
    if (unsubscribeBus) unsubscribeBus();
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
