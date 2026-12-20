'use strict';

// CR-3：连接器自助注册端点（/api/user/connectors/*）。
// 使用真实路由处理器 + 隔离 PostgreSQL；hub 以桩替换，只验证路由行为。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Pool } = require('pg');
const { randomBytes, createHash } = require('node:crypto');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureAgentConnectorSchema } = require('../utils/agent-connector-schema');

const routeFile = path.resolve(__dirname, '../routes/user/connectors.js');
const routesDir = path.dirname(routeFile);

function stubHub() {
  const disconnects = [];
  const hub = {
    disconnects,
    isOnline: () => false,
    async disconnect(id, reason) { disconnects.push({ id, reason }); },
  };
  const hubPath = require.resolve('../utils/agent-connector-hub');
  require.cache[hubPath] = {
    id: hubPath,
    filename: hubPath,
    loaded: true,
    exports: { hub, ConnectorHub: class {}, WS_PATH: '/api/connectors/ws' },
  };
  return hub;
}

function loadRouter({ pool, hub, config }) {
  const routes = new Map();
  const middleware = [];
  const router = {
    use(fn) { middleware.push(fn); },
    get(route, ...handlers) { routes.set(`GET ${route}`, handlers); },
    post(route, ...handlers) { routes.set(`POST ${route}`, handlers); },
    delete(route, ...handlers) { routes.set(`DELETE ${route}`, handlers); },
  };
  const mocks = {
    express: { Router: () => router },
    '../../models/database': { pool },
    '../../logger': { info() {}, warn() {}, error() {} },
    '../../config-loader': config,
    '../../utils/agent-connector-hub': { hub },
    '../../utils/audit-log': {
      ACTIONS: new Proxy({}, { get: (_target, key) => String(key) }),
      logAction: async () => {},
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(routeFile, 'utf8'), {
    module, exports: module.exports, Buffer, URL, console,
    __dirname: routesDir,
    process: { env: {} },
    require(name) {
      if (mocks[name]) return mocks[name];
      return name.startsWith('.') ? require(path.resolve(routesDir, name)) : require(name);
    },
  }, { filename: routeFile });

  function response() {
    return {
      statusCode: 200,
      body: null,
      headers: {},
      status(value) { this.statusCode = value; return this; },
      json(value) { this.body = value; return this; },
      setHeader(name, value) { this.headers[name] = value; return this; },
    };
  }

  async function call(method, route, { body = {}, params = {}, actor } = {}) {
    const handlers = routes.get(`${method} ${route}`);
    assert(handlers, `${method} ${route} is registered`);
    const req = {
      authActor: actor === undefined ? oauthActor() : actor,
      authUser: (actor === undefined ? oauthActor() : actor)?.user || null,
      body, params, ip: '127.0.0.1', protocol: 'https', headers: {},
      get(name) {
        if (name === 'host') return 'crewrouter.example.test';
        if (name === 'user-agent') return 'connector-enroll-test';
        return '';
      },
    };
    const res = response();
    for (const fn of [...middleware, ...handlers]) {
      let advanced = false;
      await fn(req, res, (error) => {
        if (error) throw error;
        advanced = true;
      });
      if (res.statusCode >= 400) return res;
      if (!advanced) return res;
    }
    return res;
  }

  return { call };
}

function oauthActor(overrides = {}) {
  return {
    type: 'oauth_app',
    user: { id: 1, username: 'alice' },
    authorizationId: 7,
    clientId: 'blora-agent',
    scopes: ['gateway:invoke', 'connector:manage'],
    ...overrides,
  };
}

async function fixture(pool) {
  await pool.query(`
    CREATE TABLE users (
      id SERIAL PRIMARY KEY, username TEXT, two_factor_enabled BOOLEAN DEFAULT TRUE,
      totp_secret JSONB, passkeys JSONB DEFAULT '[]', security_epoch INTEGER NOT NULL DEFAULT 0,
      suspended_until TIMESTAMPTZ, suspended_scope VARCHAR(16)
    );
    INSERT INTO users (username) VALUES ('alice'), ('bob'), ('carl');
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
}

async function main() {
  const cluster = createIsolatedPostgres('connector-enroll');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  const hub = stubHub();
  const router = loadRouter({ pool, hub, config: { oauth: {} } });
  try {
    await cluster.assertIsolation(pool);
    await fixture(pool);

    // 身份与 scope 门槛。
    const session = await router.call('POST', '/connectors/enroll', {
      body: { name: 'Workstation' },
      actor: { type: 'session', user: { id: 1, username: 'alice' } },
    });
    assert.equal(session.statusCode, 403);
    assert.equal(session.body.code, 'oauth_required');
    const missingScope = await router.call('POST', '/connectors/enroll', {
      body: { name: 'Workstation' }, actor: oauthActor({ scopes: ['gateway:invoke'] }),
    });
    assert.equal(missingScope.statusCode, 403);
    assert.equal(missingScope.body.code, 'insufficient_scope');
    const missingName = await router.call('POST', '/connectors/enroll', { body: {} });
    assert.equal(missingName.statusCode, 400);
    assert.equal(missingName.body.code, 'invalid_name');

    const enrolled = await router.call('POST', '/connectors/enroll', {
      body: { name: 'Workstation', platform: 'linux', version: '27.0.0' },
    });
    assert.equal(enrolled.statusCode, 201);
    assert.match(enrolled.body.connectorId, /^conn_[A-Za-z0-9_-]+$/);
    assert.match(enrolled.body.token, /^crc_[A-Za-z0-9_-]{20,}$/);
    assert.equal(enrolled.body.wsUrl, 'wss://crewrouter.example.test/api/connectors/ws');
    assert.equal(enrolled.body.replacedConnectorId, null);
    const stored = (await pool.query('SELECT * FROM agent_connectors WHERE id = $1', [enrolled.body.connectorId])).rows[0];
    assert.equal(stored.user_id, 1);
    assert.equal(stored.source, 'oauth');
    assert.equal(Number(stored.authorization_id), 7);
    assert.equal(stored.client_id, 'blora-agent');
    assert.equal(stored.token_hash, createHash('sha256').update(enrolled.body.token).digest('hex'));
    assert.equal(stored.token_prefix, enrolled.body.token.slice(0, 12));
    assert.equal(stored.token_hash.includes(enrolled.body.token), false);

    // previousConnectorId：只替换本人连接器，并断开旧连接。
    const foreign = (await pool.query(
      `INSERT INTO agent_connectors (id, user_id, name, token_hash, token_prefix)
       VALUES ('conn_bob', 2, 'Bob laptop', $1, 'crc_bob') RETURNING id`,
      [createHash('sha256').update(randomBytes(16)).digest('hex')]
    )).rows[0].id;
    const foreignAttempt = await router.call('POST', '/connectors/enroll', {
      body: { name: 'Alice again', previousConnectorId: foreign },
    });
    assert.equal(foreignAttempt.statusCode, 201);
    assert.equal(foreignAttempt.body.replacedConnectorId, null);
    assert.equal((await pool.query('SELECT status FROM agent_connectors WHERE id = $1', [foreign])).rows[0].status, 'active');

    const replaced = await router.call('POST', '/connectors/enroll', {
      body: { name: 'Alice again', previousConnectorId: enrolled.body.connectorId },
      actor: oauthActor({ user: { id: 1, username: 'alice' } }),
    });
    assert.equal(replaced.statusCode, 201);
    assert.equal(replaced.body.replacedConnectorId, enrolled.body.connectorId);
    assert.equal((await pool.query('SELECT status FROM agent_connectors WHERE id = $1', [enrolled.body.connectorId])).rows[0].status, 'revoked');
    assert.deepEqual(hub.disconnects, [{ id: enrolled.body.connectorId, reason: 'connector replaced' }]);

    // 列表与撤销。
    const listed = await router.call('GET', '/connectors');
    assert.equal(listed.statusCode, 200);
    assert.ok(listed.body.every(item => item.id !== foreign), 'listing must not leak another user\'s connector');
    const own = listed.body.filter(item => item.id === replaced.body.connectorId);
    assert.equal(own.length, 1);
    assert.equal(own[0].source, 'oauth');
    assert.equal(own[0].online, false);
    assert.equal(own[0].tokenPrefix, replaced.body.token.slice(0, 12));

    const foreignDelete = await router.call('DELETE', '/connectors/:id', { params: { id: foreign } });
    assert.equal(foreignDelete.statusCode, 404);
    assert.equal(foreignDelete.body.code, 'connector_not_found');
    const deleted = await router.call('DELETE', '/connectors/:id', { params: { id: replaced.body.connectorId } });
    assert.equal(deleted.statusCode, 200);
    assert.equal(deleted.body.revoked, true);
    assert.equal((await pool.query('SELECT status FROM agent_connectors WHERE id = $1', [replaced.body.connectorId])).rows[0].status, 'revoked');
    assert.deepEqual(hub.disconnects.at(-1), { id: replaced.body.connectorId, reason: 'connector revoked' });

    // 限流：每用户每小时 10 次。
    let last;
    for (let attempt = 0; attempt < 11; attempt++) {
      last = await router.call('POST', '/connectors/enroll', {
        body: { name: `Rate ${attempt}` },
        actor: oauthActor({ user: { id: 3, username: 'carl' }, authorizationId: 9 }),
      });
    }
    assert.equal(last.statusCode, 429);
    assert.equal(last.body.code, 'rate_limited');
    assert.ok(Number(last.headers['Retry-After']) > 0);

    // 开关关闭时整组端点表现为不存在。
    const disabled = loadRouter({ pool, hub, config: { oauth: { bloraConnectorEnrollment: false } } });
    const hidden = await disabled.call('POST', '/connectors/enroll', { body: { name: 'Hidden' } });
    assert.equal(hidden.statusCode, 404);
    const hiddenList = await disabled.call('GET', '/connectors');
    assert.equal(hiddenList.statusCode, 404);

    console.log('OAuth connector enrollment: gate, enroll, replace, list, revoke, limiter and switch passed.');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });