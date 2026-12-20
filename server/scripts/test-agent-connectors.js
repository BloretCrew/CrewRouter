'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureAgentConnectorSchema } = require('../utils/agent-connector-schema');
const { ensureSudoSecuritySchema } = require('../db/migrations/security');

const source = fs.readFileSync(path.resolve(__dirname, '../routes/connectors.js'), 'utf8');

function exportedHandler(dependencies = {}) {
  let router;
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require(name) {
      if (name === 'express') {
        const express = () => {
          const routes = [];
          const api = { routes };
          for (const method of ['get', 'post', 'put', 'patch']) api[method] = (route, ...handlers) => routes.push({ method, route, handlers });
          router = api;
          return api;
        };
        express.Router = express;
        return express;
      }
      const replacements = {
        '../models/database': { pool: dependencies.pool },
        '../logger': { info() {}, warn() {}, error() {} },
        '../config-loader': dependencies.config || { app: {} },
        '../middleware/auth': { requireAuth: (_req, _res, next) => next() },
        '../utils/audit-log': { ACTIONS: new Proxy({}, { get: (_target, key) => String(key) }), logAction: async () => {} },
        '../utils/agent-connector-hub': dependencies.hub || { hub: { isOnline: () => false, request: async () => ({}), disconnect: async () => {} } },
        '../utils/agent-connector-protocol': require('../utils/agent-connector-protocol'),
        '../utils/agent-connector-security': dependencies.security || require('../utils/agent-connector-security'),
      };
      if (Object.hasOwn(replacements, name)) return replacements[name];
      return require(name);
    },
  }, {
    Buffer,
    filename: path.resolve(__dirname, '../routes/connectors.js'),
    URL,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  assert(router);
  return router;
}

