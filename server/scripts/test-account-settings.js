'use strict';

// 管理端开户设置 API 测试：隔离 PostgreSQL + 真实路由、审计与开户服务。
// 覆盖 GET 默认值、PUT 校验、审计、规范化响应，以及配置对新账号初始余额的影响。
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const session = require('express-session');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureAccountIdentitySchema } = require('../db/migrations/accounts');
const { provisionAccount } = require('../services/account/provision');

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
      requireAuth: (req, res, next) => (req.session?.user ? next() : res.status(401).json({ error: '请先登录' })),
      requireAdmin: (req, res, next) => (req.session?.user?.is_admin ? next() : res.status(403).json({ error: '需要管理员' })),
    },
  };
}

function startServer(pool, admin) {
  installStubs(pool);
  const router = require('../routes/admin/account-settings');
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'account-settings-test-secret', resave: false, saveUninitialized: false }));
  app.use((req, _res, next) => {
    req.session.user = req.headers['x-test-non-admin'] === '1' ? { ...admin, is_admin: false } : admin;
    req.authUser = req.session.user;
    next();
  });
  app.use('/api/admin', router);
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve({
      server,
      request(method, route, body) {
        const payload = body === undefined ? null : JSON.stringify(body);
        return new Promise((resolveRequest, reject) => {
          const req = http.request({
            host: '127.0.0.1', port: server.address().port, path: route, method,
            headers: {
              ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
            },
          }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let parsed = text;
              try { parsed = JSON.parse(text); } catch { /* keep text */ }
              resolveRequest({ status: res.statusCode, body: parsed });
            });
          });
          req.on('error', reject);
          req.setTimeout(5000, () => req.destroy(new Error('account settings HTTP timeout')));
          req.end(payload);
        });
      },
    }));
  });
}

async function waitForLogs(pool, count) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const rows = await pool.query("SELECT action, status, details FROM operation_logs WHERE action = 'admin.account_settings' ORDER BY id");
    if (rows.rows.length >= count) return rows.rows;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return (await pool.query("SELECT action, status, details FROM operation_logs WHERE action = 'admin.account_settings' ORDER BY id")).rows;
}

