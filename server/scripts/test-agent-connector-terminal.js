'use strict';

// Real HTTP, sessions, scoped TOTP, relay protocol and isolated PostgreSQL;
// the connector is an in-memory transport, never a host shell.
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const express = require('express');
const session = require('express-session');
const speakeasy = require('speakeasy');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { createFixture } = require('./test-support/connector-route-fixture');

async function main() {
  const cluster = createIsolatedPostgres('connector-terminal');
  let pool, server, hub;
  try {
    pool = await createFixture(cluster);
    await cluster.assertIsolation(pool);
    await pool.query(`ALTER TABLE users ADD COLUMN is_admin boolean DEFAULT false;
      INSERT INTO agent_connectors(id,user_id,name,token_hash,token_prefix) VALUES ('local',1,'fixture','hash','one');
      INSERT INTO agent_threads(user_id,mode,connector_id,daemon_session_id) VALUES
        (1,'local','local','session_one'),(2,'local','local','session_two');`);
    const audit = [], calls = [];
    require.cache[require.resolve('../models/database')] = { loaded: true, exports: { pool } };
    require.cache[require.resolve('../utils/audit-log')] = { loaded: true, exports: {
      ACTIONS: new Proxy({}, { get: (_, key) => key }), logAction: async entry => audit.push(entry),
    } };
    ({ hub } = require('../utils/agent-connector-hub'));
    const socket = new EventEmitter();
    socket.readyState = 1;
    socket.close = () => socket.emit('close');
    const output = Buffer.from('only-on-terminal').toString('base64');
    const send = data => socket.emit('message', JSON.stringify(data));
    const emit = (event, extra) => send({ type: 'event', event,
      payload: { sessionId: 'session_one', terminalId: 'pty1', ...extra } });
    socket.send = raw => {
      const { method, params, id } = JSON.parse(raw);
      calls.push({ method, params });
      if (method === 'terminal.open') {
        emit('terminal.output', { data: 'YWJj', terminalId: 'wrong' });
        emit('terminal.output', { data: output });
      }
      send({ type: 'response', id, ok: true, result: method === 'terminal.open' ? { terminalId: 'pty1' } : { ok: true } });
    };
    await hub._handleConnection(socket, {}, { id: 'local', userId: 1 });
    const connection = hub.connections.get('local');
    connection.hello = true;
    connection.remoteCapabilities = new Set(['terminal.pty', 'files.read']);
    const app = express();
    app.use(express.json());
    app.use(session({ secret: 'isolated-session', resave: false, saveUninitialized: false }));
    const { grantSudo, SCOPE_CONNECTOR_TERMINAL } = require('../utils/step-up');
    app.get('/fixture', (req, res) => {
      req.session.user = { id: 1, username: 'one' };
      req.session.csrfToken = 'test';
      grantSudo(req, req.session.user, 'totp', req.query.scope);
      res.json({});
    });
    app.use(require('../middleware/csrf').csrfProtection);
    app.use('/api/security', require('../routes/security-step-up'));
    app.use('/api/connectors', require('../routes/connectors'));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const login = async scope => (await fetch(`${base}/fixture?scope=${scope}`)).headers.get('set-cookie').split(';')[0];
    const cookie = await login('connector.manage');
    const headers = { cookie, origin: base, 'x-csrf-token': 'test', 'content-type': 'application/json' };
    const call = async (path, body, overrides, status = 200) => {
      const response = await fetch(base + path, { headers: { ...headers, ...overrides },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
      const value = await response.json();
      assert.equal(response.status, status, `${path}: ${JSON.stringify(value)}`);
      return value;
    };
    const path = '/api/connectors/threads/1/terminal';
    const open = path + '/open', pty = path + '/pty1', size = { cols: 90, rows: 30 };
    process.env.CR_CONNECTOR_PTY = '0';
    assert.deepEqual((await call('/api/connectors'))[0].capabilities, ['files.read']);
    await call(open, size, {}, 404);
    delete process.env.CR_CONNECTOR_PTY;
    assert.ok((await call('/api/connectors'))[0].capabilities.includes('terminal.pty'));
    const scope = SCOPE_CONNECTOR_TERMINAL;
    const methods = '/api/security/step-up/methods?scope=' + scope;
    assert.equal((await call(methods)).sudo.active, false);
    await call(open, size, {}, 401);
    await call('/api/security/step-up', { scope, totp: speakeasy.totp({ secret: 'JBSWY3DPEHPK3PXP', encoding: 'base32' }) });
    assert.equal((await call(methods)).sudo.active, true);
    assert.equal((await call('/api/security/step-up/methods?scope=connector.manage')).sudo.active, false);
    await call(open, size, { origin: 'https://invalid.example' }, 403);
    await call(open, size, { 'x-csrf-token': 'wrong' }, 403);
    await call(open.replace('/1/', '/2/'), size, {}, 404);
    await call(open, { ...size, cols: 241 }, {}, 400);
    connection.remoteCapabilities.delete('terminal.pty');
    await call(open, size, {}, 409);
    connection.remoteCapabilities.add('terminal.pty');
    assert.equal(calls.length, 0);
    assert.deepEqual(await call(open, { ...size, sessionId: 'forged' }), { terminalId: 'pty1' });
    assert.deepEqual(calls[0].params, { ...size, sessionId: 'session_one' });
    await call(open, size, {}, 409);
    await call(pty + '/close', {}, { cookie: await login(scope) }, 404);
    await call(pty + '/events', null, { origin: 'https://invalid.example' }, 403);
    const stream = async () => {
      const response = await fetch(base + pty + '/events', { headers, signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      assert.equal((await reader.read()).value, `data: ${JSON.stringify({ kind: 'terminal.output', data: output })}\n\n`);
      return reader;
    };
    const first = await stream();
    await call(pty + '/events', null, {}, 409);
    await call(pty + '/input', { data: '汉'.repeat(1400) }, {}, 400);
    const data = '不记录输入\r';
    await call(pty + '/input', { data, terminalId: 'forged' });
    assert.deepEqual(calls.at(-1), { method: 'terminal.input', params: { data, sessionId: 'session_one', terminalId: 'pty1' } });
    await call(pty + '/resize', size);
    assert.equal(calls.at(-1).method, 'terminal.resize');
    emit('terminal.exit', { exitCode: 7 });
    assert.equal((await first.read()).value, 'data: {"kind":"terminal.exit","exitCode":7}\n\n');
    assert.equal((await first.read()).done, true);
    assert.equal(connection.terminals.size, 0);
    await call(open, size);
    await call(pty + '/close', {});
    assert.equal(calls.at(-1).method, 'terminal.close');
    await call(open, size);
    await (await stream()).cancel();
    for (let i = 0; i < 50 && connection.terminals.size; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(connection.terminals.size, 0);
    assert.equal(calls.at(-1).method, 'terminal.close');
    await call(open, size);
    connection.terminals.get('session_one').schedule(1);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(connection.terminals.size, 0);
    await call(open, size);
    const last = await stream();
    await hub.disconnect('local');
    assert.match((await last.read()).value, /terminal.exit/);
    assert.equal(connection.terminals.size, 0);
    assert.equal((await pool.query('SELECT * FROM agent_messages')).rowCount, 0);
    assert.ok(audit.some(entry => entry.details?.reason === 'timeout'));
    assert.ok(!JSON.stringify(audit).includes(output) && !JSON.stringify(audit).includes('不记录输入'));
    console.log('Connector terminal isolation, scoped sudo, CSRF, SSE, RPC, cleanup and audit passed');
  } finally {
    server?.closeAllConnections();
    server?.close();
    await hub?.close();
    await pool?.end();
    cluster.stop();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
