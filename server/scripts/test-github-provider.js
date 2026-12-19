'use strict';

// GitHub 登录集成测试：真实路由 + 隔离 PostgreSQL，只桩掉 GitHub 外部 HTTP。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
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

const source = fs.readFileSync(path.join(__dirname, '../routes/github-auth.js'), 'utf8');

const BASE_PROVIDERS = {
  password: { enabled: true, signup: 'invite' },
  feishu: { enabled: true, signup: 'auto' },
  passport: { enabled: true, signup: 'invite' },
  github: {
    enabled: true,
    signup: 'auto',
    allowed_organizations: ['acme'],
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
    base_url: 'https://github.com',
    api_base_url: 'https://api.github.com',
  },
};

function buildApp(pool, state) {
  const module = { exports: {} };
  const dependencies = {
    express,
    '../models/database': { pool },
    '../logger': { info() {}, warn() {}, error() {} },
    '../config-loader': {
      edition: 'team',
      github: {
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
        redirectUri: 'http://localhost/auth/github/callback',
      },
    },
    '../utils/audit-log': {
      ACTIONS: { AUTH_LOGIN: 'auth.login' },
      logAction(event) { state.audit.push(event); },
    },
    '../utils/instance-edition': { loadPersistedEdition: async () => state.edition },
    '../utils/github-login-config': {
      getGithubLoginConfig: async () => ({
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
        redirectUri: 'http://localhost/auth/github/callback',
        source: 'settings',
      }),
    },
    '../utils/auth-mode': { getAuthMode: async () => 'passport' },
    '../middleware/auth': {
      requireAuth(req, res, next) {
        if (!req.session?.user) return res.status(401).json({ error: '请先登录' });
        req.authUser = { id: req.session.user.id };
        next();
      },
    },
    '../middleware/session-cookie': require('../middleware/session-cookie'),
    '../services/account/config': require('../services/account/config'),
    '../services/account/signup-policy': require('../services/account/signup-policy'),
    '../services/account/identity': require('../services/account/identity'),
    '../services/account/provision': require('../services/account/provision'),
    '../services/account/invite': inviteService,
    '../services/account/session': require('../services/account/session'),
    '../services/account/github-state': require('../services/account/github-state'),
    '../services/account/github-oauth': require('../services/account/github-oauth'),
  };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected GitHub dependency: ${name}`);
      return dependencies[name];
    },
    process: state.process,
    setInterval: () => ({ unref() {} }),
    URL,
  }, { filename: 'github-auth-fixture.js' });

  const app = express();
  const store = new session.MemoryStore();
  app.use(session({ store, secret: 'github-provider-test-secret', resave: false, saveUninitialized: false }));
  app.use('/auth/github', module.exports);
  return { app, store };
}

function request(server, route, cookie) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: route,
      method: 'GET',
      headers: cookie ? { Cookie: cookie } : {},
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        location: res.headers.location || '',
        body: Buffer.concat(chunks).toString('utf8'),
        setCookie: res.headers['set-cookie'] || [],
        cookie: res.headers['set-cookie']?.map(item => item.split(';')[0]).join('; '),
      }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('github HTTP timeout')));
    req.end();
  });
}

function storeGet(store, sid) {
  return new Promise((resolve, reject) => store.get(sid, (error, value) => error ? reject(error) : resolve(value)));
}

function storeSet(store, sid, value) {
  return new Promise((resolve, reject) => store.set(sid, value, error => error ? reject(error) : resolve()));
}

function sessionIdFromCookie(setCookie) {
  const raw = setCookie.map(item => item.split(';')[0]).find(item => item.startsWith('connect.sid='));
  assert.ok(raw, 'expected session cookie');
  const decoded = decodeURIComponent(raw.slice('connect.sid='.length));
  assert.match(decoded, /^s:/);
  return decoded.slice(2).split('.')[0];
}

function installFetchStub(state) {
  state.requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    state.requests.push({ url: target, options });
    if (target === 'https://github.com/login/oauth/access_token') {
      const body = JSON.parse(options.body || '{}');
      state.exchangeBody = body;
      return new Response(JSON.stringify({ access_token: 'gho_secret_access_token', token_type: 'bearer' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (target === 'https://api.github.com/user') {
      return new Response(JSON.stringify(state.profile.user), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target === 'https://api.github.com/user/emails') {
      return new Response(JSON.stringify(state.profile.emails), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.startsWith('https://api.github.com/user/orgs')) {
      return new Response(JSON.stringify(state.profile.orgs), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected GitHub HTTP request: ${target}`);
  };
}

async function setProviders(pool, patch) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('auth_providers', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
    [JSON.stringify(patch)]
  );
}

