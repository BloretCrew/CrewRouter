'use strict';

// 密码邀请开户的入口测试：隔离 PostgreSQL + 真实 auth 路由 + 真实账号服务。
// 驱动 /auth/register 创建账号、消费邀请、签发统一会话，并验证公用设备 Cookie。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const session = require('express-session');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureAccountIdentitySchema } = require('../db/migrations/accounts');
const inviteService = require('../services/account/invite');
const { metadata } = require('../utils/instance-edition');

const source = fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8');

async function buildApp(pool, events) {
  const module = { exports: {} };
  const dependencies = {
    express,
    '../models/database': { pool },
    '../logger': { info() {}, warn() {}, error() {} },
    '../utils/audit-log': {
      ACTIONS: { AUTH_REGISTER: 'auth.register', AUTH_LOGIN: 'auth.login', AUTH_LOGIN_2FA: 'auth.login_2fa' },
      logAction(event) { events.audit.push(event); },
    },
    '../utils/login-reporter': { reportLoginEvent() { events.logins += 1; }, reportLogoutEvent() {} },
    '../utils/instance-edition': { metadata, loadPersistedEdition: async () => 'team' },
    '../utils/auth-mode': { getAuthMode: async () => 'passport' },
    '../utils/policy/suspension': { suspensionState: () => ({ suspended: false }) },
    '../utils/policy/login-policy': { evaluateLoginPolicy: async () => ({ allowed: true }) },
    '../utils/policy/login-events': { recordLoginEvent() {} },
    '../middleware/session-cookie': require('../middleware/session-cookie'),
    '../utils/step-up': {
      grantSudo(req, user, method) { req.session.sudo = { userId: user.id, method }; },
      clearSudo(req) { delete req.session.sudo; },
      bumpSecurityEpoch: async () => {},
    },
    '../services/account/session': require('../services/account/session'),
    '../services/account/password': require('../services/account/password'),
    '../services/account/config': require('../services/account/config'),
    '../services/account/signup-policy': require('../services/account/signup-policy'),
    '../services/account/provision': require('../services/account/provision'),
    '../services/account/invite': inviteService,
  };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected registration dependency: ${name}`);
      return dependencies[name];
    },
    process: { env: { CR_RUNTIME: 'server' } },
    setInterval: () => ({ unref() {} }),
    URL,
  }, { filename: 'account-registration-fixture.js' });

  const app = express();
  app.use(express.json());
  app.use(session({
    secret: 'account-registration-test-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax' },
  }));
  app.use('/auth', module.exports);
  return app;
}

function request(server, method, route, body, cookie) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: route,
      method,
      headers: {
        ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...(cookie ? { Cookie: cookie } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        try { parsed = JSON.parse(text); } catch { /* keep text */ }
        resolve({
          status: res.statusCode,
          body: parsed,
          setCookie: res.headers['set-cookie'] || [],
          cookie: res.headers['set-cookie']?.map(item => item.split(';')[0]).join('; '),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('registration HTTP timeout')));
    req.end(payload);
  });
}

async function createInvite(pool, { expires = "1 hour", maxUses = 1, provider = 'password', email = 'new@example.com', role = 'viewer', teamId = 10 } = {}) {
  const token = require('node:crypto').randomBytes(24).toString('base64url');
  await pool.query(
    `INSERT INTO auth_invites (token_hash, expires_at, max_uses, used_count, team_id, provider, email, role)
     VALUES ($1, now() + $2::interval, $3, 0, $4, $5, $6, $7)`,
    [inviteService.hashInviteToken(token), expires, maxUses, teamId, provider, email, role]
  );
  return token;
}

(async () => {
  const cluster = createIsolatedPostgres('account-registration');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE teams (id serial PRIMARY KEY, name text UNIQUE, description text, is_default boolean DEFAULT false, is_personal boolean DEFAULT false);
      CREATE TABLE users (
        id serial PRIMARY KEY,
        username varchar(255) UNIQUE NOT NULL,
        email varchar(255),
        password_hash varchar(255),
        avatar varchar(500),
        balance numeric(10,4) DEFAULT 0,
        refund_balance numeric(10,4) DEFAULT 0,
        is_admin boolean DEFAULT false,
        email_verified boolean DEFAULT true,
        team_id int REFERENCES teams(id),
        feishu_open_id text,
        passport_username text,
        github_id text,
        passkeys jsonb DEFAULT '[]'::jsonb,
        two_factor_enabled boolean DEFAULT false,
        totp_secret jsonb,
        suspended_at timestamptz,
        suspended_until timestamptz,
        suspended_reason text,
        suspended_scope varchar(32),
        policy_bypass boolean DEFAULT false,
        policy_bypass_until timestamptz,
        api_signature_enabled boolean DEFAULT false,
        api_signature_template text DEFAULT '',
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE user_teams (
        id serial PRIMARY KEY,
        user_id int REFERENCES users(id) ON DELETE CASCADE,
        team_id int REFERENCES teams(id),
        role varchar(16) NOT NULL DEFAULT 'member',
        created_at timestamptz DEFAULT now(),
        UNIQUE (user_id, team_id)
      );
      CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz DEFAULT now());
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
      INSERT INTO teams (id, name, is_default) VALUES (10, 'Default', true), (20, 'Second', false);
      SELECT setval('teams_id_seq', 100);
      INSERT INTO settings (key, value) VALUES ('setup_complete', 'true'::jsonb);
    `);
    await ensureAccountIdentitySchema(pool);

    const events = { audit: [], logins: 0 };
    const app = await buildApp(pool, events);
    const server = await new Promise(resolve => {
      const handle = app.listen(0, '127.0.0.1', () => resolve(handle));
    });
    try {
      // 拒绝缺失邀请与时序：provider/邮箱都必须匹配。
      let res = await request(server, 'POST', '/auth/register', {
        username: 'blocked', email: 'new@example.com', password: 'secret-pass',
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.type, 'invite_required');

      const wrongProvider = await createInvite(pool, { provider: 'feishu', email: 'new@example.com' });
      res = await request(server, 'POST', '/auth/register', {
        invite: wrongProvider, username: 'blocked', email: 'new@example.com', password: 'secret-pass',
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'invite_mismatch');

      const wrongEmail = await createInvite(pool, { provider: 'password', email: 'other@example.com' });
      res = await request(server, 'POST', '/auth/register', {
        invite: wrongEmail, username: 'blocked', email: 'new@example.com', password: 'secret-pass',
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'invite_mismatch');

      // 成功开户：Team/角色/余额默认 0/默认资源/一次性邀请。
      const invite = await createInvite(pool, { provider: 'password', email: 'new@example.com', role: 'viewer', teamId: 20 });
      res = await request(server, 'POST', '/auth/register', {
        invite, username: 'newcomer', email: 'New@Example.com', password: 'secret-pass',
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.username, 'newcomer');
      assert.equal(res.body.email, 'new@example.com');
      assert.equal(res.body.balance, 0);
      assert.equal(res.body.isAdmin, false);
      assert.equal(res.body.method, 'password');
      assert.equal(res.body.teamId, 20);
      assert.equal(res.body.teamRole, 'viewer');
      const persistentCookie = res.setCookie.join('\n');
      assert.match(persistentCookie, /Expires=/);

      const created = (await pool.query("SELECT * FROM users WHERE username = 'newcomer'")).rows[0];
      assert.ok(created.password_hash);
      assert.equal(Number(created.balance), 0);
      assert.equal(created.team_id, 20);
      assert.equal(created.email_verified, true);
      assert.deepEqual(
        (await pool.query('SELECT team_id, role FROM user_teams WHERE user_id = $1', [created.id])).rows,
        [{ team_id: 20, role: 'viewer' }]
      );
      assert.equal((await pool.query('SELECT used_count FROM auth_invites WHERE token_hash = $1', [inviteService.hashInviteToken(invite)])).rows[0].used_count, 1);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM api_keys WHERE user_id = $1', [created.id])).rows[0].n, 1);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM inject_prompts WHERE user_id = $1', [created.id])).rows[0].n, 1);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1', [created.id])).rows[0].n, 0);
      assert.ok(events.audit.some(event => event.action === 'auth.register'));

      // 已消费的邀请 token 不能再次校验。
      res = await request(server, 'POST', '/auth/register', {
        invite, username: 'second', email: 'new@example.com', password: 'secret-pass',
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'invalid_invite');

      // 公用设备：登录 Cookie 不设置 Max-Age/Expires。
      const publicInvite = await createInvite(pool, { email: 'public@example.com' });
      res = await request(server, 'POST', '/auth/register', {
        invite: publicInvite, username: 'publicuser', email: 'public@example.com', password: 'secret-pass', publicDevice: true,
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const publicCookie = res.setCookie.join('\n');
      assert.doesNotMatch(publicCookie, /Max-Age=/i);
      assert.doesNotMatch(publicCookie, /Expires=/i);
      assert.equal(res.body.method, 'password');

      // 统一会话可被 /auth/me 读取。
      res = await request(server, 'GET', '/auth/me', undefined, res.cookie);
      assert.equal(res.status, 200);
      assert.equal(res.body.username, 'publicuser');
      assert.equal(res.body.needsPasswordSetup, false);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
    console.log('PASS account registration: invite constraints, one-time consumption, team/role, default resources, unified session and public-device cookie');
  } finally {
    await pool.end();
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