async function fixture(cluster) {
  const pool = new Pool({ ...cluster.connection, max: 4 });
  await pool.query(`
    CREATE TABLE users (
      id SERIAL PRIMARY KEY, username TEXT, two_factor_enabled BOOLEAN DEFAULT TRUE,
      totp_secret JSONB, passkeys JSONB DEFAULT '[]', security_epoch INTEGER NOT NULL DEFAULT 0,
      suspended_until TIMESTAMPTZ, suspended_scope VARCHAR(16)
    );
    INSERT INTO users (username, two_factor_enabled, totp_secret) VALUES
      ('one', TRUE, '{"base32":"JBSWY3DPEHPK3PXP"}'),
      ('two', TRUE, '{"base32":"KRSXG5DSN5XGK6BX"}');
    CREATE TABLE agent_threads (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mode VARCHAR(16) NOT NULL DEFAULT 'manage', title VARCHAR(200) NOT NULL DEFAULT '新对话',
      model_id VARCHAR(100) NOT NULL DEFAULT '', created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now(), connector_id TEXT, daemon_session_id VARCHAR(100),
      connector_sequence INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE agent_messages (
      id SERIAL PRIMARY KEY, thread_id INTEGER NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
      role VARCHAR(16) NOT NULL, content TEXT, tool_calls JSONB, attachments JSONB, tool_call_id VARCHAR(100),
      tool_name VARCHAR(80), created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await ensureAgentConnectorSchema(pool);
  await ensureAgentConnectorSchema(pool);
  await ensureSudoSecuritySchema(pool);
  await ensureSudoSecuritySchema(pool);
  return pool;
}

function handlerFor(router, method, route) {
  const record = router.routes.find(item => item.method === method && item.route === route);
  assert(record, `missing ${method} ${route}`);
  return record.handlers[record.handlers.length - 1];
}

function req(overrides = {}) {
  return {
    authUser: { id: 1, username: 'one' },
    session: { user: { id: 1, username: 'one' } },
    body: {}, query: {}, params: {}, ip: '127.0.0.1', protocol: 'http',
    get(name) { return name === 'host' ? 'localhost:3000' : ''; },
    ...overrides,
  };
}

function res() {
  return {
    statusCode: 200,
    payload: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; },
    setHeader(name, value) { this.headers[name] = value; },
  };
}

async function main() {
  const cluster = createIsolatedPostgres('agent-connectors');
  const pool = await fixture(cluster);
  try {
    await cluster.assertIsolation(pool);
    const requests = [];
    let online = true;
    let runStartBarrier = null;
    const hub = { isOnline: id => online && id === 'conn_test',
      connectorCapabilities: () => ['runs.model'],
      connectorVersion: id => id === 'conn_test' ? '27.0.0-beta.5' : null,
      supportsCapability: (id, capability) => id === 'conn_test' && ['runs.model', 'runs.recap'].includes(capability),
      watchRun: async () => null,
      unwatchRun: async () => {},
      watchThread: async () => {},
      unwatchThread: async () => {},
      importSessionHistory: async () => {},
      request: async (...args) => {
      requests.push(args);
      if (args[1] === 'runs.start') {
        if (runStartBarrier) {
          const barrier = runStartBarrier;
          barrier.calls += 1;
          barrier.entered?.();
          await barrier.release;
        }
        return { runId: 'run_resumed', status: 'running' };
      }
      if (args[1] === 'pending.list') return { approvals: [{ approvalId: 'apr_pending', runId: 'run_input' }], inputs: [] };
      if (args[1] === 'workspaces.list') return { workspaces: [{ id: 'ws_demo', name: 'demo', path: '/tmp/demo', lastSessionId: null, updatedAt: '2026-12-11T00:00:00Z', default: true }], defaultId: 'ws_demo', roots: ['/tmp/demo'] };
      if (args[1] === 'workspaces.add') return { id: 'ws_added', name: 'added', path: args[2].path, lastSessionId: null, updatedAt: '2026-12-11T00:00:00Z' };
      if (args[1] === 'workspaces.browse') return { path: args[2].path || '/tmp/demo', parent: null, default: '/tmp/demo', roots: ['/tmp/demo'], entries: [{ name: 'sub', path: '/tmp/demo/sub', type: 'dir' }] };
      if (args[1] === 'sessions.create') return { sessionId: 'ses_created', title: args[2].title || null, mode: args[2].mode || 'code', workspace: '/tmp/demo', workspaceId: args[2].workspaceId || 'ws_demo', lastSequence: 0 };
      if (args[1] === 'sessions.mode') return { sessionId: args[2].sessionId, mode: args[2].mode };
      if (args[1] === 'sessions.permission') return { sessionId: args[2].sessionId, permissionMode: args[2].permission };
      if (args[1] === 'approval.resolve') return { resolved: args[2].approvalId, allow: false };
      return { sessions: [] };
    }, disconnect: async id => { online = false; requests.push(['disconnect', id]); }, publish() {} };
    const security = {
      ...require('../utils/agent-connector-security'),
      verifyStepUp: async () => ({ ok: true }),
    };
    const router = exportedHandler({ pool, hub: { hub }, security });

    const pairRoute = handlerFor(router, 'post', '/pair');
    const pairingRoute = handlerFor(router, 'post', '/pairing');
    const listRoute = handlerFor(router, 'get', '/');

    // Pairing endpoint rejects unknown codes without creating connectors.
    let response = res();
    await pairRoute(req({ body: { code: 'AAAA-BBBB', name: 'desktop' } }), response);
    assert.equal(response.statusCode, 401);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM agent_connectors')).rows[0].count, 0);

    // Seed a valid consumed pairing and connector for ownership and list checks.
    const crypto = require('crypto');
    const token = `crc_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query(`INSERT INTO agent_connectors (id,user_id,name,token_hash,token_prefix) VALUES ('conn_test',1,'Workstation',$1,'crc_abcdefgh')`, [tokenHash]);
    response = res();
    await listRoute(req(), response);
    assert.equal(response.payload.length, 1);
    assert.equal(response.payload[0].token, undefined);
    assert.equal(response.payload[0].tokenPrefix, 'crc_abcdefgh');
    assert.equal(response.payload[0].online, true);
    assert.equal(response.payload[0].version, '27.0.0-beta.5');
    assert.equal(response.payload[0].supportsModelPin, true);

    // Device rename: validated, scoped to the owner, and persisted.
    const renameRoute = handlerFor(router, 'patch', '/:id');
    response = res();
    await renameRoute(req({ params: { id: 'conn_test' }, body: { name: '  Studio Mac  ' } }), response);
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
    assert.deepEqual(JSON.parse(JSON.stringify(response.payload)), { id: 'conn_test', name: 'Studio Mac' });
    assert.equal((await pool.query('SELECT name FROM agent_connectors WHERE id = $1', ['conn_test'])).rows[0].name, 'Studio Mac');

    // Same name is an idempotent no-op.
    response = res();
    await renameRoute(req({ params: { id: 'conn_test' }, body: { name: 'Studio Mac' } }), response);
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
    assert.equal(response.payload.name, 'Studio Mac');

    // Blank, oversized (by UTF-8 bytes) and non-string names are rejected.
    for (const body of [{ name: '   ' }, {}, { name: 'x'.repeat(101) }, { name: '汉'.repeat(34) }, { name: 42 }]) {
      response = res();
      await renameRoute(req({ params: { id: 'conn_test' }, body }), response);
      assert.equal(response.statusCode, 400, JSON.stringify(response.payload));
      assert.equal(response.payload.code, 'invalid_name');
    }
    assert.equal((await pool.query('SELECT name FROM agent_connectors WHERE id = $1', ['conn_test'])).rows[0].name, 'Studio Mac');

    // Another user cannot rename the connector, and unknown ids are 404.
    response = res();
    await renameRoute(req({ authUser: { id: 2, username: 'two' }, session: { user: { id: 2, username: 'two' } }, params: { id: 'conn_test' }, body: { name: 'Hijack' } }), response);
    assert.equal(response.statusCode, 404);
    assert.equal((await pool.query('SELECT name FROM agent_connectors WHERE id = $1', ['conn_test'])).rows[0].name, 'Studio Mac');
    response = res();
    await renameRoute(req({ params: { id: 'conn_missing' }, body: { name: 'Ghost' } }), response);
    assert.equal(response.statusCode, 404);

    // The list endpoint reflects the renamed device.
    response = res();
    await listRoute(req(), response);
    assert.equal(response.payload[0].name, 'Studio Mac');

    // Thread binding fields are repeatable and enforce per-connector daemon-session uniqueness.
    await pool.query(`INSERT INTO agent_threads (user_id,title,connector_id,daemon_session_id) VALUES (1,'local','conn_test','ses_1')`);
    await assert.rejects(pool.query(`INSERT INTO agent_threads (user_id,title,connector_id,daemon_session_id) VALUES (1,'duplicate','conn_test','ses_1')`), { code: '23505' });

    // Legacy rows without a stored permission mode expose auto, not an empty
    // value that could be mistaken for an unrestricted mode downstream.
    const threadRoute = handlerFor(router, 'get', '/threads/:threadId');
    response = res();
    await threadRoute(req({ params: { threadId: '1' } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.payload.permissionMode, 'auto');

    // Canonical auto must remain auto. Bypass requires per-request confirmation
    // and is forwarded with that explicit confirmation, never inferred from a
    // saved mode.
    const permissionRoute = handlerFor(router, 'post', '/threads/:threadId/permission');
    response = res();
    await permissionRoute(req({ params: { threadId: '1' }, body: { permission: 'auto' } }), response);
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
    assert.equal(response.payload.permissionMode, 'auto');
    assert.equal(requests.at(-1)[1], 'sessions.permission');
    assert.equal(requests.at(-1)[2].permission, 'auto');
    assert.equal(requests.at(-1)[2].confirmed, undefined);

    response = res();
    await permissionRoute(req({ params: { threadId: '1' }, body: { permission: 'bypassPermissions' } }), response);
    assert.equal(response.statusCode, 400);
    assert.equal(response.payload.code, 'confirmation_required');

    response = res();
    await permissionRoute(req({ params: { threadId: '1' }, body: { permission: 'bypassPermissions', confirmed: true } }), response);
    assert.equal(response.statusCode, 200, JSON.stringify(response.payload));
    assert.equal(response.payload.permissionMode, 'bypassPermissions');
    assert.equal(requests.at(-1)[2].confirmed, true);

    // Run rows are idempotent by request id and only one running run may exist per thread.
    const promptDigest = require('crypto').createHash('sha256').update('Explain integration').digest('hex');
    await pool.query(`INSERT INTO agent_connector_runs (thread_id,connector_id,user_id,request_id,status,prompt_digest)
      VALUES (1,'conn_test',1,'req_1','running',$1)`, [promptDigest]);
    await assert.rejects(pool.query(`INSERT INTO agent_connector_runs (thread_id,connector_id,user_id,request_id,status,prompt_digest)
      VALUES (1,'conn_test',1,'req_2','running','${'b'.repeat(64)}')`), { code: '23505' });
    await assert.rejects(pool.query(`INSERT INTO agent_connector_runs (thread_id,connector_id,user_id,request_id,status,prompt_digest)
      VALUES (1,'conn_test',1,'req_1','interrupted','${'c'.repeat(64)}')`), { code: '23505' });
    await pool.query(`UPDATE agent_connector_runs SET status='succeeded' WHERE request_id='req_1'`);

    // Cross-user access does not reveal another user's connector or thread.
    const sessionsRoute = handlerFor(router, 'get', '/:id/sessions');
    const requestsBeforeCrossUser = requests.length;
    response = res();
    await sessionsRoute(req({ authUser: { id: 2, username: 'two' }, session: { user: { id: 2, username: 'two' } }, params: { id: 'conn_test' } }), response);
    assert.equal(response.statusCode, 404);
    assert.equal(requests.length, requestsBeforeCrossUser);

    const runsRoute = handlerFor(router, 'post', '/threads/:threadId/runs');
    response = res();
    await runsRoute(req({ authUser: { id: 2 }, session: { user: { id: 2 } }, params: { threadId: '1' }, body: { prompt: 'foreign', requestId: 'req_foreign' } }), response);
    assert.equal(response.statusCode, 404);

    // A saved bypass mode never authorizes the next run without a fresh
    // per-request confirmation; runs without a stored mode default to auto.
    await pool.query(`UPDATE agent_threads SET permission_mode = 'bypassPermissions' WHERE id = 1`);
    response = res();
    await runsRoute(req({ params: { threadId: '1' }, body: { prompt: 'unconfirmed bypass', requestId: 'req_bypass_blocked' } }), response);
    assert.equal(response.statusCode, 400);
    assert.equal(response.payload.code, 'confirmation_required');

    await pool.query(`UPDATE agent_threads SET permission_mode = '' WHERE id = 1`);
    response = res();
    await runsRoute(req({ params: { threadId: '1' }, body: { prompt: 'default permission', requestId: 'req_default_permission' } }), response);
    assert.equal(response.statusCode, 202, JSON.stringify(response.payload));
    assert.equal(requests.at(-1)[2].permission, 'auto');
    await pool.query(`UPDATE agent_connector_runs SET status = 'succeeded' WHERE request_id = 'req_default_permission'`);
    await pool.query(`UPDATE agent_threads SET permission_mode = 'auto' WHERE id = 1`);

    response = res();
    await runsRoute(req({ params: { threadId: '1' }, body: { prompt: 'test', requestId: 'req_bad', recap: 'false' } }), response);
    assert.equal(response.statusCode, 400);
    // Concurrent calls with the same requestId serialize. They share one run
    // record and can both forward the same idempotent connector request while
    // the first response is still in flight.
    let releaseRunStart;
    let releaseFirstRunStart;
    const bothRunStartsEntered = new Promise(resolve => { releaseFirstRunStart = resolve; });
    runStartBarrier = {
      calls: 0,
      release: new Promise(resolve => { releaseRunStart = resolve; }),
      entered() { if (this.calls === 2) releaseFirstRunStart(); },
    };
    const firstResponse = res();
    const secondResponse = res();
    const firstRequest = runsRoute(req({ params: { threadId: '1' }, body: {
      prompt: 'Concurrent request', requestId: 'req_concurrent', recap: false,
    } }), firstResponse);
    const secondRequest = runsRoute(req({ params: { threadId: '1' }, body: {
      prompt: 'Concurrent request', requestId: 'req_concurrent', recap: false,
    } }), secondResponse);
    // Both callers must reach the connector request before either response is
    // allowed to complete. This proves the route does not report session_busy
    // for a duplicate request that is already being forwarded.
    await bothRunStartsEntered;
    assert.equal(runStartBarrier.calls, 2);
    assert.equal(requests.at(-1)[2].recap, false);
    releaseRunStart();
    await Promise.all([firstRequest, secondRequest]);
    runStartBarrier = null;
    assert.equal(firstResponse.statusCode, 202, JSON.stringify(firstResponse.payload));
    assert.equal(secondResponse.statusCode, 202, JSON.stringify(secondResponse.payload));
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM agent_connector_runs
      WHERE thread_id = 1 AND request_id = 'req_concurrent'`)).rows[0].count, 1);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM agent_messages
      WHERE thread_id = 1 AND role = 'user' AND content = 'Concurrent request'`)).rows[0].count, 1);
    await pool.query(`UPDATE agent_connector_runs SET status = 'succeeded' WHERE request_id = 'req_concurrent'`);

    // Workspace selection and mode switching are relayed to the connector and
// reflected in the session/thread responses.
    const workspacesRoute = handlerFor(router, 'get', '/:id/workspaces');
    response = res();
    await workspacesRoute(req({ params: { id: 'conn_test' } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.payload.workspaces[0].id, 'ws_demo');
    assert.equal(response.payload.defaultId, 'ws_demo');

    const browseRoute = handlerFor(router, 'get', '/:id/workspaces/browse');
    response = res();
    await browseRoute(req({ params: { id: 'conn_test' }, query: { path: '/tmp/demo/sub' } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.payload.entries[0].path, '/tmp/demo/sub');
    assert.equal(requests.at(-1)[1], 'workspaces.browse');
    assert.deepEqual(JSON.parse(JSON.stringify(requests.at(-1)[2])), { path: '/tmp/demo/sub' });
    response = res();
    await browseRoute(req({ params: { id: 'conn_test' }, query: {} }), response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(JSON.stringify(requests.at(-1)[2])), {});

    const addWorkspaceRoute = handlerFor(router, 'post', '/:id/workspaces');
    response = res();
    await addWorkspaceRoute(req({ params: { id: 'conn_test' }, body: { path: '/tmp/added' } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.payload.id, 'ws_added');
    assert.equal(requests.at(-1)[1], 'workspaces.add');
    assert.equal(requests.at(-1)[2].path, '/tmp/added');

    const createSessionRoute = handlerFor(router, 'post', '/:id/sessions');
    response = res();
    await createSessionRoute(req({ params: { id: 'conn_test' }, body: { title: 'x', workspaceId: 'ws_demo', mode: 'work' } }), response);
    assert.equal(response.statusCode, 201);
    assert.equal(response.payload.agentMode, 'work');
    assert.equal(response.payload.workspaceId, 'ws_demo');
    assert.equal(requests.at(-1)[1], 'sessions.create');
    assert.equal(requests.at(-1)[2].workspaceId, 'ws_demo');
    assert.equal(requests.at(-1)[2].mode, 'work');

    const modeRoute = handlerFor(router, 'post', '/threads/:threadId/mode');
    response = res();
    await modeRoute(req({ params: { threadId: '1' }, body: { mode: 'agent' } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.payload.mode, 'agent');
    assert.equal(requests.at(-1)[1], 'sessions.mode');
    assert.equal(requests.at(-1)[2].sessionId, 'ses_1');
    assert.equal(requests.at(-1)[2].mode, 'agent');

    // Pending reconciliation must work without a run id (TUI-origin runs have no
// CR ledger row), and an empty query parameter is treated as absent.
    const pendingRoute = handlerFor(router, 'get', '/threads/:threadId/pending');
    response = res();
    await pendingRoute(req({ params: { threadId: '1' }, query: {} }), response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.payload, { approvals: [{ approvalId: 'apr_pending', runId: 'run_input' }], inputs: [] });
    response = res();
    await pendingRoute(req({ params: { threadId: '1' }, query: { runId: '' } }), response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.payload, { approvals: [{ approvalId: 'apr_pending', runId: 'run_input' }], inputs: [] });
    response = res();
    await pendingRoute(req({ params: { threadId: '1' }, query: { runId: 'run_input' } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(requests.at(-1)[1], 'pending.list');
    assert.deepEqual(JSON.parse(JSON.stringify(requests.at(-1)[2])), { sessionId: 'ses_1', runId: 'run_input' });

    // Approval requires the exact active run. Input answers without a matching
    // CR ledger row forward the explicit run id; the connector remains
    // authoritative for whether that run still owns the question.
    const inputRoute = handlerFor(router, 'post', '/threads/:threadId/pending/:id/input');
    response = res();
    await inputRoute(req({ params: { threadId: '1', id: 'inp_1' }, body: { answer: 'yes', runId: 'run_wrong' } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(requests.at(-1)[1], 'input.answer');
    assert.equal(requests.at(-1)[2].runId, 'run_wrong');

    const approvalRoute = handlerFor(router, 'post', '/threads/:threadId/pending/:id/approval');
    response = res();
    await approvalRoute(req({ params: { threadId: '1', id: 'apr_1' }, body: { allow: true, runId: 'run_wrong' } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(requests.at(-1)[1], 'approval.resolve');
    assert.equal(requests.at(-1)[2].runId, 'run_wrong');

    await pool.query(`UPDATE agent_connector_runs SET status='interrupted' WHERE request_id='req_1'`);
    await pool.query(`INSERT INTO agent_messages (thread_id,role,content) VALUES (1,'user','Explain integration')`);
    const reviewRoute = handlerFor(router, 'post', '/threads/:threadId/runs/:requestId/review');
    response = res();
    await reviewRoute(req({ params: { threadId: '1', requestId: 'req_1' }, body: { reviewed: true } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.payload.reviewed, true);
    response = res();
    await reviewRoute(req({ params: { threadId: '1', requestId: 'req_1' }, body: { reviewed: true } }), response);
    assert.equal(response.statusCode, 409);
    // Resuming sends the interrupted prompt under a fresh request id. It never
    // reuses the ambiguous old callback identity and never duplicates the user message.
    const retryRoute = handlerFor(router, 'post', '/threads/:threadId/runs/:requestId/retry');
    response = res();
    await retryRoute(req({ params: { threadId: '1', requestId: 'req_1' }, body: { reviewed: true, permission: 'not-a-mode' } }), response);
    assert.equal(response.statusCode, 400);
    assert.equal(response.payload.code, 'invalid_permission');

    await pool.query(`UPDATE agent_threads SET permission_mode = 'bypassPermissions' WHERE id = 1`);
    response = res();
    await retryRoute(req({ params: { threadId: '1', requestId: 'req_1' }, body: { reviewed: true } }), response);
    assert.equal(response.statusCode, 400);
    assert.equal(response.payload.code, 'confirmation_required');
    await pool.query(`UPDATE agent_threads SET permission_mode = 'auto' WHERE id = 1`);

    response = res();
    await retryRoute(req({ params: { threadId: '1', requestId: 'req_1' }, body: { reviewed: true } }), response);
    assert.equal(response.statusCode, 202, JSON.stringify(response.payload));
    assert.match(response.payload.requestId, /^req_[0-9a-f-]+$/);
    assert.equal(requests.at(-1)[1], 'runs.start');
    assert.equal(JSON.parse(JSON.stringify(requests.at(-1)[2])).prompt, 'Explain integration');

    await pool.query(`UPDATE agent_connector_runs SET status='succeeded'
      WHERE request_id IN ('req_1', 'req_regenerated')`);
    await pool.query(`UPDATE agent_connector_runs SET status='succeeded'
      WHERE status='running'`);

    // When exactly one active run exists, the documented browser body can omit
    // runId and the server supplies it for the wire RPC.
    await pool.query(`INSERT INTO agent_connector_runs (thread_id,connector_id,user_id,request_id,run_id,status,prompt_digest)
      VALUES (1,'conn_test',1,'req_input','run_input','running','${'d'.repeat(64)}')`);
    response = res();
    await inputRoute(req({ params: { threadId: '1', id: 'inp_1' }, body: { answer: 'yes' } }), response);
    assert.equal(response.statusCode, 200);
    const forwarded = requests.at(-1);
    assert.deepEqual(JSON.parse(JSON.stringify(forwarded)), ['conn_test', 'input.answer', {
      sessionId: 'ses_1', runId: 'run_input', inputRequestId: 'inp_1', answer: 'yes',
    }]);

    // A new prompt never starts after an interrupted run until the old run is
    // explicitly reviewed, even if the interruption is the latest local row.
    await pool.query(`UPDATE agent_connector_runs SET status = 'interrupted', reviewed_at = NULL WHERE request_id IN ('req_input', 'req_resumed')`);
    response = res();
    await runsRoute(req({ params: { threadId: '1' }, body: { prompt: 'after interrupt', requestId: 'req_blocked_by_review' } }), response);
    assert.equal(response.statusCode, 409);
    assert.equal(response.payload.code, 'interrupted_review_required');

    // Revocation explicitly denies pending approvals while the connector is
    // still connected, then closes the transport.
    const revokeRoute = handlerFor(router, 'post', '/:id/revoke');
    response = res();
    const totp = '123456';
    const revokeRequest = req({ params: { id: 'conn_test' }, body: { totp } });
    revokeRequest.get = name => name === 'user-agent' ? 'connector-test' : 'localhost:3000';
    await revokeRoute(revokeRequest, response);
    assert.equal(response.statusCode, 200);
    assert.equal(requests.some(item => item[1] === 'approval.resolve'
      && item[2].approvalId === 'apr_pending' && item[2].allow === false), true);
    assert.deepEqual(requests.at(-1), ['disconnect', 'conn_test']);

    const schema = await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'agent_connector%' ORDER BY table_name`);
    assert.deepEqual(schema.rows.map(row => row.table_name), ['agent_connector_pairings', 'agent_connector_runs', 'agent_connectors']);
    console.log('Agent connector schema, ownership, idempotency, approval binding, review and cross-user isolation passed.');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
