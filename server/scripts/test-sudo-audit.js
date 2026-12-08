'use strict';

// Sudo audit evidence: grant, use and revoke land in operation_logs without
// storing TOTP codes, challenges or passkey assertions.
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const session = require('express-session');
const speakeasy = require('speakeasy');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureSudoSecuritySchema } = require('../db/migrations/security');

const SECRET = 'JBSWY3DPEHPK3PXP';
function codeAt(offsetSeconds) {
  return speakeasy.totp({ secret: SECRET, encoding: 'base32', time: Math.floor(Date.now() / 1000) + offsetSeconds });
}

function installStubs(pool) {
  const databasePath = require.resolve('../models/database');
  require.cache[databasePath] = {
    id: databasePath, filename: databasePath, loaded: true,
    exports: { pool },
  };
  const authPath = require.resolve('../middleware/auth');
  require.cache[authPath] = {
    id: authPath, filename: authPath, loaded: true,
    exports: { requireAuth: (req, res, next) => (req.session?.user ? next() : res.status(401).json({ error: '请先登录' })) },
  };
}

function startServer(pool, user) {
  const router = require('../routes/security-step-up');
  const { requireSudo, SCOPE_CONNECTOR_MANAGE } = (() => {
    const middleware = require('../middleware/sudo');
    const stepUp = require('../utils/step-up');
    return { ...middleware, SCOPE_CONNECTOR_MANAGE: stepUp.SCOPE_CONNECTOR_MANAGE };
  })();
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'sudo-audit-test-secret', resave: false, saveUninitialized: true }));
  app.use((req, _res, next) => { req.session.user = user; next(); });
  app.use('/api/security', router);
  app.post('/api/probe/sensitive', requireSudo(SCOPE_CONNECTOR_MANAGE), (req, res) => res.json({ ok: true, via: req.sudo.via }));
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve({
      server,
      request(method, route, body, cookie) {
        const payload = body === undefined ? null : JSON.stringify(body);
        return new Promise((resolveRequest, reject) => {
          const req = http.request({
            host: '127.0.0.1', port: server.address().port, path: route, method,
            headers: {
              ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
              ...(cookie ? { Cookie: cookie } : {}),
            },
          }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolveRequest({
              status: res.statusCode,
              body: JSON.parse(Buffer.concat(chunks).toString()),
              cookie: res.headers['set-cookie']?.map(item => item.split(';')[0]).join('; '),
            }));
          });
          req.on('error', reject);
          req.setTimeout(5000, () => req.destroy(new Error('sudo audit HTTP timeout')));
          req.end(payload);
        });
      },
    }));
  });
}

async function waitForLogs(pool, count) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const rows = await pool.query('SELECT action, details FROM operation_logs ORDER BY id');
    if (rows.rows.length >= count) return rows.rows;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return (await pool.query('SELECT action, details FROM operation_logs ORDER BY id')).rows;
}

(async () => {
  const cluster = createIsolatedPostgres('sudo-audit');
  const pool = new Pool(cluster.connection);
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY, username TEXT,
        two_factor_enabled BOOLEAN DEFAULT FALSE,
        totp_secret JSONB, passkeys JSONB DEFAULT '[]',
        security_epoch INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE operation_logs (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER, username VARCHAR(255) NOT NULL DEFAULT '系统',
        is_admin BOOLEAN DEFAULT FALSE, action VARCHAR(100) NOT NULL,
        resource_type VARCHAR(50) DEFAULT '', resource_id VARCHAR(100),
        description VARCHAR(500) DEFAULT '', details JSONB,
        ip_address VARCHAR(45), user_agent VARCHAR(500), status INTEGER,
        duration_ms INTEGER, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(
      `INSERT INTO users (username, two_factor_enabled, totp_secret)
       VALUES ('auditor', TRUE, $1)`,
      [JSON.stringify({ base32: SECRET })]
    );
    await ensureSudoSecuritySchema(pool);
    const user = (await pool.query('SELECT * FROM users WHERE username = $1', ['auditor'])).rows[0];
    installStubs(pool);
    const server = await startServer(pool, { id: user.id, username: 'auditor' });
    try {
      const totp = codeAt(0);
      let res = await server.request('POST', '/api/security/step-up', { method: 'totp', totp, scope: 'connector.manage' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const cookie = res.cookie;

      // A sensitive middleware call reuses the grant and records a use event.
      res = await server.request('POST', '/api/probe/sensitive', {}, cookie);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.via, 'sudo');

      res = await server.request('DELETE', '/api/security/sudo', undefined, cookie);
      assert.equal(res.status, 200, JSON.stringify(res.body));

      const logs = await waitForLogs(pool, 3);
      const actions = logs.map(row => row.action);
      assert(actions.includes('security.sudo_grant'), JSON.stringify(actions));
      assert(actions.includes('security.sudo_use'), JSON.stringify(actions));
      assert(actions.includes('security.sudo_revoke'), JSON.stringify(actions));
      const serialized = JSON.stringify(logs);
      for (const forbidden of [totp, SECRET, 'challenge', 'assertion']) {
        assert(!serialized.includes(forbidden), `audit records must not contain ${forbidden}`);
      }
      console.log(`sudo audit: grant/use/revoke recorded in operation_logs without codes or assertions passed (${logs.length} events)`);
    } finally {
      await new Promise(resolve => server.server.close(resolve));
    }
  } finally {
    await pool.end();
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
