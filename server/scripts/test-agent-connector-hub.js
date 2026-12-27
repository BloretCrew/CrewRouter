'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { randomBytes, createHash } = require('node:crypto');
const { WebSocket } = require('ws');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureAgentConnectorSchema } = require('../utils/agent-connector-schema');
const { ConnectorHub, WS_PATH } = require('../utils/agent-connector-hub');

// Capture connector-originated notifications without touching the user's push
// settings or Bark endpoint.
const hookNotifications = [];
const hookNotifyPath = require.resolve('../utils/hook-notify');
require.cache[hookNotifyPath] = {
  id: hookNotifyPath,
  filename: hookNotifyPath,
  loaded: true,
  exports: { notifyHookEvent: async event => { hookNotifications.push(event); return { sent: true }; } },
};

function waitFor(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = async () => {
      try {
        const value = await predicate();
        if (value) return resolve(value);
        if (Date.now() - started >= timeoutMs) return reject(new Error('wait timeout'));
        setTimeout(poll, 25);
      } catch (error) { reject(error); }
    };
    void poll();
  });
}

function connect(url, token, query = '') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url + query, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, response) => reject(Object.assign(new Error(`HTTP ${response.statusCode}`), { statusCode: response.statusCode })));
    ws.once('error', reject);
  });
}

function frameReader(ws) {
  const queue = [];
  const waiters = [];
  ws.on('message', data => {
    const frame = JSON.parse(String(data));
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });
  return {
    next(match = () => true, timeoutMs = 5000) {
      const existing = queue.findIndex(match);
      if (existing >= 0) return Promise.resolve(queue.splice(existing, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('frame timeout')), timeoutMs);
        const waiter = frame => {
          if (!match(frame)) { queue.push(frame); waiters.unshift(waiter); return; }
          clearTimeout(timer);
          resolve(frame);
        };
        waiters.push(waiter);
      });
    },
    send(frame) { ws.send(JSON.stringify(frame)); },
    async response(id) {
      return this.next(frame => frame.type === 'response' && frame.id === id);
    },
  };
}

function hello(io, id, connectorId = 'conn_hub', overrides = {}) {
  io.send({ type: 'request', id, method: 'hello', params: {
    protocolVersion: '1.0',
    connector: { id: connectorId, name: 'Hub test', version: 'x' },
    capabilities: ['sessions.read', 'sessions.create', 'runs.status', 'events.history', 'runs.cancel_by_request', 'runs.model'],
    ...overrides,
  } });
}

async function nextRequest(io) {
  return io.next(frame => frame.type === 'request');
}

async function answer(io, request, result = {}) {
  io.send({ type: 'response', id: request.id, ok: true, result });
}

async function roundTrip(hub, io, method, params, result) {
    const pending = hub.request('conn_hub', method, params);
    pending.catch(() => {});
  const incoming = await nextRequest(io);
  assert.equal(incoming.method, method);
  assert.deepEqual(incoming.params, params);
  await answer(io, incoming, result);
  return pending;
}