async function provision(pool, provider, username, email) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const identity = provider === 'password' ? undefined : { provider, subject: `${provider}-${username}` };
    const result = await provisionAccount(client, { provider, username, email, identity });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const cluster = createIsolatedPostgres('account-settings');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  let server;
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE teams (id serial PRIMARY KEY, name text UNIQUE, description text, is_default boolean DEFAULT false, is_personal boolean DEFAULT false);
      CREATE TABLE users (
        id serial PRIMARY KEY,
        username text UNIQUE NOT NULL,
        email text,
        password_hash text,
        avatar text,
        balance numeric(10,4) DEFAULT 0,
        refund_balance numeric(10,4) DEFAULT 0,
        is_admin boolean DEFAULT false,
        email_verified boolean DEFAULT true,
        team_id int REFERENCES teams(id),
        feishu_open_id text,
        passport_username text,
        github_id text,
        passkeys jsonb DEFAULT '[]'::jsonb,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE user_teams (
        id serial PRIMARY KEY,
        user_id int REFERENCES users(id) ON DELETE CASCADE,
        team_id int REFERENCES teams(id),
        role varchar(16) NOT NULL DEFAULT 'member',
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz DEFAULT now());
      CREATE TABLE api_keys (
        id serial PRIMARY KEY,
        user_id int REFERENCES users(id) ON DELETE CASCADE,
        key_value text,
        key_encrypted text,
        key_hash text UNIQUE NOT NULL,
        key_prefix text,
        name text,
        custom_model_name text,
        quota_warning_enabled boolean DEFAULT false,
        crewrouter_commands boolean DEFAULT false,
        permissions jsonb DEFAULT '[]'::jsonb
      );
      CREATE TABLE inject_prompts (
        id serial PRIMARY KEY,
        user_id int REFERENCES users(id) ON DELETE CASCADE,
        name text,
        content text,
        enabled boolean DEFAULT false,
        sort_order int DEFAULT 0
      );
      CREATE TABLE auth_invites (
        id serial PRIMARY KEY,
        token_hash text UNIQUE NOT NULL,
        created_by int,
        created_at timestamptz DEFAULT now(),
        expires_at timestamptz NOT NULL,
        used boolean DEFAULT false,
        used_by int,
        used_at timestamptz,
        max_uses int NOT NULL DEFAULT 1,
        used_count int NOT NULL DEFAULT 0,
        team_id int REFERENCES teams(id),
        provider varchar(32),
        email varchar(255),
        role varchar(16)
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
      INSERT INTO teams (id, name, is_default) VALUES (10, 'Default', true);
      SELECT setval('teams_id_seq', 100);
      INSERT INTO users (id, username, email, is_admin) VALUES (1, 'admin', 'admin@example.test', true);
      SELECT setval('users_id_seq', 100);
    `);
    await ensureAccountIdentitySchema(pool);

    server = await startServer(pool, { id: 1, username: 'admin', is_admin: true });

    let res = await server.request('GET', '/api/admin/account-settings');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { default_initial_balance: 0, providers: {} });

    res = await server.request('GET', '/api/admin/account-settings', undefined);
    res = await new Promise(resolve => {
      const req = http.request({
        host: '127.0.0.1', port: server.server.address().port,
        path: '/api/admin/account-settings', method: 'GET', headers: { 'x-test-non-admin': '1' },
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.end();
    });
    assert.equal(res.status, 403);

    const invalidBodies = [
      { default_initial_balance: -1 },
      { default_initial_balance: 1000001 },
      { default_initial_balance: 0.00001 },
      { default_initial_balance: 'abc' },
      { default_initial_balance: 1, providers: { feishu: { initial_balance: '1.23456' } } },
      { default_initial_balance: 1, providers: { unknown: { initial_balance: 1 } } },
      { default_initial_balance: 1, providers: { feishu: { initial_balance: -0.5 } } },
    ];
    for (const body of invalidBodies) {
      res = await server.request('PUT', '/api/admin/account-settings', body);
      assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.status} ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'invalid_account_settings');
    }
    let logs = await waitForLogs(pool, invalidBodies.length);
    assert.equal(logs.length, invalidBodies.length);
    assert.ok(logs.every(row => row.status === 400));

    const valid = {
      default_initial_balance: 25.5,
      providers: { feishu: { initial_balance: 7.25 }, github: { initial_balance: 0 } },
    };
    res = await server.request('PUT', '/api/admin/account-settings', valid);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, valid);
    assert.deepEqual((await server.request('GET', '/api/admin/account-settings')).body, valid);

    const stored = await pool.query("SELECT value FROM settings WHERE key = 'account_onboarding'");
    assert.deepEqual(stored.rows[0].value, valid);

    logs = await waitForLogs(pool, invalidBodies.length + 1);
    const success = logs[logs.length - 1];
    assert.equal(success.status, 200);
    assert.equal(success.details.previous, null);
    assert.deepEqual(success.details.next, valid);

    const passwordUser = await provision(pool, 'password', 'password-user', 'password@example.test');
    assert.equal(Number(passwordUser.user.balance), 25.5);
    const feishuUser = await provision(pool, 'feishu', 'feishu-user', 'feishu@example.test');
    assert.equal(Number(feishuUser.user.balance), 7.25);
    const githubUser = await provision(pool, 'github', 'github-user', 'github@example.test');
    assert.equal(Number(githubUser.user.balance), 0);

    await server.request('PUT', '/api/admin/account-settings', { default_initial_balance: 0, providers: {} });
    const laterUser = await provision(pool, 'password', 'later-user', 'later@example.test');
    assert.equal(Number(laterUser.user.balance), 0);
    const unchanged = await pool.query('SELECT balance FROM users WHERE id = $1', [passwordUser.user.id]);
    assert.equal(Number(unchanged.rows[0].balance), 25.5);

    console.log('PASS account settings: defaults, validation, audit, provider overrides, new-account only');
  } finally {
    if (server) await new Promise(resolve => server.server.close(resolve));
    await pool.end().catch(() => {});
    cluster.stop();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
