'use strict';

// 登录设备 API 测试：隔离 PostgreSQL + 真实 Pg 会话存储 + 真实路由。
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const session = require('express-session');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { createDeviceSnapshot, sessionDeviceMiddleware } = require('../utils/session-device');

function installStubs(pool) {
  const databasePath = require.resolve('../models/database');
  require.cache[databasePath] = {
    id: databasePath, filename: databasePath, loaded: true,
    exports: { pool },
  };
  const authPath = require.resolve('../middleware/auth');
  require.cache[authPath] = {
    id: authPath, filename: authPath, loaded: true,
    exports: {
      requireAuth: (req, res, next) => {
        if (!req.session?.user) return res.status(401).json({ error: '请先登录' });
        req.authUser = req.session.user;
        return next();
      },
    },
  };
}

function startServer(pool) {
  installStubs(pool);
  const PgSession = require('connect-pg-simple')(session);
  const store = new PgSession({
    pool,
    tableName: 'user_sessions',
    createTableIfMissing: false,
    pruneSessionInterval: false,
  });
  const router = require('../routes/user/login-devices');
  const app = express();
  app.use(express.json());
  app.use(session({
    name: 'connect.sid',
    secret: 'login-devices-test-secret',
    resave: false,
    saveUninitialized: false,
    store,
  }));
  app.use(sessionDeviceMiddleware);
  app.post('/__login', (req, res, next) => {
    req.session.user = {
      id: req.body.id,
      username: req.body.username,
      isAdmin: false,
    };
    req.session.device = createDeviceSnapshot(req);
    req.session.save(error => error ? next(error) : res.json({ ok: true }));
  });
  app.use('/api/user', router);
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve({
      server,
      store,
      request(method, route, options = {}) {
        const payload = options.body === undefined ? null : JSON.stringify(options.body);
        return new Promise((resolveRequest, reject) => {
          const req = http.request({
            host: '127.0.0.1',
            port: server.address().port,
            path: route,
            method,
            headers: {
              ...(options.cookie ? { Cookie: options.cookie } : {}),
              ...(options.headers || {}),
              ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
            },
          }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let body = text;
              try { body = JSON.parse(text); } catch { /* keep text */ }
              const setCookie = res.headers['set-cookie'] || [];
              resolveRequest({
                status: res.statusCode,
                body,
                cookie: setCookie[0] ? setCookie[0].split(';')[0] : '',
              });
            });
          });
          req.on('error', reject);
          req.setTimeout(5000, () => req.destroy(new Error('login devices HTTP timeout')));
          req.end(payload);
        });
      },
    }));
  });
}

async function login(server, user, headers) {
  const res = await server.request('POST', '/__login', { body: user, headers });
  assert.equal(res.status, 200);
  assert.ok(res.cookie, 'login must issue a session cookie');
  return res.cookie;
}

async function waitForAudit(pool, count) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const result = await pool.query("SELECT action, description, details FROM operation_logs WHERE action = 'user.session_revoke' ORDER BY id");
    if (result.rows.length >= count) return result.rows;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return (await pool.query("SELECT action, description, details FROM operation_logs WHERE action = 'user.session_revoke' ORDER BY id")).rows;
}