async function fixture(cluster) {
  const pool = new Pool({ ...cluster.connection, max: 6 });
  await pool.query(`
    CREATE TABLE users (
      id SERIAL PRIMARY KEY, username TEXT NOT NULL,
      suspended_at TIMESTAMPTZ, suspended_until TIMESTAMPTZ, suspended_reason TEXT,
      suspended_scope VARCHAR(16)
    );
    INSERT INTO users (username) VALUES ('owner'), ('other');
    CREATE TABLE agent_threads (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mode VARCHAR(16) NOT NULL DEFAULT 'local', title TEXT NOT NULL DEFAULT 'local',
      model_id TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE agent_messages (
      id SERIAL PRIMARY KEY, thread_id INTEGER NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
      role VARCHAR(16) NOT NULL, content TEXT, tool_calls JSONB, attachments JSONB, tool_call_id TEXT, tool_name TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await ensureAgentConnectorSchema(pool);
  return pool;
}

async function main() {
  const cluster = createIsolatedPostgres('connector-hub');
  const pool = await fixture(cluster);
  const hub = new ConnectorHub(pool, { reconcileOnHello: false, offlineGraceMs: 60 });
  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  hub.attach(server);
  const base = `ws://127.0.0.1:${server.address().port}${WS_PATH}`;
  const token = `crc_${randomBytes(32).toString('base64url')}`;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  try {
    await pool.query(`INSERT INTO agent_connectors (id,user_id,name,token_hash,token_prefix)
      VALUES ('conn_hub',1,'Hub test',$1,'crc_hub')`, [tokenHash]);
    await pool.query(`INSERT INTO agent_threads (user_id,title,connector_id,daemon_session_id)
      VALUES (1,'local','conn_hub','ses_hub')`);
    await assert.rejects(connect(base, null), error => error.statusCode === 401);
    await assert.rejects(connect(base, token, '?token=bad'), error => error.statusCode === 401);
    await assert.rejects(connect(base, `crc_${randomBytes(32).toString('base64url')}`), error => error.statusCode === 403);
    await pool.query(`UPDATE users SET suspended_at = now(), suspended_until = NULL,
      suspended_reason = 'test', suspended_scope = 'all' WHERE id = 1`);
    await assert.rejects(connect(base, token), error => error.statusCode === 403);
    await pool.query(`UPDATE users SET suspended_at = NULL, suspended_until = NULL,
      suspended_reason = NULL, suspended_scope = 'all' WHERE id = 1`);

    for (const [id, overrides] of [
      ['bad_protocol', { protocolVersion: '2.0' }],
      ['bad_capabilities', { capabilities: ['sessions.read'] }],
    ]) {
      const rejected = await connect(base, token);
      const rejectedIo = frameReader(rejected);
      hello(rejectedIo, id, 'conn_hub', overrides);
      const response = await rejectedIo.response(id);
      assert.equal(response.ok, false);
      await waitFor(() => rejected.readyState === WebSocket.CLOSED);
    }
    const wrongId = await connect(base, token);
    const wrongIdIo = frameReader(wrongId);
    hello(wrongIdIo, 'wrong_id', 'foreign_connector');
    assert.equal((await wrongIdIo.response('wrong_id')).ok, false);
    await waitFor(() => wrongId.readyState === WebSocket.CLOSED);

    const ws = await connect(base, token);
    const io = frameReader(ws);
    io.send({ type: 'request', id: 'before_hello', method: 'sessions.list', params: {} });
    assert.equal((await io.response('before_hello')).ok, false);
    hello(io, 'hello_1');
    const helloResponse = await io.response('hello_1');
    assert.equal(helloResponse.ok, true);
    await waitFor(() => hub.isOnline('conn_hub'));
    assert.equal(hub.connectorVersion('conn_hub'), 'x');
    assert.equal(hub.supportsCapability('conn_hub', 'runs.model'), true);
    assert.equal(hub.supportsCapability('conn_hub', 'runs.missing'), false);
    assert.ok(hub.connectorCapabilities('conn_hub').includes('runs.model'));
    await assert.rejects(hub.request('conn_hub', 'files.write', {
      sessionId: 'ses_hub', path: 'notes', contents: '\n'.repeat(1024 * 1024), expectedRevision: 'r1',
    }), { status: 413, code: 'frame_too_large' });

    io.send({ type: 'request', id: 'ping_1', method: 'ping', params: { ts: 1 } });
    assert.deepEqual((await io.response('ping_1')).result.pong, true);
    io.send({ type: 'request', id: 'private_method', method: 'runs.explode', params: {} });
    assert.equal((await io.response('private_method')).ok, false);

    assert.equal((await roundTrip(hub, io, 'sessions.list', {}, { sessions: [{ sessionId: 'ses_hub' }] })).sessions[0].sessionId, 'ses_hub');
    const daemonStatus = await roundTrip(hub, io, 'daemon.status', {}, {
      version: '27.0.0-beta.5', pid: 42, uptimeMs: 1000, binaryReplaced: false,
      sessions: { total: 1, running: 0 },
      connector: { state: 'online', connected: true, name: 'dev-box' },
    });
    assert.equal(daemonStatus.pid, 42);
    assert.equal(daemonStatus.sessions.running, 0);
    assert.equal(daemonStatus.connector.connected, true);
    assert.equal((await roundTrip(hub, io, 'sessions.create', { title: 'Created' }, { sessionId: 'ses_created', title: 'Created', lastSequence: 0 })).sessionId, 'ses_created');

    await pool.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, run_id, status, prompt_digest)
      VALUES (1, 'conn_hub', 1, 'req_1', 'run_1', 'running', $1)`, ['a'.repeat(64)]);

    io.send({ type: 'event', event: 'run.event', payload: { sessionId: 'ses_hub', runId: 'run_1',
      requestId: 'req_1', sequence: 1, event: { sequence: 1, type: 'assistant.delta', payload: { text: 'hel' } } } });
    io.send({ type: 'event', event: 'run.event', payload: { sessionId: 'ses_hub', runId: 'run_foreign',
      requestId: 'req_1', sequence: 2, event: { sequence: 2, type: 'assistant.delta', payload: { text: 'WRONG RUN' } } } });
    io.send({ type: 'event', event: 'run.event', payload: { sessionId: 'ses_hub', runId: 'run_1',
      requestId: 'req_1', sequence: 2, event: { sequence: 2, type: 'assistant.delta', payload: { text: 'lo' } } } });
    await waitFor(() => pool.query('SELECT connector_sequence FROM agent_threads WHERE id=1').then(r => r.rows[0]?.connector_sequence === 2));

    // Replayed events reach a subscriber whose cursor predates them, while
    // the persisted thread cursor and assistant message stay deduplicated.
    let unsubscribeReplay;
    const replayed = new Promise(resolve => {
      const listener = event => {
        if (event.sequence !== 1) return;
        resolve(event);
      };
      unsubscribeReplay = hub.subscribe(1, listener);
    });
    io.send({ type: 'event', event: 'run.event', payload: { sessionId: 'ses_hub', runId: 'run_1',
      requestId: 'req_1', sequence: 1, event: { sequence: 1, type: 'assistant.delta', payload: { text: 'hel' } } } });
    assert.equal((await replayed).sequence, 1);
    unsubscribeReplay();
    assert.equal((await pool.query('SELECT connector_sequence FROM agent_threads WHERE id=1')).rows[0].connector_sequence, 2);

    // A replacement connection closes the old one without interrupting runs.
    const replacement = await connect(base, token);
    const replacementIo = frameReader(replacement);
    hello(replacementIo, 'hello_2');
    assert.equal((await replacementIo.response('hello_2')).ok, true);
    await waitFor(() => ws.readyState === WebSocket.CLOSED);

    assert.equal((await roundTrip(hub, replacementIo, 'runs.status', { sessionId: 'ses_hub', requestId: 'req_1' }, {
      sessionId: 'ses_hub', requestId: 'req_1', runId: 'run_1', status: 'running', lastSequence: 2,
    })).status, 'running');

    const approvalPromise = new Promise(resolve => {
      const off = hub.subscribe(1, event => {
        if (event.kind !== 'approval.requested') return;
        off();
        resolve(event);
      });
    });
    replacementIo.send({ type: 'event', event: 'approval.requested', payload: {
      sessionId: 'ses_hub', runId: 'run_1', approvalId: 'apr_1', capability: 'shell.exec', summary: 'Run tests',
    } });
    const approval = await approvalPromise;
    assert.equal(approval.kind, 'approval.requested');
    await waitFor(() => hookNotifications.some(event =>
      event.harness === 'blora_agent' && event.event === 'notification'
        && event.detail?.notificationType === 'permission_request'));

    // Sessions used from the TUI have no CR run ledger; notifications still flow.
    const orphanApprovals = hookNotifications.filter(event =>
      event.event === 'notification' && event.detail?.notificationType === 'permission_request').length;
    replacementIo.send({ type: 'event', event: 'approval.requested', payload: {
      sessionId: 'ses_hub', runId: 'run_orphan', approvalId: 'apr_orphan', capability: 'shell.exec', summary: 'TUI approval',
    } });
    await waitFor(() => hookNotifications.filter(event =>
      event.event === 'notification' && event.detail?.notificationType === 'permission_request').length === orphanApprovals + 1);
    const orphanStops = hookNotifications.filter(event => event.event === 'response_stop').length;
    replacementIo.send({ type: 'event', event: 'run.status', payload: {
      sessionId: 'ses_hub', runId: 'run_orphan', requestId: null, status: 'succeeded', lastSequence: 2,
    } });
    await waitFor(() => hookNotifications.filter(event => event.event === 'response_stop').length === orphanStops + 1);

    replacementIo.send({ type: 'event', event: 'run.status', payload: {
      sessionId: 'ses_hub', runId: 'run_1', requestId: 'req_1', status: 'succeeded', lastSequence: 2,
    } });
    await waitFor(() => pool.query("SELECT status FROM agent_connector_runs WHERE request_id='req_1'").then(r => r.rows[0]?.status === 'succeeded'));
    const lateStatusPromise = new Promise(resolve => {
      const off = hub.subscribe(1, event => {
        if (event.kind !== 'run.status' || event.requestId !== 'req_1') return;
        off();
        resolve(event);
      });
    });
    replacementIo.send({ type: 'event', event: 'run.status', payload: {
      sessionId: 'ses_hub', runId: 'run_1', requestId: 'req_1', status: 'running', lastSequence: 2,
    } });
    assert.equal((await lateStatusPromise).status, 'succeeded');
    assert.equal((await pool.query("SELECT status FROM agent_connector_runs WHERE request_id='req_1'")).rows[0].status, 'succeeded');
    await waitFor(() => hookNotifications.some(event =>
      event.harness === 'blora_agent' && event.event === 'response_stop'));

    await pool.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, run_id, status, prompt_digest)
      VALUES (1, 'conn_hub', 1, 'req_notify_fail', 'run_notify_fail', 'running', $1)`, ['f'.repeat(64)]);
    replacementIo.send({ type: 'event', event: 'run.status', payload: {
      sessionId: 'ses_hub', runId: 'run_notify_fail', requestId: 'req_notify_fail', status: 'failed', lastSequence: 2,
    } });
    await waitFor(() => pool.query("SELECT status FROM agent_connector_runs WHERE request_id='req_notify_fail'")
      .then(r => r.rows[0]?.status === 'failed'));
    await waitFor(() => hookNotifications.some(event =>
      event.harness === 'blora_agent' && event.event === 'response_stop_failure'
        && event.sessionId === 'ses_hub'));

    // A new run is interrupted when its current transport really disconnects.
    await pool.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, run_id, status, prompt_digest)
      VALUES (1, 'conn_hub', 1, 'req_2', 'run_2', 'running', $1)`, ['b'.repeat(64)]);
    replacement.close();
    await waitFor(() => !hub.isOnline('conn_hub'));
    await waitFor(() => pool.query("SELECT status FROM agent_connector_runs WHERE request_id='req_2'").then(r => r.rows[0]?.status === 'interrupted'));
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM agent_messages WHERE thread_id=1 AND role='assistant'")).rows[0].count, 1);
    assert.equal((await pool.query("SELECT content FROM agent_messages WHERE thread_id=1 AND role='assistant'")).rows[0].content, 'hello');

    // A quick reconnect must cancel the offline transition: a deploy or
    // network blip should not turn a live daemon run into manual review.
    await pool.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, run_id, status, prompt_digest)
      VALUES (1, 'conn_hub', 1, 'req_grace', 'run_grace', 'running', $1)`, ['9'.repeat(64)]);
    const graceWs = await connect(base, token);
    const graceIo = frameReader(graceWs);
    hello(graceIo, 'hello_grace');
    assert.equal((await graceIo.response('hello_grace')).ok, true);
    graceWs.close();
    await waitFor(() => graceWs.readyState === WebSocket.CLOSED);
    const reconnectedWs = await connect(base, token);
    const reconnectedIo = frameReader(reconnectedWs);
    hello(reconnectedIo, 'hello_reconnected');
    assert.equal((await reconnectedIo.response('hello_reconnected')).ok, true);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await pool.query("SELECT status FROM agent_connector_runs WHERE request_id='req_grace'")).rows[0].status, 'running');
    reconnectedWs.close();
    await waitFor(() => reconnectedWs.readyState === WebSocket.CLOSED);
    await pool.query("UPDATE agent_connector_runs SET status = 'succeeded' WHERE request_id = 'req_grace'");

    // Legacy connectors relay events without requestId. The hub correlates by
    // runId instead of dropping the transcript.
    await pool.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, run_id, status, prompt_digest)
      VALUES (1, 'conn_hub', 1, 'req_legacy', 'run_legacy', 'running', $1)`, ['c'.repeat(64)]);
    const legacyWs = await connect(base, token);
    const legacyIo = frameReader(legacyWs);
    hello(legacyIo, 'hello_legacy');
    assert.equal((await legacyIo.response('hello_legacy')).ok, true);
    legacyIo.send({ type: 'event', event: 'run.event', payload: {
      sessionId: 'ses_hub', runId: 'run_legacy', requestId: null, sequence: 3,
      event: { sequence: 3, type: 'assistant.delta', payload: { text: 'legacy' } },
    } });
    await waitFor(() => pool.query('SELECT connector_sequence FROM agent_threads WHERE id=1')
      .then(r => r.rows[0]?.connector_sequence === 3));
    await waitFor(() => pool.query("SELECT content FROM agent_messages WHERE thread_id=1 AND role='assistant' ORDER BY id DESC LIMIT 1")
      .then(r => (r.rows[0]?.content || '').includes('legacy')));
    legacyIo.send({ type: 'event', event: 'run.status', payload: {
      sessionId: 'ses_hub', runId: 'run_legacy', requestId: null, status: 'succeeded', lastSequence: 3,
    } });
    await waitFor(() => pool.query("SELECT status FROM agent_connector_runs WHERE request_id='req_legacy'")
      .then(r => r.rows[0]?.status === 'succeeded'));
    legacyWs.close();
    await waitFor(() => legacyWs.readyState === WebSocket.CLOSED);

    // Tool calls and reasoning are persisted so the CR transcript keeps the
    // work process after reloads, not just during the live SSE stream.
    await pool.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, run_id, status, prompt_digest)
      VALUES (1, 'conn_hub', 1, 'req_tools', 'run_tools', 'running', $1)`, ['d'.repeat(64)]);
    const toolsWs = await connect(base, token);
    const toolsIo = frameReader(toolsWs);
    hello(toolsIo, 'hello_tools');
    assert.equal((await toolsIo.response('hello_tools')).ok, true);
    const toolBase = { sessionId: 'ses_hub', runId: 'run_tools', requestId: 'req_tools' };
    toolsIo.send({ type: 'event', event: 'run.event', payload: { ...toolBase, sequence: 4,
      event: { sequence: 4, type: 'tool.requested', payload: { tool: 'bash', arguments: { command: 'ls' }, call_id: 'call_1' } } } });
    toolsIo.send({ type: 'event', event: 'run.event', payload: { ...toolBase, sequence: 5,
      event: { sequence: 5, type: 'tool.output', payload: { text: 'file.txt', call_id: 'call_1', attachments: [
        { id: 'att_img1', kind: 'image', mime: 'image/png', name: 'shot.png', path: `.blora/attachments/ses_hub/${'a'.repeat(64)}.png`, bytes: 12 },
        { id: 'att_bad', kind: 'image', mime: 'image/png', path: '../escape.png', bytes: 5 },
      ] } } } });
    toolsIo.send({ type: 'event', event: 'run.event', payload: { ...toolBase, sequence: 6,
      event: { sequence: 6, type: 'tool.completed', payload: { tool: 'bash', ok: true, call_id: 'call_1' } } } });
    toolsIo.send({ type: 'event', event: 'run.event', payload: { ...toolBase, sequence: 7,
      event: { sequence: 7, type: 'assistant.reasoning', payload: { text: 'checked the directory' } } } });
    await waitFor(() => pool.query("SELECT tool_calls FROM agent_messages WHERE thread_id=1 AND role='tool' AND tool_call_id='call_1'")
      .then(r => r.rows[0]?.tool_calls?.status === 'succeeded'));
    const toolRow = (await pool.query("SELECT tool_name, content, tool_calls, attachments FROM agent_messages WHERE thread_id=1 AND role='tool' AND tool_call_id='call_1'")).rows[0];
    assert.equal(toolRow.tool_name, 'bash');
    assert.equal(toolRow.content, 'file.txt');
    assert.deepEqual(toolRow.tool_calls.arguments, { command: 'ls' });
    assert.equal(toolRow.attachments[0].path, `.blora/attachments/ses_hub/${'a'.repeat(64)}.png`);
    assert.equal(toolRow.attachments[0].filename, 'shot.png');
    assert.equal(toolRow.attachments.some(entry => entry.path && entry.path.includes('..')), false);
    await waitFor(() => pool.query("SELECT content FROM agent_messages WHERE thread_id=1 AND role='reasoning' ORDER BY id DESC LIMIT 1")
      .then(r => r.rows[0]?.content === 'checked the directory'));
    // Retried model turns can repeat tool.requested for the same call id; the
    // hub updates the existing card instead of stacking a duplicate.
    toolsIo.send({ type: 'event', event: 'run.event', payload: { ...toolBase, sequence: 8,
      event: { sequence: 8, type: 'tool.requested', payload: { tool: 'bash', arguments: { command: 'ls -la' }, call_id: 'call_1' } } } });
    toolsIo.send({ type: 'event', event: 'run.event', payload: { ...toolBase, sequence: 9,
      event: { sequence: 9, type: 'tool.completed', payload: { tool: 'bash', ok: true, call_id: 'call_1' } } } });
    await waitFor(() => pool.query("SELECT count(*)::int AS count, max(tool_calls->>'status') AS status FROM agent_messages WHERE thread_id=1 AND role='tool' AND tool_call_id='call_1'")
      .then(r => r.rows[0]?.count === 1 && r.rows[0]?.status === 'succeeded'));
    toolsWs.close();
    await waitFor(() => toolsWs.readyState === WebSocket.CLOSED);
    await pool.query("UPDATE agent_connector_runs SET status = 'succeeded' WHERE request_id = 'req_tools'");

    // Reasoning must be persisted before the answer it precedes, even when the
    // model emits an empty text delta first, and consecutive reasoning chunks
    // stay in one row.
    await pool.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, run_id, status, prompt_digest)
      VALUES (1, 'conn_hub', 1, 'req_order', 'run_order', 'running', $1)`, ['e'.repeat(64)]);
    const orderWs = await connect(base, token);
    const orderIo = frameReader(orderWs);
    hello(orderIo, 'hello_order');
    assert.equal((await orderIo.response('hello_order')).ok, true);
    await pool.query(`INSERT INTO agent_messages (thread_id, role, content) VALUES (1, 'user', 'order prompt')`);
    const orderBase = { sessionId: 'ses_hub', runId: 'run_order', requestId: 'req_order' };
    orderIo.send({ type: 'event', event: 'run.event', payload: { ...orderBase, sequence: 10,
      event: { sequence: 10, type: 'assistant.delta', payload: { text: ' ' } } } });
    orderIo.send({ type: 'event', event: 'run.event', payload: { ...orderBase, sequence: 11,
      event: { sequence: 11, type: 'assistant.reasoning', payload: { text: 'think first' } } } });
    orderIo.send({ type: 'event', event: 'run.event', payload: { ...orderBase, sequence: 12,
      event: { sequence: 12, type: 'assistant.reasoning', payload: { text: ' and more' } } } });
    orderIo.send({ type: 'event', event: 'run.event', payload: { ...orderBase, sequence: 13,
      event: { sequence: 13, type: 'assistant.delta', payload: { text: 'answer' } } } });
    orderIo.send({ type: 'event', event: 'run.event', payload: { ...orderBase, sequence: 14,
      event: { sequence: 14, type: 'assistant.message.completed', payload: { text: 'answer' } } } });
    await waitFor(() => pool.query('SELECT connector_sequence FROM agent_threads WHERE id=1')
      .then(r => r.rows[0]?.connector_sequence === 14));
    const ordered = (await pool.query("SELECT role, content FROM agent_messages WHERE thread_id=1 ORDER BY id DESC LIMIT 2")).rows.reverse();
    assert.deepEqual(ordered.map(row => row.role), ['reasoning', 'assistant']);
    assert.equal(ordered[0].content, 'think first and more');
    assert.equal(ordered[1].content, 'answer');
    orderWs.close();
    await waitFor(() => orderWs.readyState === WebSocket.CLOSED);
    await pool.query("UPDATE agent_connector_runs SET status = 'succeeded' WHERE request_id = 'req_order'");

    // Binding a session that already has history imports user/assistant rows
    // through events.history without duplicating the CR cursor.
    const historyWs = await connect(base, token);
    const historyIo = frameReader(historyWs);
    hello(historyIo, 'hello_history');
    assert.equal((await historyIo.response('hello_history')).ok, true);
    const importPromise = hub.importSessionHistory('conn_hub', 1, { sessionId: 'ses_hub', after: 20, maxPages: 1 });
    const historyRequest = await historyIo.next(frame => frame.type === 'request' && frame.method === 'events.history');
    assert.equal(historyRequest.params.after, 20);
    answer(historyIo, historyRequest, {
      sessionId: 'ses_hub', lastSequence: 24, nextAfter: 24, hasMore: false,
      events: [
        { sequence: 21, type: 'user.input', payload: { text: 'from tui' } },
        { sequence: 22, type: 'assistant.reasoning', payload: { text: 'tui thinking' } },
        { sequence: 23, type: 'assistant.message.completed', payload: { text: 'tui answer' } },
        { sequence: 24, runId: 'run_history', type: 'recap.completed', payload: {
          status: 'completed', summary: '历史复核', cycle: 2, evidence: ['test passed'],
        } },
      ],
    });
    const imported = await importPromise;
    assert.equal(imported.imported, 4);
    const importedRows = (await pool.query("SELECT role, content, tool_calls FROM agent_messages WHERE thread_id=1 ORDER BY id DESC LIMIT 4")).rows.reverse();
    assert.deepEqual(importedRows.map(row => row.role), ['user', 'reasoning', 'assistant', 'recap']);
    assert.equal(importedRows[3].content, '历史复核');
    assert.equal(importedRows[3].tool_calls.runId, 'run_history');
    assert.deepEqual(importedRows[3].tool_calls.evidence, ['test passed']);
    assert.equal(importedRows[0].content, 'from tui');
    assert.equal(importedRows[2].content, 'tui answer');
    // Reconnect reconciliation restores a run that is actually still alive
    // instead of leaving the thread blocked on manual review.
    await pool.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, run_id, status, prompt_digest)
      VALUES (1, 'conn_hub', 1, 'req_recovered', 'run_recovered', 'interrupted', $1)`, ['91'.repeat(32)]);
    const liveConnection = hub.connections.get('conn_hub');
    const originalRequest = hub.request;
    hub.request = async (_connectorId, method, params) => {
      if (method === 'runs.status') {
        return params.requestId === 'req_recovered'
          ? { status: 'running', runId: 'run_recovered', lastSequence: 30 }
          : { status: 'interrupted' };
      }
      if (method === 'events.history') return { events: [], lastSequence: 0, hasMore: false };
      return {};
    };
    const recoveredEvent = new Promise(resolve => {
      const off = hub.subscribe(1, event => {
        if (!event.recovered || event.requestId !== 'req_recovered') return;
        off();
        resolve(event);
      });
    });
    await hub._reconcileConnectorRuns(liveConnection);
    assert.equal((await recoveredEvent).status, 'running');
    hub.request = originalRequest;
    assert.equal((await pool.query("SELECT status FROM agent_connector_runs WHERE request_id='req_recovered'")).rows[0].status, 'running');
    await pool.query("UPDATE agent_connector_runs SET status = 'succeeded' WHERE request_id = 'req_recovered'");
    // A server-side watcher keeps persisting/notifying for an in-flight run
    // even when no browser tab is subscribed.
    const watchPromise = hub.watchRun('conn_hub', 1, 'ses_hub', 'run_watch');
    const watchRequest = await historyIo.next(frame => frame.type === 'request' && frame.method === 'events.subscribe');
    assert.equal(watchRequest.params.runId, 'run_watch');
    answer(historyIo, watchRequest, { subscriptionId: 'sub_watch' });
    assert.ok(await watchPromise);
    assert.equal(hub.runWatchers.has('conn_hub:1:run_watch'), true);
    const unwatchPromise = hub.unwatchRun('conn_hub', 1, 'run_watch');
    const unwatchRequest = await historyIo.next(frame => frame.type === 'request' && frame.method === 'events.unsubscribe');
    assert.equal(unwatchRequest.params.subscriptionId, 'sub_watch');
    answer(historyIo, unwatchRequest, { unsubscribed: true, subscriptionId: 'sub_watch' });
    await unwatchPromise;
    assert.equal(hub.runWatchers.has('conn_hub:1:run_watch'), false);
    // TUI-origin runs have no CR ledger row but must still stream into the
    // same transcript, including prompts, approvals and terminal state.
    const externalBase = { sessionId: 'ses_hub', runId: 'run_external', requestId: 'req_external' };
    historyIo.send({ type: 'event', event: 'run.event', payload: { ...externalBase, sequence: 40,
      event: { sequence: 40, type: 'user.input', payload: { text: 'tui prompt' } } } });
    historyIo.send({ type: 'event', event: 'run.event', payload: { ...externalBase, sequence: 41,
      event: { sequence: 41, type: 'assistant.reasoning', payload: { text: 'tui think' } } } });
    historyIo.send({ type: 'event', event: 'run.event', payload: { ...externalBase, sequence: 42,
      event: { sequence: 42, type: 'assistant.delta', payload: { text: 'tui answer' } } } });
    historyIo.send({ type: 'event', event: 'run.event', payload: { ...externalBase, sequence: 43,
      event: { sequence: 43, type: 'assistant.message.completed', payload: { text: 'tui answer' } } } });
    const externalApproval = new Promise(resolve => {
      const off = hub.subscribe(1, event => {
        if (event.kind !== 'approval.requested' || event.approvalId !== 'apr_external') return;
        off();
        resolve(event);
      });
    });
    historyIo.send({ type: 'event', event: 'approval.requested', payload: {
      sessionId: 'ses_hub', runId: 'run_external', approvalId: 'apr_external', capability: 'shell.exec', summary: 'TUI approval',
    } });
    assert.equal((await externalApproval).external, true);
    const resolvedApproval = new Promise(resolve => {
      const off = hub.subscribe(1, event => {
        if (event.kind !== 'approval.resolved' || event.approvalId !== 'apr_external') return;
        off();
        resolve(event);
      });
    });
    const externalInput = new Promise(resolve => {
      const off = hub.subscribe(1, event => {
        if (event.kind !== 'input.requested' || event.inputRequestId !== 'inp_external') return;
        off();
        resolve(event);
      });
    });
    historyIo.send({ type: 'event', event: 'input.requested', payload: {
      sessionId: 'ses_hub', runId: 'run_external', inputRequestId: 'inp_external',
      question: 'Environment?', options: ['staging', 'production'],
      questions: [{ id: 'q1', kind: 'single', question: 'Environment?',
        options: [{ label: 'staging' }, { label: 'production' }, { label: '其他', other: true }] }],
    } });
    const inputEvent = await externalInput;
    assert.equal(inputEvent.external, true);
    assert.equal(inputEvent.questions[0].kind, 'single');
    assert.equal(inputEvent.questions[0].options[2].other, true);
    historyIo.send({ type: 'event', event: 'run.event', payload: { ...externalBase, sequence: 44,
      event: { sequence: 44, type: 'approval.resolved', payload: { approval_id: 'apr_external', decision: 'allow' } } } });
    assert.equal((await resolvedApproval).decision, 'allow');
    const externalStatus = new Promise(resolve => {
      const off = hub.subscribe(1, event => {
        if (event.kind !== 'run.status' || event.runId !== 'run_external' || event.status !== 'succeeded') return;
        off();
        resolve(event);
      });
    });
    historyIo.send({ type: 'event', event: 'run.event', payload: { ...externalBase, sequence: 45,
      event: { sequence: 45, type: 'run.completed', payload: {} } } });
    assert.equal((await externalStatus).external, true);
    const permissionChanged = new Promise(resolve => {
      const off = hub.subscribe(1, event => {
        if (event.kind !== 'permission.changed' || event.permissionMode !== 'acceptEdits') return;
        off();
        resolve(event);
      });
    });
    historyIo.send({ type: 'event', event: 'run.event', payload: { ...externalBase, sequence: 46,
      event: { sequence: 46, type: 'permission.changed', payload: { from: 'default', to: 'acceptEdits', source: 'user' } } } });
    assert.equal((await permissionChanged).source, 'ba');
    await waitFor(() => pool.query('SELECT connector_sequence FROM agent_threads WHERE id=1')
      .then(r => r.rows[0]?.connector_sequence === 46));
    assert.equal((await pool.query('SELECT permission_mode FROM agent_threads WHERE id=1')).rows[0].permission_mode, 'acceptEdits');
        const externalRows = (await pool.query("SELECT role, content FROM agent_messages WHERE thread_id=1 ORDER BY id DESC LIMIT 3")).rows.reverse();
    assert.deepEqual(externalRows.map(row => row.role), ['user', 'reasoning', 'assistant']);
    assert.equal(externalRows[0].content, 'tui prompt');
    assert.equal(externalRows[2].content, 'tui answer');

    // A TTL session watcher keeps the thread mirrored after the page closes.
        const threadWatchPromise = hub.watchThread('conn_hub', 1, 'ses_hub');
    const threadWatchRequest = await historyIo.next(frame => frame.type === 'request' && frame.method === 'events.subscribe');
    answer(historyIo, threadWatchRequest, { subscriptionId: 'sub_thread' });
    await threadWatchPromise;
    assert.equal(hub.threadWatchers.has('thread:conn_hub:1'), true);
    const threadUnwatchPromise = hub.unwatchThread('conn_hub', 1);
    const threadUnwatchRequest = await historyIo.next(frame => frame.type === 'request' && frame.method === 'events.unsubscribe');
    answer(historyIo, threadUnwatchRequest, { unsubscribed: true, subscriptionId: 'sub_thread' });
    await threadUnwatchPromise;
    assert.equal(hub.threadWatchers.has('thread:conn_hub:1'), false);
    historyWs.close();
    await waitFor(() => historyWs.readyState === WebSocket.CLOSED);
    await pool.query(`INSERT INTO agent_connector_runs
      (thread_id, connector_id, user_id, request_id, run_id, status, prompt_digest)
      VALUES (1, 'conn_hub', 1, 'req_tool_fail', 'run_tool_fail', 'running', $1)`, ['a1'.repeat(32)]);
    const failWs = await connect(base, token);
    const failIo = frameReader(failWs);
    hello(failIo, 'hello_fail');
    assert.equal((await failIo.response('hello_fail')).ok, true);
    failIo.send({ type: 'event', event: 'run.event', payload: { sessionId: 'ses_hub', runId: 'run_tool_fail',
      requestId: 'req_tool_fail', sequence: 47,
      event: { sequence: 47, type: 'tool.requested', payload: { tool: 'bash', arguments: { command: 'false' }, call_id: 'call_fail' } } } });
    failIo.send({ type: 'event', event: 'run.event', payload: { sessionId: 'ses_hub', runId: 'run_tool_fail',
      requestId: 'req_tool_fail', sequence: 48,
      event: { sequence: 48, type: 'tool.failed', payload: { tool: 'bash', error: 'boom', call_id: 'call_fail' } } } });
    await waitFor(() => hookNotifications.some(event =>
      event.harness === 'blora_agent' && event.event === 'tool_use_failure' && event.toolName === 'bash'));
    failWs.close();
    await waitFor(() => failWs.readyState === WebSocket.CLOSED);

    // OAuth 自助注册的连接器随授权撤销一起失效；授权行缺失同样拒绝升级。
    await pool.query('CREATE TABLE oauth_authorizations (id BIGSERIAL PRIMARY KEY, revoked_at TIMESTAMPTZ)');
    await pool.query('INSERT INTO oauth_authorizations (id) VALUES (7)');
    const oauthToken = `crc_${randomBytes(32).toString('base64url')}`;
    await pool.query(`INSERT INTO agent_connectors (id,user_id,name,token_hash,token_prefix,authorization_id,client_id,source)
      VALUES ('conn_oauth',1,'OAuth host',$1,'crc_oauth',7,'blora-agent','oauth')`,
    [createHash('sha256').update(oauthToken).digest('hex')]);
    const oauthWs = await connect(base, oauthToken);
    const oauthIo = frameReader(oauthWs);
    hello(oauthIo, 'hello_oauth', 'conn_oauth');
    assert.equal((await oauthIo.response('hello_oauth')).ok, true);
    await pool.query('UPDATE oauth_authorizations SET revoked_at = now() WHERE id = 7');
    assert.equal((await pool.query("SELECT status FROM agent_connectors WHERE id='conn_oauth'")).rows[0].status, 'active');
    await assert.rejects(connect(base, oauthToken), error => error.statusCode === 403);
    await pool.query('DELETE FROM oauth_authorizations WHERE id = 7');
    await assert.rejects(connect(base, oauthToken), error => error.statusCode === 403);
    oauthWs.close();
    await waitFor(() => oauthWs.readyState === WebSocket.CLOSED);

    console.log('Connector hub: upgrade auth, hello rejection, RPC, heartbeat, events, approvals, replacement, authorization revocation and disconnect passed.');
  } finally {
    await hub.close();
    await new Promise(resolve => server.close(resolve));
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
