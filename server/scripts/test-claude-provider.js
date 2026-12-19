'use strict';

// Claude 登录集成测试：真实路由 + 隔离 PostgreSQL，只桩掉 Claude 外部 HTTP（token/JWKS）。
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

const source = fs.readFileSync(path.join(__dirname, '../routes/claude-auth.js'), 'utf8');

const BASE_PROVIDERS = {
  password: { enabled: true, signup: 'invite' },
  feishu: { enabled: true, signup: 'auto' },
  passport: { enabled: true, signup: 'invite' },
  github: { enabled: true, signup: 'auto', allowed_organizations: ['acme'] },
  claude: {
    enabled: true,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
};

function buildApp(pool, state) {
  const module = { exports: {} };
  const dependencies = {
    express,
    '../models/database': { pool },
    '../logger': { info() {}, warn() {}, error() {} },
    '../config-loader': { edition: 'team', claude: {} },
    '../utils/audit-log': {
      ACTIONS: { AUTH_LOGIN: 'auth.login', AUTH_BIND_CLAUDE: 'auth.bind_claude' },
      logAction(event) { state.audit.push(event); },
    },
    '../utils/instance-edition': { loadPersistedEdition: async () => state.edition },
    '../utils/claude-login-config': {
      getClaudeLoginConfig: async () => ({
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
        redirectUri: 'http://localhost/auth/claude/callback',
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
    '../services/account/claude-state': require('../services/account/claude-state'),
    '../services/account/claude-oauth': require('../services/account/claude-oauth'),
  };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected Claude dependency: ${name}`);
      return dependencies[name];
    },
    process: state.process,
    setInterval: () => ({ unref() {} }),
    URL,
  }, { filename: 'claude-auth-fixture.js' });

  const app = express();
  const store = new session.MemoryStore();
  app.use(session({ store, secret: 'claude-provider-test-secret', resave: false, saveUninitialized: false }));
  app.use('/auth/claude', module.exports);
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
    req.setTimeout(5000, () => req.destroy(new Error('claude HTTP timeout')));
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

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function makeEs256Signer() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    kid: 'claude-test-key',
    jwks: { keys: [{ ...jwk, kid: 'claude-test-key', alg: 'ES256', use: 'sig' }] },
    sign(payload) {
      const header = { alg: 'ES256', kid: 'claude-test-key', typ: 'JWT' };
      const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
      const signature = crypto.sign('SHA256', Buffer.from(signingInput), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363',
      });
      return `${signingInput}.${signature.toString('base64url')}`;
    },
  };
}

function installFetchStub(state, signer) {
  state.requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    state.requests.push({ url: target, options });
    if (target === 'https://auth.claude.com/v1/oauth/token') {
      state.exchangeBody = JSON.parse(options.body || '{}');
      const now = Math.floor(Date.now() / 1000);
      const idToken = signer.sign({
        iss: 'https://identity.anthropic.com/users',
        sub: state.claims.sub,
        aud: 'test-client-id',
        iat: now,
        exp: now + 600,
        jti: 'jti-test',
        auth_time: now,
        nonce: state.pendingNonce,
        email: state.claims.email,
        ...(state.claims.email_verified === false ? {} : { email_verified: true }),
        name: state.claims.name,
      });
      return new Response(JSON.stringify({
        access_token: 'claude_secret_access_token',
        token_type: 'Bearer',
        expires_in: 3600,
        id_token: idToken,
        scope: 'openid email profile',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target === 'https://identity.anthropic.com/users/jwks.json') {
      return new Response(JSON.stringify(signer.jwks), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected Claude HTTP request: ${target}`);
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
  const cluster = createIsolatedPostgres('claude-provider');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  const signer = makeEs256Signer();
  const state = {
    edition: 'team',
    process: { env: { CR_RUNTIME: 'server' } },
    audit: [],
    pendingNonce: '',
    claims: { sub: 'claude-subject-123', email: 'claude@example.com', name: 'Claude User' },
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
    installFetchStub(state, signer);

    const { app, store } = buildApp(pool, state);
    const server = await new Promise(resolve => {
      const handle = app.listen(0, '127.0.0.1', () => resolve(handle));
    });

    async function begin(query = '') {
      const res = await request(server, `/auth/claude${query}`);
      assert.equal(res.status, 302, res.body);
      const location = new URL(res.location);
      const sid = sessionIdFromCookie(res.setCookie);
      const pending = await storeGet(store, sid);
      state.pendingNonce = pending.claudeLogin.nonce;
      return {
        res,
        location,
        state: location.searchParams.get('state'),
        challenge: location.searchParams.get('code_challenge'),
        nonce: location.searchParams.get('nonce'),
        cookie: res.cookie,
        sid,
      };
    }
    function callback(stateToken, cookie, code = 'claude-code') {
      return request(
        server,
        `/auth/claude/callback?state=${encodeURIComponent(stateToken)}&code=${encodeURIComponent(code)}&iss=${encodeURIComponent('https://identity.anthropic.com/users')}`,
        cookie
      );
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
      // Personal / desktop-local 不暴露 Claude 入口。
      state.edition = 'personal';
      let res = await request(server, '/auth/claude');
      assert.equal(res.status, 403);
      assert.equal(JSON.parse(res.body).type, 'auth_method_disabled');
      state.edition = 'team';
      state.process.env.CR_RUNTIME = 'desktop-local';
      res = await request(server, '/auth/claude');
      assert.equal(res.status, 403);
      state.process.env.CR_RUNTIME = 'server';

      // 入口：302 + state + nonce + PKCE。
      let begun = await begin();
      assert.match(begun.state, /^[a-f0-9]{64}$/);
      assert.equal(begun.location.origin, 'https://auth.claude.com');
      assert.equal(begun.location.pathname, '/oauth/authorize');
      assert.equal(begun.location.searchParams.get('response_type'), 'code');
      assert.equal(begun.location.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(begun.location.searchParams.get('scope'), 'openid email profile');
      assert.ok(begun.nonce && begun.nonce === state.pendingNonce);
      assert.ok(begun.challenge && begun.challenge.length >= 32);

      // 回调：需要邀请（默认 invite 策略）。
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=claude_invite_required/);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 0);

      // 邀请匹配 + 开户成功：sub 存为 subject，不落 access token。
      const inviteToken = crypto.randomBytes(24).toString('base64url');
      await pool.query(
        `INSERT INTO auth_invites (token_hash, expires_at, max_uses, used_count, team_id, provider, email, role)
         VALUES ($1, now() + interval '1 hour', 1, 0, 20, 'claude', 'claude@example.com', 'viewer')`,
        [inviteService.hashInviteToken(inviteToken)]
      );
      begun = await begin(`?invite=${encodeURIComponent(inviteToken)}`);
      res = await callback(begun.state, begun.cookie);
      assert.equal(res.status, 302, res.body);
      assert.equal(res.location, '/set-password');
      assert.equal(state.exchangeBody.grant_type, 'authorization_code');
      assert.equal(state.exchangeBody.client_id, 'test-client-id');
      assert.equal(state.exchangeBody.client_secret, 'test-client-secret');
      assert.equal(state.exchangeBody.redirect_uri, 'http://localhost/auth/claude/callback');
      assert.equal(state.exchangeBody.code, 'claude-code');
      assert.equal(
        begun.challenge,
        crypto.createHash('sha256').update(state.exchangeBody.code_verifier).digest('base64url'),
        'PKCE verifier must match the challenge'
      );
      const created = (await pool.query("SELECT * FROM users WHERE username = 'Claude'")).rows[0]
        || (await pool.query('SELECT * FROM users')).rows[0];
      assert.ok(created, 'Claude user must be provisioned');
      assert.equal(created.email, 'claude@example.com');
      const createdIdentity = (await pool.query("SELECT * FROM user_identities WHERE provider = 'claude'")).rows[0];
      assert.equal(createdIdentity.subject, 'claude-subject-123');
      assert.equal(createdIdentity.user_id, created.id);
      assert.equal(createdIdentity.provider_email, 'claude@example.com');
      assert.deepEqual(
        (await pool.query('SELECT team_id, role FROM user_teams WHERE user_id = $1', [created.id])).rows,
        [{ team_id: 20, role: 'viewer' }]
      );
      assert.ok(state.audit.some(event => event.action === 'auth.login'));
      const persisted = JSON.stringify([
        (await pool.query('SELECT * FROM users')).rows,
        (await pool.query('SELECT * FROM user_identities')).rows,
      ]);
      assert.doesNotMatch(persisted, /claude_secret_access_token/);

      // 重放同一个 state 被拒。
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=claude_state_invalid/);

      // 缺少 state。
      res = await request(server, `/auth/claude/callback?code=x&iss=${encodeURIComponent('https://identity.anthropic.com/users')}`, begun.cookie);
      assert.match(res.location, /error=claude_state_invalid/);

      // iss 不匹配。
      begun = await begin();
      res = await request(
        server,
        `/auth/claude/callback?state=${begun.state}&code=x&iss=${encodeURIComponent('https://evil.example')}`,
        begun.cookie
      );
      assert.match(res.location, /error=claude_state_invalid/);

      // 过期 state。
      begun = await begin();
      let pending = await storeGet(store, begun.sid);
      pending.claudeLogin.expiresAt = Date.now() - 1000;
      await storeSet(store, begun.sid, pending);
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=claude_state_invalid/);

      // 配置哈希变化（例如 secret 轮换）。
      begun = await begin();
      pending = await storeGet(store, begun.sid);
      pending.claudeLogin.configurationHash = '0'.repeat(64);
      await storeSet(store, begun.sid, pending);
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=claude_state_invalid/);

      // 已绑定身份在 closed 模式仍可登录。
      await setProviders(pool, { ...BASE_PROVIDERS, claude: { ...BASE_PROVIDERS.claude, signup: 'closed' } });
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.equal(res.status, 302, res.body);
      assert.equal(res.location, '/set-password');
      assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM users WHERE email = 'claude@example.com'")).rows[0].n, 1);
      await setProviders(pool, BASE_PROVIDERS);
      await resetAccounts();

      // 未验证邮箱：拒绝开户。
      state.claims.email_verified = false;
      await setProviders(pool, {
        ...BASE_PROVIDERS,
        claude: { ...BASE_PROVIDERS.claude, signup: 'auto' },
      });
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=claude_email_unverified/);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 0);
      state.claims.email_verified = true;

      // 邮箱命中本地账号：不自动关联。
      await pool.query(
        `INSERT INTO users (username, email, password_hash, email_verified) VALUES ('local', 'claude@example.com', 'hash', true)`
      );
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=claude_link_required/);
      assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM user_identities WHERE provider = 'claude'")).rows[0].n, 0);
      await resetAccounts();

      // 邀请邮箱不匹配。
      await setProviders(pool, BASE_PROVIDERS);
      const wrongEmailInvite = crypto.randomBytes(24).toString('base64url');
      await pool.query(
        `INSERT INTO auth_invites (token_hash, expires_at, max_uses, used_count, team_id, provider, email, role)
         VALUES ($1, now() + interval '1 hour', 1, 0, 20, 'claude', 'someone@example.com', 'member')`,
        [inviteService.hashInviteToken(wrongEmailInvite)]
      );
      begun = await begin(`?invite=${encodeURIComponent(wrongEmailInvite)}`);
      res = await callback(begun.state, begun.cookie);
      assert.match(res.location, /error=claude_invite_required/);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 0);

      // auto 策略 + 已验证邮箱：直接开户；sub 稳定，重复登录不重复建号。
      await setProviders(pool, {
        ...BASE_PROVIDERS,
        claude: { ...BASE_PROVIDERS.claude, signup: 'auto' },
      });
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.equal(res.status, 302, res.body);
      assert.ok(!res.location.includes('error'));
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 1);
      const firstUser = (await pool.query('SELECT id FROM users')).rows[0].id;
      begun = await begin();
      res = await callback(begun.state, begun.cookie);
      assert.equal(res.status, 302, res.body);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 1);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE provider = $1 AND subject = $2', ['claude', 'claude-subject-123'])).rows[0].n, 1);
      assert.ok(firstUser > 0);

      console.log('PASS claude provider: state/nonce/iss/PKCE/TTL/config hash, ES256 ID token, invite/email policy, sub identity, replay guard, no token persistence');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    globalThis.fetch = originalFetch;
    await pool.end();
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
