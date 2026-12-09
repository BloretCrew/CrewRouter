'use strict';

// Route-level contract for CLI hook reporting. Uses the shipped router factory,
// real OAuth scope mapping and the real insertClientEvent writer against a fake pool.
const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const express = require('express');

const { createClientEventsRouter, HOOK_HARNESSES } = require('../routes/client-events');
const { insertClientEvent } = require('../utils/client-events-write');
const { CLI_SCOPES } = require('../utils/oauth-scopes');
const { CLI_SCOPE } = require('../../cli/lib/oauth');
const clients = require('../utils/oauth-clients');
const { requiredScope, scopeDecision } = require('../middleware/oauth-bearer');

const noDb = {
  async query() {
    throw Object.assign(new Error('relation "oauth_clients" does not exist'), { code: '42P01' });
  },
};

function scopeAuth(req, res, next) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const decision = scopeDecision(token, req);
  if (!decision.allowed) {
    return res.status(403).json({ ok: false, code: 'insufficient_scope', required: decision.required });
  }
  req.apiUser = { userId: 7, keyId: 11, viaOAuth: true };
  return next();
}

function fakeEventPool() {
  const rows = new Map();
  const client = {
    async query(sql, params) {
      if (/^BEGIN/i.test(sql) || /^COMMIT/i.test(sql) || /^ROLLBACK/i.test(sql)) return { rows: [], rowCount: 0 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };
      if (/^INSERT INTO client_events/i.test(sql)) {
        const eventId = params[13];
        const key = `${params[1] ?? ''}:${params[2]}:${eventId}`;
        if (rows.has(key)) return { rows: [], rowCount: 0 };
        rows.set(key, { eventId, payload: JSON.parse(params[8]), harness: params[2], event: params[3] });
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected client query: ${sql}`);
    },
    release() {},
  };
  return {
    rows,
    async query(sql, params) {
      if (/^INSERT INTO client_events/i.test(sql)) {
        const payload = JSON.parse(params[8]);
        const key = `${params[1] ?? ''}:${params[2]}:${payload.event_id || ''}`;
        rows.set(key, { payload });
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected pool query: ${sql}`);
    },
    async connect() { return client; },
  };
}

async function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
  });
}

function request(server, pathname, { method = 'GET', headers = {}, body } = {}) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: address.port,
      path: pathname,
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function appWith(router, extra) {
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  if (extra) app.use(extra);
  app.use('/api/client-events', router);
  return app;
}

test('CLI OAuth client is granted events:report for client-events only', async () => {
  assert.ok(CLI_SCOPES.includes('events:report'));
  const cli = await clients.resolveClient(noDb, {}, 'crewrouter-cli');
  assert.ok(cli.scopes.includes('events:report'));

  const eventReq = { originalUrl: '/api/client-events', baseUrl: '/api/client-events' };
  const gatewayReq = { originalUrl: '/v1/chat/completions', baseUrl: '/v1' };
  assert.equal(requiredScope(eventReq), 'events:report');
  assert.equal(requiredScope(gatewayReq), 'gateway:invoke');
  assert.equal(scopeDecision('gateway:invoke events:report', eventReq).allowed, true);
  assert.equal(scopeDecision(CLI_SCOPE, eventReq).allowed, true);
  assert.equal(scopeDecision('gateway:invoke', eventReq).allowed, false);
  assert.equal(scopeDecision('events:report', gatewayReq).allowed, false);
});

test('hook metadata is persisted in the stored payload and event_id is idempotent', async () => {
  const pool = fakeEventPool();
  const notified = [];
  const router = createClientEventsRouter({
    pool,
    ensureSchema: async () => {},
    insertEvent: insertClientEvent,
    notify: async event => { notified.push(event); },
    auth: scopeAuth,
  });
  const server = await listen(appWith(router));
  try {
    const event = {
      harness: 'claude_code',
      event: 'tool_use',
      event_id: 'evt-claude-0123456789abcdef',
      tool_name: 'Bash',
      tool_use_id: 'toolu_01ABC',
      hook_version: '1.0.0',
      client_version: '27.0.0-beta.5',
      machine_id: 'machine-1',
      session_id: 'session-abc',
      cwd: '/work/example',
      detail: { tool_input: { command: 'echo hello' } },
    };
    const first = await request(server, '/api/client-events/', {
      method: 'POST',
      headers: { authorization: 'Bearer gateway:invoke events:report' },
      body: event,
    });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { ok: true });
    assert.equal(pool.rows.size, 1);
    const stored = [...pool.rows.values()][0].payload;
    assert.equal(stored.event_id, event.event_id);
    assert.equal(stored.tool_use_id, event.tool_use_id);
    assert.equal(stored.hook_version, event.hook_version);
    assert.equal(stored.client_version, event.client_version);
    assert.equal(stored.machine_id, 'machine-1');
    assert.equal(notified.length, 1);
    assert.equal(notified[0].harness, 'claude_code');
    assert.equal(notified[0].event, 'tool_use');
    assert.deepEqual(notified[0].detail.tool_input, { command: 'echo hello' });

    const duplicate = await request(server, '/api/client-events/', {
      method: 'POST',
      headers: { authorization: 'Bearer gateway:invoke events:report' },
      body: event,
    });
    assert.equal(duplicate.status, 200);
    assert.deepEqual(duplicate.body, { ok: true, duplicate: true });
    assert.equal(pool.rows.size, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('gateway-only tokens cannot post hook events', async () => {
  const router = createClientEventsRouter({
    pool: fakeEventPool(),
    ensureSchema: async () => {},
    insertEvent: async () => true,
    notify: async () => {},
    auth: scopeAuth,
  });
  const server = await listen(appWith(router));
  try {
    const response = await request(server, '/api/client-events/', {
      method: 'POST',
      headers: { authorization: 'Bearer gateway:invoke' },
      body: { harness: 'claude_code', event: 'session_start' },
    });
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'insufficient_scope');
    assert.equal(response.body.required, 'events:report');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('capabilities advertise CLI hook support and all P1 harnesses', async () => {
  const router = createClientEventsRouter({
    pool: fakeEventPool(),
    ensureSchema: async () => {},
    insertEvent: async () => true,
    notify: async () => {},
    auth: scopeAuth,
  });
  const server = await listen(appWith(router, (req, res, next) => {
    req.authUser = { id: 7 };
    next();
  }));
  try {
    const response = await request(server, '/api/client-events/capabilities');
    assert.equal(response.status, 200);
    assert.equal(response.body.helper.hooks.supported, true);
    assert.equal(response.body.helper.hooks.transport, 'cr-hook');
    assert.deepEqual(response.body.helper.hooks.harnesses, HOOK_HARNESSES);
    assert.equal(response.body.server.hooks, true);
    assert.equal(response.body.server.event_schema, 2);
    assert.deepEqual(response.body.harnesses, HOOK_HARNESSES);
    assert.ok(response.body.helper.events.includes('tool_use'));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
