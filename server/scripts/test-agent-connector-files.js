'use strict';

const assert = require('node:assert/strict');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { createFixture, loadRouter, request, response, runRoute } = require('./test-support/connector-route-fixture');
const { CONNECTOR_METHODS, CONNECTOR_RELAY_METHODS } = require('../utils/agent-connector-protocol');

async function main() {
  const cluster = createIsolatedPostgres('connector-files');
  let pool;
  try {
    pool = await createFixture(cluster);
    await cluster.assertIsolation(pool);
    await pool.query(`
      INSERT INTO agent_connectors(id,user_id,name,token_hash,token_prefix) VALUES
        ('local',1,'local','hash1','one'), ('other',1,'other','hash2','two');
      INSERT INTO agent_threads(user_id,mode,connector_id,daemon_session_id) VALUES
        (1,'local','local','session_main'), (1,'local','other','session_other');
    `);
    const capabilities = new Set(['files.read', 'files.write', 'processes.read', 'processes.kill']);
    const results = {
      'files.list': { entries: [{ name: 'notes', directory: false }] },
      'files.read': { contents: 'text', revision: 'r1' },
      'files.write': { written: true, revision: 'r2' },
      'processes.list': { processes: [{ id: 'proc', command: 'test', status: 'running' }] },
      'processes.output': { output: 'ok', truncated: false, status: 'running' },
      'processes.kill': { message: 'ok' },
      'sessions.open': { sessionId: 'session_main', workspaceId: 'ws' },
      'sessions.create': { sessionId: 'session_side', workspaceId: 'ws', mode: 'code' },
      'sessions.list': { sessions: [{ sessionId: 'session_side' }, { sessionId: 'unbound' }] },
    };
    const calls = [];
    let online = true;
    const hub = {
      isOnline: () => online,
      connectorVersion: () => 'test',
      connectorCapabilities: () => [...capabilities],
      supportsCapability: (_, capability) => capabilities.has(capability),
      async request(id, method, params) {
        calls.push(JSON.parse(JSON.stringify({ id, method, params })));
        if (params.expectedRevision === 'stale') throw Object.assign(new Error('stale'), { code: 'revision_conflict' });
        return results[method];
      },
    };
    const router = loadRouter({ pool, hub, requireAuth: (req, res, next) => req.authUser ? next() : res.status(401).json({}) });
    const call = (method, route, overrides = {}) => runRoute(router, method, route,
      request(pool, { params: { id: 'local', threadId: '1', processId: 'proc' }, ...overrides }), response());
    const connectors = await call('get', '/');
    assert.deepEqual(connectors.payload[0].capabilities, [...capabilities]);
    const content = '/threads/:threadId/files/content';
    const body = { path: 'notes', contents: '', expectedRevision: 'r1' };
    for (const [verb, route, method, params] of [
      ['get', '/threads/:threadId/files', 'files.list', { path: '' }],
      ['get', content, 'files.read', { path: 'notes' }],
      ['put', content, 'files.write', body],
      ['get', '/threads/:threadId/processes', 'processes.list', {}],
      ['get', '/threads/:threadId/processes/:processId/output', 'processes.output', { processId: 'proc' }],
      ['post', '/threads/:threadId/processes/:processId/kill', 'processes.kill', { processId: 'proc' }],
    ]) {
      assert.ok(CONNECTOR_METHODS.has(method) && CONNECTOR_RELAY_METHODS.includes(method));
      const input = { query: { path: params.path, sessionId: 'forged' }, body: { ...body, sessionId: 'forged' } };
      const before = calls.length;
      assert.equal((await call(verb, route, { ...input, authUser: null })).statusCode, 401);
      assert.equal((await call(verb, route, { ...input, user: { id: 2 } })).statusCode, 404);
      assert.equal(calls.length, before);
      const res = await call(verb, route, input);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.payload, results[method]);
      assert.deepEqual(calls.at(-1), { id: 'local', method, params: { sessionId: 'session_main', ...params } });
    }
    const conflict = await call('put', content, { body: { ...body, expectedRevision: 'stale' } });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.payload.code, 'revision_conflict');
    const before = calls.length;
    assert.equal((await call('put', content, { body: { path: 'notes', contents: '' } })).statusCode, 400);
    capabilities.delete('files.write');
    assert.equal((await call('put', content, { body })).payload.code, 'unsupported_capability');
    capabilities.delete('processes.kill');
    assert.equal((await call('post', '/threads/:threadId/processes/:processId/kill')).payload.code, 'unsupported_capability');
    online = false;
    const offline = await call('get', content, { query: { path: 'notes' } });
    assert.equal(offline.statusCode, 409);
    assert.equal(offline.payload.code, 'connector_offline');
    assert.equal(calls.length, before);
    online = true;

    const imageRoute = '/threads/:threadId/files/image';
    assert.equal((await call('get', imageRoute, { query: { path: '.blora/images/ses/x.png' } })).payload.code, 'unsupported_capability');
    capabilities.add('files.binary');
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const mid = 8;
    const originalRequest = hub.request;
    hub.request = async (id, method, params) => {
      if (method !== 'files.read_binary') return originalRequest(id, method, params);
      calls.push(JSON.parse(JSON.stringify({ id, method, params })));
      const offset = Number(params.offset || 0);
      const slice = pngBytes.subarray(offset, offset + mid);
      return { data: slice.toString('base64'), bytes: pngBytes.length, offset, nextOffset: offset + slice.length, eof: offset + slice.length >= pngBytes.length, mime: 'image/png' };
    };
    const badPath = await call('get', imageRoute, { query: { path: '../outside.png' } });
    assert.equal(badPath.statusCode, 400);
    const imageRes = await call('get', imageRoute, { query: { path: `.blora/images/session_main/${'b'.repeat(64)}.png` } });
    assert.equal(imageRes.statusCode, 200);
    assert.equal(Buffer.compare(imageRes.payload, pngBytes), 0);
    assert.equal(imageRes.headers['Content-Type'], 'image/png');

    const side = { kind: 'side', parentThreadId: 1, workspaceId: 'ws', mode: 'code' };
    const create = (params) => call('post', '/:id/sessions', { body: { ...side, ...params } });
    assert.equal((await create({ parentThreadId: 2 })).statusCode, 404);
    assert.equal((await create({ workspaceId: 'wrong' })).statusCode, 409);
    assert.equal(calls.some(call => call.method === 'sessions.create'), false);
    const created = await create();
    assert.equal(created.statusCode, 201);
    assert.equal(created.payload.parentThreadId, 1);
    assert.equal(created.payload.kind, 'side');
    assert.deepEqual(calls.at(-2).params, { sessionId: 'session_main' });
    assert.deepEqual(calls.at(-1).params, { workspaceId: 'ws', mode: 'code' });
    assert.equal((await create({ parentThreadId: created.payload.id })).statusCode, 404);
    const threads = await call('get', '/threads');
    assert.equal(threads.payload.length, 2);
    assert.ok(threads.payload.every(t => t.kind === 'main'));
    const query = { kind: 'side', parentThreadId: '1' };
    const sides = await call('get', '/threads', { query });
    assert.deepEqual(sides.payload.map(t => t.id), [created.payload.id]);
    assert.equal((await call('get', '/threads', { query, user: { id: 2 } })).statusCode, 404);
    assert.deepEqual((await call('get', '/:id/sessions')).payload.sessions, [{ sessionId: 'unbound' }]);
    console.log('Connector files, processes and side threads passed');
  } finally {
    await pool?.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