async function main() {
  const cluster = createIsolatedPostgres('login-devices');
  const pool = new Pool({ ...cluster.connection, max: 6 });
  let server;
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE user_sessions (
        sid VARCHAR NOT NULL COLLATE "default",
        sess JSON NOT NULL,
        expire TIMESTAMP(6) NOT NULL,
        PRIMARY KEY (sid)
      );
      CREATE TABLE operation_logs (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER, username VARCHAR(255) NOT NULL DEFAULT '系统',
        is_admin BOOLEAN DEFAULT FALSE, action VARCHAR(100) NOT NULL,
        resource_type VARCHAR(50) DEFAULT '', resource_id VARCHAR(100),
        description VARCHAR(500) DEFAULT '', details JSONB,
        ip_address VARCHAR(45), user_agent VARCHAR(500), status INTEGER,
        duration_ms INTEGER, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
    server = await startServer(pool);

    const chromeWindows = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'x-forwarded-for': '1.2.3.4',
    };
    const safariIphone = {
      'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      'x-forwarded-for': '5.6.7.8',
    };

    const cookieA = await login(server, { id: 1, username: 'alice' }, chromeWindows);
    const cookieB = await login(server, { id: 1, username: 'alice' }, safariIphone);
    const cookieC = await login(server, { id: 2, username: 'bob' }, chromeWindows);

    const listed = await server.request('GET', '/api/user/login-devices', { cookie: cookieA });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.devices.length, 2, 'lists only the current user sessions');
    assert.equal(listed.body.devices[0].current, true);
    assert.equal(listed.body.devices[0].deviceName, 'Chrome · Windows');
    assert.equal(listed.body.devices[0].ip, '1.2.3.4');
    assert.ok(listed.body.devices[0].loginAt);
    assert.ok(listed.body.devices[0].lastActiveAt);
    assert.ok(listed.body.devices[0].expiresAt);
    const other = listed.body.devices[1];
    assert.equal(other.current, false);
    assert.equal(other.deviceName, 'Safari · iOS');
    assert.equal(other.ip, '5.6.7.8');
    assert.match(other.id, /^[A-Za-z0-9_-]{16,64}$/);

    const revoke = await server.request('DELETE', `/api/user/login-devices/${other.id}`, { cookie: cookieA });
    assert.equal(revoke.status, 200);
    assert.equal(revoke.body.revokedCurrent, false);
    const afterOne = await server.request('GET', '/api/user/login-devices', { cookie: cookieA });
    assert.equal(afterOne.body.devices.length, 1);
    const revokedB = await server.request('GET', '/api/user/login-devices', { cookie: cookieB });
    assert.equal(revokedB.status, 401, 'revoked device session must be invalid');

    const cookieB2 = await login(server, { id: 1, username: 'alice' }, safariIphone);
    const revokeOthers = await server.request('POST', '/api/user/login-devices/revoke-others', { cookie: cookieA });
    assert.equal(revokeOthers.status, 200);
    assert.equal(revokeOthers.body.revokedCount, 1);
    const revokedB2 = await server.request('GET', '/api/user/login-devices', { cookie: cookieB2 });
    assert.equal(revokedB2.status, 401, 'revoke-others must invalidate all other sessions');

    const listedC = await server.request('GET', '/api/user/login-devices', { cookie: cookieC });
    assert.equal(listedC.status, 200);
    assert.equal(listedC.body.devices.length, 1);
    const foreignRevoke = await server.request('DELETE', `/api/user/login-devices/${listedC.body.devices[0].id}`, { cookie: cookieA });
    assert.equal(foreignRevoke.status, 404, 'another user session cannot be revoked');
    const stillC = await server.request('GET', '/api/user/login-devices', { cookie: cookieC });
    assert.equal(stillC.status, 200);

    const currentId = (await server.request('GET', '/api/user/login-devices', { cookie: cookieA })).body.devices[0].id;
    const revokeCurrent = await server.request('DELETE', `/api/user/login-devices/${currentId}`, { cookie: cookieA });
    assert.equal(revokeCurrent.status, 200);
    assert.equal(revokeCurrent.body.revokedCurrent, true);
    const afterCurrent = await server.request('GET', '/api/user/login-devices', { cookie: cookieA });
    assert.equal(afterCurrent.status, 401, 'revoking the current session must sign it out');

    const auditRows = await waitForAudit(pool, 3);
    assert.equal(auditRows.length, 3);

    console.log('PASS login devices: list, revoke one, revoke others, ownership isolation and current-session revocation');
  } finally {
    if (server) {
      await new Promise(resolve => server.server.close(resolve));
      await server.store.close?.();
    }
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