(async () => {
  const cluster = createIsolatedPostgres('github-provider');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  const state = {
    edition: 'team',
    process: { env: { CR_RUNTIME: 'server' } },
    audit: [],
    profile: {
      user: { id: 123456, login: 'octo', name: 'Octo Cat', avatar_url: 'https://avatars.example/octo.png', html_url: 'https://github.com/octo' },
      emails: [
        { email: 'secondary@example.com', primary: false, verified: true },
        { email: 'octo@example.com', primary: true, verified: true },
      ],
      orgs: [{ login: 'acme' }],
    },
  };
  const originalFetch = globalThis.fetch;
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
    `);
    await ensureAccountIdentitySchema(pool);
    await setProviders(pool, BASE_PROVIDERS);
    installFetchStub(state);

    const { app, store } = buildApp(pool, state);
    const server = await new Promise(resolve => {
      const handle = app.listen(0, '127.0.0.1', () => resolve(handle));
    });

    async function begin(query = '') {
      const res = await request(server, `/auth/github${query}`);
      assert.equal(res.status, 302, res.body);
      const location = new URL(res.location);
      const sid = sessionIdFromCookie(res.setCookie);
      return {
        res,
        location,
        state: location.searchParams.get('state'),
        challenge: location.searchParams.get('code_challenge'),
        cookie: res.cookie,
        sid,
      };
    }

    async function callback(stateToken, cookie, code = 'github-code') {
      return request(server, `/auth/github/callback?state=${encodeURIComponent(stateToken)}&code=${encodeURIComponent(code)}`, cookie);
    }

    async function resetAccounts() {
      await pool.query('DELETE FROM user_identities');
      await pool.query('DELETE FROM user_teams');
      await pool.query('DELETE FROM api_keys');
      await pool.query('DELETE FROM inject_prompts');
      await pool.query('DELETE FROM users');
      await pool.query('DELETE FROM auth_invites');
    }

    try {
      // Personal/Desktop Local 不暴露 GitHub 入口。
      state.edition = 'personal';
      let res = await request(server, '/auth/github');
      assert.equal(res.status, 403);
      assert.equal(JSON.parse(res.body).type, 'auth_method_disabled');
      state.edition = 'team';
      state.process.env.CR_RUNTIME = 'desktop-local';
      res = await request(server, '/auth/github');
      assert.equal(res.status, 403);
      state.process.env.CR_RUNTIME = 'server';

      // 入口：302 + 服务端 state + PKCE。
      let begun = await begin();
      assert.match(begun.state, /^[a-f0-9]{64}$/);
      assert.equal(begun.location.origin, 'https://github.com');
      assert.equal(begun.location.searchParams.get('code_challenge_method'), 'S256');
      assert.match(begun.location.searchParams.get('scope'), /read:org/);
      assert.ok(begun.challenge && begun.challenge.length >= 32);

      // 回调成功：数字 ID、primary+verified 邮箱、组织白名单、默认余额 0。
      res = await callback(begun.state, begun.cookie);
      assert.equal(res.status, 302, res.body);
      assert.equal(res.location, '/set-password');
      assert.equal(
        begun.challenge,
        crypto.createHash('sha256').update(state.exchangeBody.code_verifier).digest('base64url'),
        'PKCE verifier must match the challenge'
      );
      const created = (await pool.query("SELECT * FROM users WHERE username = 'octo'")).rows[0];
      assert.ok(created, 'GitHub user must be provisioned');
      assert.equal(Number(created.balance), 0);
      assert.equal(created.email, 'octo@example.com');
      const createdIdentity = (await pool.query("SELECT * FROM user_identities WHERE provider = 'github'")).rows[0];
      assert.equal(createdIdentity.subject, '123456');
      assert.equal(createdIdentity.user_id, created.id);
      assert.equal(createdIdentity.tenant, 'acme');
      assert.equal(createdIdentity.provider_email, 'octo@example.com');
      assert.deepEqual(
        (await pool.query('SELECT team_id, role FROM user_teams WHERE user_id = $1', [created.id])).rows,
        [{ team_id: 10, role: 'member' }]
      );
      assert.ok(state.audit.some(event => event.action === 'auth.login'));

      // access token 未落库、未写日志。
      const persisted = JSON.stringify([
        (await pool.query('SELECT * FROM users')).rows,
        (await pool.query('SELECT * FROM user_identities')).rows,
      ]);
      assert.doesNotMatch(persisted, /gho_secret_access_token/);

      // 重放同一个 state 被拒。
      res = await callback(begun.state, begun.cookie);
      assert.equal(res.status, 302);
      assert.match(res.location, /error=github_state_invalid/);

      // 缺失 state。
      res = await request(server, '/auth/github/callback?code=github-code', begun.cookie);
      assert.match(res.location, /error=github_state_invalid/);

      // 过期 state。
      begun = await begin();
      let pending = await storeGet(store, begun.sid);
      pending.githubLogin.expiresAt = Date.now() - 1000;
      await storeSet(store, begun.sid, pending);
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=github_state_invalid/);

      // 配置哈希变化（例如 client secret 轮换）。
      begun = await begin();
      pending = await storeGet(store, begun.sid);
      pending.githubLogin.configurationHash = '0'.repeat(64);
      await storeSet(store, begun.sid, pending);
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=github_state_invalid/);

      // 已绑定身份在 signup=closed 时仍可登录。
      await setProviders(pool, { ...BASE_PROVIDERS, github: { ...BASE_PROVIDERS.github, signup: 'closed' } });
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.equal(res.status, 302, res.body);
      assert.equal(res.location, '/set-password');
      assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM users WHERE username = 'octo'")).rows[0].n, 1);
      await setProviders(pool, BASE_PROVIDERS);
      await resetAccounts();

      // auto + 空组织白名单等同 closed。
      await setProviders(pool, {
        ...BASE_PROVIDERS,
        github: { ...BASE_PROVIDERS.github, allowed_organizations: [] },
      });
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=github_closed/);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 0);
      await setProviders(pool, BASE_PROVIDERS);

      // auto + 不在允许组织。
      state.profile.orgs = [{ login: 'other' }];
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=github_organization_not_allowed/);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 0);
      state.profile.orgs = [{ login: 'acme' }];

      // 新账号必须有 primary+verified 邮箱。
      state.profile.emails = [{ email: 'octo@example.com', primary: true, verified: false }];
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=github_email_unverified/);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 0);
      state.profile.emails = [
        { email: 'secondary@example.com', primary: false, verified: true },
        { email: 'octo@example.com', primary: true, verified: true },
      ];

      // 邮箱命中本地账号：不自动关联，要求先证明本地账号。
      await pool.query(
        `INSERT INTO users (username, email, password_hash, email_verified) VALUES ('local', 'octo@example.com', 'hash', true)`
      );
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=github_link_required/);
      assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM user_identities WHERE provider = 'github'")).rows[0].n, 0);
      await resetAccounts();

      // 邀请 + 组织白名单：缺一即拒，两者齐备才开户；邀请的角色/Team 生效。
      await setProviders(pool, {
        ...BASE_PROVIDERS,
        github: { ...BASE_PROVIDERS.github, signup: 'invite', allowed_organizations: ['acme'] },
      });
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=github_invite_required/);

      const inviteToken = crypto.randomBytes(24).toString('base64url');
      await pool.query(
        `INSERT INTO auth_invites (token_hash, expires_at, max_uses, used_count, team_id, provider, email, role)
         VALUES ($1, now() + interval '1 hour', 1, 0, 20, 'github', 'octo@example.com', 'viewer')`,
        [inviteService.hashInviteToken(inviteToken)]
      );
      state.profile.orgs = [{ login: 'other' }];
      begun = await begin(`?invite=${encodeURIComponent(inviteToken)}`);
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=github_organization_not_allowed/);
      state.profile.orgs = [{ login: 'acme' }];

      begun = await begin(`?invite=${encodeURIComponent(inviteToken)}`);
      res = await callback(begun.state, begun.cookie);
      assert.equal(res.status, 302, res.body);
      assert.equal(res.location, '/set-password');
      const invited = (await pool.query("SELECT * FROM users WHERE username = 'octo'")).rows[0];
      assert.equal(invited.team_id, 20);
      assert.deepEqual(
        (await pool.query('SELECT team_id, role FROM user_teams WHERE user_id = $1', [invited.id])).rows,
        [{ team_id: 20, role: 'viewer' }]
      );
      assert.equal(
        (await pool.query('SELECT used_count FROM auth_invites WHERE token_hash = $1', [inviteService.hashInviteToken(inviteToken)])).rows[0].used_count,
        1
      );

      // 邀请邮箱不匹配。
      await resetAccounts();
      const wrongEmailInvite = crypto.randomBytes(24).toString('base64url');
      await pool.query(
        `INSERT INTO auth_invites (token_hash, expires_at, max_uses, used_count, team_id, provider, email, role)
         VALUES ($1, now() + interval '1 hour', 1, 0, 20, 'github', 'someone@example.com', 'member')`,
        [inviteService.hashInviteToken(wrongEmailInvite)]
      );
      begun = await begin(`?invite=${encodeURIComponent(wrongEmailInvite)}`);
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=github_invite_required/);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 0);

      console.log('PASS github provider: state/TTL/config hash/PKCE, org+invite policy, verified email, no auto-link, numeric subject, no token persistence');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    globalThis.fetch = originalFetch;
    await pool.end();
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
