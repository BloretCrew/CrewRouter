'use strict';

// 账号绑定：真实服务 + 隔离 PostgreSQL，验证状态、最后一个登录方式保护、解绑与绑定意图。
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { encryptSecret } = require('../utils/secret-crypto');
const githubState = require('../services/account/github-state');
const claudeState = require('../services/account/claude-state');
const googleState = require('../services/account/google-state');
const appleState = require('../services/account/apple-state');
const xState = require('../services/account/x-state');
const openaiState = require('../services/account/openai-state');
const linuxdoState = require('../services/account/linuxdo-state');
const discordState = require('../services/account/discord-state');
const microsoftState = require('../services/account/microsoft-state');
const passportState = require('../utils/passport-login-state');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'binding-account-password';
const ADMIN = { username: 'binding-admin', email: 'binding-admin@example.test' };

function request(port, method, route, { body, cookie, csrf } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: route, method,
      headers: {
        ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        const setCookie = res.headers['set-cookie'] || [];
        resolve({
          status: res.statusCode,
          body: data,
          location: res.headers.location || null,
          cookie: setCookie.map(item => item.split(';')[0]).join('; '),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => req.destroy(new Error('account bindings HTTP timeout')));
    req.end(payload);
  });
}

function startEmbedded(env) {
  const script = `
    process.env.CR_SKIP_AUTOSTART = '1';
    const server = require('./server/index.js');
    server.startServer({ port: 0, host: '127.0.0.1', backgroundTasks: false, plugins: false, store: false })
      .then(handle => {
        process.stdout.write('READY ' + handle.address().port + '\\n');
        process.stdin.once('data', async () => {
          await server.stopServer();
          process.exit(0);
        });
      })
      .catch(error => { console.error(error); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script], {
    cwd: PROJECT_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk.toString(); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server boot timeout\n${errors}`)), 180_000);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/READY (\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve({
        child,
        port: Number(match[1]),
        async stop() {
          child.stdin.write('stop\n');
          await new Promise(r => child.once('exit', r));
        },
      });
    });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`server exited ${code}\n${errors}`));
    });
  });
}

async function csrf(port, cookie) {
  const token = await request(port, 'GET', '/api/csrf-token', { cookie });
  assert.equal(token.status, 200, JSON.stringify(token.body));
  return {
    cookie: [cookie, token.cookie].filter(Boolean).join('; '),
    token: token.body.token,
  };
}

async function setup(port) {
  const status = await request(port, 'GET', '/api/setup/status');
  assert.equal(status.status, 200, JSON.stringify(status.body));
  if (status.body.needsSetup || status.body.needsEdition) {
    const prepared = await csrf(port, status.cookie);
    const edition = await request(port, 'POST', '/api/setup/edition', {
      body: { edition: 'team' }, cookie: prepared.cookie, csrf: prepared.token,
    });
    assert.equal(edition.status, 200, JSON.stringify(edition.body));
    const mode = await request(port, 'POST', '/api/setup/mode', {
      body: { mode: 'feishu' }, cookie: prepared.cookie, csrf: prepared.token,
    });
    assert.equal(mode.status, 200, JSON.stringify(mode.body));
    const admin = await request(port, 'POST', '/api/setup/admin', {
      body: { ...ADMIN, password: PASSWORD }, cookie: prepared.cookie, csrf: prepared.token,
    });
    assert.equal(admin.status, 200, JSON.stringify(admin.body));
  }
}

async function login(port) {
  const prepared = await csrf(port, '');
  const res = await request(port, 'POST', '/auth/login', {
    body: { login: ADMIN.email, password: PASSWORD },
    cookie: prepared.cookie,
    csrf: prepared.token,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res;
}

function testStateModules() {
  const configHash = 'a'.repeat(64);
  const req = { session: {}, sessionID: 'session-bind' };
  const state = githubState.issueState(req, {
    configurationHash: configHash,
    codeVerifier: 'verifier',
    bindUserId: 42,
  });
  const consumed = githubState.consumeState({
    session: req.session,
    sessionID: req.sessionID,
    query: { state, code: 'code' },
  }, { configurationHash: configHash });
  assert.equal(consumed.bindUserId, 42);

  const claudeReq = { session: {}, sessionID: 'session-claude-bind' };
  const claudeIssued = claudeState.issueState(claudeReq, {
    configurationHash: configHash,
    codeVerifier: 'verifier',
    nonce: 'nonce-value',
    bindUserId: 43,
  });
  const claudeConsumed = claudeState.consumeState({
    session: claudeReq.session,
    sessionID: claudeReq.sessionID,
    query: { state: claudeIssued, code: 'code', iss: 'https://identity.anthropic.com/users' },
  }, { configurationHash: configHash });
  assert.equal(claudeConsumed.bindUserId, 43);
  assert.equal(claudeConsumed.nonce, 'nonce-value');

  for (const [provider, providerState, extra] of [
    ['google', googleState, { nonce: 'nonce-google' }],
    ['apple', appleState, { nonce: 'nonce-apple' }],
    ['x', xState, {}],
    ['openai', openaiState, { nonce: 'nonce-openai' }],
    ['linuxdo', linuxdoState, { nonce: 'nonce-linuxdo', configHash: 'b'.repeat(64) }],
    ['discord', discordState, { configHash: 'c'.repeat(64) }],
    ['microsoft', microsoftState, { configHash: 'd'.repeat(64) }],
  ]) {
    const bindReq = { session: {}, sessionID: `session-${provider}-bind` };
    const issued = providerState.issueState(bindReq, {
      configurationHash: extra.configHash || configHash, codeVerifier: 'verifier', bindUserId: 44, ...extra,
    });
    const consumedBind = providerState.consumeState({
      session: bindReq.session,
      sessionID: bindReq.sessionID,
      query: { state: issued, code: 'code' },
    }, { configurationHash: extra.configHash || configHash });
    assert.equal(consumedBind.bindUserId, 44, `${provider} bind intent`);
  }

  const appleFormReq = { session: {}, sessionID: 'session-apple-form-post' };
  const appleFormState = appleState.issueState(appleFormReq, {
    configurationHash: configHash, nonce: 'nonce-apple-form-post',
  });
  const appleFormUser = JSON.stringify({ name: { firstName: 'Ada', lastName: 'Lovelace' } });
  const appleFormConsumed = appleState.consumeState({
    session: appleFormReq.session,
    sessionID: appleFormReq.sessionID,
    body: { state: appleFormState, code: 'code', user: appleFormUser },
  }, { configurationHash: configHash, source: 'body' });
  assert.equal(appleFormConsumed.appleUser, appleFormUser);

  const passportReq = {
    session: {},
    sessionID: 'passport-session',
    query: { state: 's', code: 'c' },
  };
  const passportIssued = passportState.issueState(
    passportReq,
    'https://example.test',
    '[https://passport.test,"app"]',
    '',
    false,
    77
  );
  passportReq.query = { state: passportIssued, code: 'code' };
  const passportConsumed = passportState.consumeState(
    passportReq,
    'https://example.test',
    '[https://passport.test,"app"]'
  );
  assert.equal(passportConsumed.bindUserId, 77);
}

(async () => {
  testStateModules();

  const cluster = createIsolatedPostgres('account-bindings');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  const connection = cluster.connection;
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_DB_HOST: connection.host,
    CR_DB_PORT: String(connection.port),
    CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user,
    CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'account-bindings-isolated-session-secret',
    CR_RUNTIME: 'server',
    CR_EDITION: 'team',
    NODE_ENV: 'test',
  };

  let server;
  try {
    await cluster.assertIsolation(pool);
    server = await startEmbedded(env);
    await setup(server.port);
    const loggedIn = await login(server.port);
    const userId = loggedIn.body.id;
    const prepared = await csrf(server.port, loggedIn.cookie);

    // 管理端登录方式接口：直接验证真实服务路由、策略持久化与密钥脱敏。
    for (const [route, view] of [
      ['/api/admin/discord-login', {
        clientId: 'discord-admin-client', clientSecret: 'discord-admin-secret',
        redirectUri: `http://127.0.0.1:${server.port}/auth/discord/callback`, enabled: true,
      }],
      ['/api/admin/microsoft-login', {
        clientId: 'microsoft-admin-client', clientSecret: 'microsoft-admin-secret',
        redirectUri: `http://127.0.0.1:${server.port}/auth/microsoft/callback`, enabled: true,
      }],
    ]) {
      const saved = await request(server.port, 'PUT', route, {
        body: view, cookie: prepared.cookie, csrf: prepared.token,
      });
      assert.equal(saved.status, 200, `${route}: ${JSON.stringify(saved.body)}`);
      assert.equal(saved.body.clientId, view.clientId);
      assert.equal(saved.body.enabled, true);
      assert.ok(!JSON.stringify(saved.body).includes(view.clientSecret), `${route} must not expose clientSecret`);
      assert.equal(saved.body.hasClientSecret ?? saved.body.clientSecretConfigured, true);
      const reread = await request(server.port, 'GET', route, { cookie: prepared.cookie });
      assert.equal(reread.status, 200, `${route}: ${JSON.stringify(reread.body)}`);
      assert.equal(reread.body.clientId, view.clientId);
      assert.equal(reread.body.configured, true);
      assert.ok(!JSON.stringify(reread.body).includes(view.clientSecret), `${route} GET must not expose clientSecret`);
    }

    const githubAdmin = await request(server.port, 'GET', '/api/admin/github-login', { cookie: prepared.cookie });
    assert.equal(githubAdmin.status, 200, JSON.stringify(githubAdmin.body));
    assert.equal(githubAdmin.body.signup, 'auto');
    assert.deepEqual(githubAdmin.body.allowedOrganizations, []);
    assert.ok(!JSON.stringify(githubAdmin.body).includes('github-client-secret'), 'GitHub GET must not expose clientSecret');
    const githubSaved = await request(server.port, 'PUT', '/api/admin/github-login', {
      body: {
        clientId: 'github-admin-client',
        clientSecret: 'github-admin-secret',
        redirectUri: `http://127.0.0.1:${server.port}/auth/github/callback`,
        enabled: true,
        signup: 'auto',
        allowedOrganizations: ['Acme', 'acme', 'Example Org'],
      },
      cookie: prepared.cookie, csrf: prepared.token,
    });
    assert.equal(githubSaved.status, 200, JSON.stringify(githubSaved.body));
    assert.equal(githubSaved.body.clientId, 'github-admin-client');
    assert.equal(githubSaved.body.enabled, true);
    assert.equal(githubSaved.body.signup, 'auto');
    assert.deepEqual(githubSaved.body.allowedOrganizations, ['acme', 'example org']);
    assert.ok(!JSON.stringify(githubSaved.body).includes('github-admin-secret'), 'GitHub PUT must not expose clientSecret');
    const githubReread = await request(server.port, 'GET', '/api/admin/github-login', { cookie: prepared.cookie });
    assert.equal(githubReread.status, 200, JSON.stringify(githubReread.body));
    assert.equal(githubReread.body.signup, 'auto');
    assert.deepEqual(githubReread.body.allowedOrganizations, ['acme', 'example org']);

    const githubAutoSaved = await request(server.port, 'PUT', '/api/admin/github-login', {
      body: { signup: 'auto', allowedOrganizations: [] },
      cookie: prepared.cookie, csrf: prepared.token,
    });
    assert.equal(githubAutoSaved.status, 200, JSON.stringify(githubAutoSaved.body));
    assert.equal(githubAutoSaved.body.signup, 'auto');
    assert.deepEqual(githubAutoSaved.body.allowedOrganizations, []);
    const authStatus = await request(server.port, 'GET', '/auth/status');
    assert.equal(authStatus.status, 200, JSON.stringify(authStatus.body));
    assert.equal(authStatus.body.providers.github.signup, 'closed');
    assert.deepEqual(authStatus.body.providers.github.allowedOrganizations, []);

    const original = await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const originalHash = original.rows[0].password_hash;

    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('auth_providers', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        github: { enabled: true, signup: 'invite', allowed_organizations: ['acme'] }, claude: { enabled: true },
        google: { enabled: true }, apple: { enabled: true }, x: { enabled: true }, openai: { enabled: true },
        linuxdo: { enabled: true }, discord: { enabled: true }, microsoft: { enabled: true },
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('github_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        clientId: 'github-client-id',
        clientSecret: encryptSecret('github-client-secret'),
        redirectUri: `http://127.0.0.1:${server.port}/auth/github/callback`,
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('claude_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        clientId: 'claude-client-id',
        clientSecret: encryptSecret('claude-client-secret'),
        redirectUri: `http://127.0.0.1:${server.port}/auth/claude/callback`,
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('google_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        clientId: 'google-client-id', clientSecret: encryptSecret('google-client-secret'),
        redirectUri: `http://127.0.0.1:${server.port}/auth/google/callback`,
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('apple_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        servicesId: 'apple-services-id', teamId: 'TEAM1', keyId: 'KEY1',
        privateKey: encryptSecret('apple-private-key'),
        redirectUri: 'https://app.example.test/auth/apple/callback',
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('x_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        clientId: 'x-client-id', clientSecret: encryptSecret('x-client-secret'),
        redirectUri: `http://127.0.0.1:${server.port}/auth/x/callback`,
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('openai_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        clientId: 'openai-client-id', clientSecret: encryptSecret('openai-client-secret'),
        redirectUri: `http://127.0.0.1:${server.port}/auth/openai/callback`,
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('linuxdo_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        clientId: 'linuxdo-client-id', clientSecret: encryptSecret('linuxdo-client-secret'),
        redirectUri: `http://127.0.0.1:${server.port}/auth/linuxdo/callback`,
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('discord_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        clientId: 'discord-client-id', clientSecret: encryptSecret('discord-client-secret'),
        redirectUri: `http://127.0.0.1:${server.port}/auth/discord/callback`,
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('microsoft_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        clientId: 'microsoft-client-id', clientSecret: encryptSecret('microsoft-client-secret'),
        redirectUri: `http://127.0.0.1:${server.port}/auth/microsoft/callback`,
      })]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('feishu_login', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb`,
      [JSON.stringify({
        enabled: true,
        appId: 'cli_test_app',
        appSecret: encryptSecret('feishu-app-secret'),
        tenantKey: '',
      })]
    );
    await pool.query(
      `INSERT INTO user_identities (user_id, provider, subject, provider_email, display_name, metadata)
       VALUES ($1, 'feishu', 'ou_bind_test', 'binding-admin@example.test', 'Binding Admin', $2::jsonb)`,
      [userId, JSON.stringify({ loginName: 'Binding Admin' })]
    );
    await pool.query('UPDATE users SET feishu_open_id = $1 WHERE id = $2', ['ou_bind_test', userId]);

    const status = await request(server.port, 'GET', '/api/account-bindings', { cookie: prepared.cookie });
    assert.equal(status.status, 200, JSON.stringify(status.body));
    const byProvider = Object.fromEntries(status.body.providers.map(item => [item.provider, item]));
    assert.equal(byProvider.github.available, true);
    assert.equal(byProvider.github.canBind, true);
    assert.equal(byProvider.claude.available, true);
    assert.equal(byProvider.claude.canBind, true);
    for (const provider of ['google', 'apple', 'x', 'openai', 'linuxdo', 'discord', 'microsoft']) {
      assert.equal(byProvider[provider].available, true, `${provider} available`);
      assert.equal(byProvider[provider].canBind, true, `${provider} canBind`);
    }
    assert.equal(byProvider.feishu.bound, true);
    assert.equal(byProvider.feishu.canUnbind, true);
    assert.match(byProvider.feishu.detail, /binding-admin@example\.test/);
    assert.equal(byProvider.passport.available, false);

    await pool.query('UPDATE users SET password_hash = NULL WHERE id = $1', [userId]);
    const lastStatus = await request(server.port, 'GET', '/api/account-bindings', { cookie: prepared.cookie });
    const lastFeishu = lastStatus.body.providers.find(item => item.provider === 'feishu');
    assert.equal(lastFeishu.canUnbind, false);
    const blocked = await request(server.port, 'POST', '/api/account-bindings/feishu/unbind', {
      cookie: prepared.cookie,
      csrf: prepared.token,
    });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.equal(blocked.body.code, 'last_auth_method');

    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [originalHash, userId]);
    const unbound = await request(server.port, 'POST', '/api/account-bindings/feishu/unbind', {
      cookie: prepared.cookie,
      csrf: prepared.token,
    });
    assert.equal(unbound.status, 200, JSON.stringify(unbound.body));
    const after = await pool.query(
      `SELECT u.feishu_open_id,
              (SELECT COUNT(*)::int FROM user_identities WHERE user_id = u.id AND provider = 'feishu') AS identities
         FROM users u WHERE u.id = $1`,
      [userId]
    );
    assert.equal(after.rows[0].feishu_open_id, null);
    assert.equal(after.rows[0].identities, 0);

    const githubBind = await request(server.port, 'GET', '/auth/github?bind=1', { cookie: prepared.cookie });
    assert.equal(githubBind.status, 302, JSON.stringify(githubBind.body));
    assert.match(githubBind.location, /^https:\/\/github\.com\/login\/oauth\/authorize\?/);

    const claudeBind = await request(server.port, 'GET', '/auth/claude?bind=1', { cookie: prepared.cookie });
    assert.equal(claudeBind.status, 302, JSON.stringify(claudeBind.body));
    assert.match(claudeBind.location, /^https:\/\/auth\.claude\.com\/oauth\/authorize\?/);
    const claudeBindUrl = new URL(claudeBind.location);
    assert.equal(claudeBindUrl.searchParams.get('iss'), null);
    assert.ok(claudeBindUrl.searchParams.get('nonce'));
    assert.equal(claudeBindUrl.searchParams.get('code_challenge_method'), 'S256');

    for (const provider of ['google', 'apple', 'x', 'openai', 'linuxdo', 'discord', 'microsoft']) {
      const bound = await request(server.port, 'GET', `/auth/${provider}?bind=1`, { cookie: prepared.cookie });
      assert.equal(bound.status, 302, `${provider}: ${JSON.stringify(bound.body)}`);
    }

    const feishuBind = await request(server.port, 'GET', '/auth/feishu?bind=1', { cookie: prepared.cookie });
    assert.equal(feishuBind.status, 302, JSON.stringify(feishuBind.body));
    assert.match(feishuBind.location, /^https:\/\/open\.feishu\.cn\/open-apis\/authen\/v1\/authorize\?/);

    const sessions = await pool.query('SELECT sess FROM user_sessions');
    const stored = sessions.rows.map(row => row.sess);
    assert.ok(stored.some(sess => sess?.githubLogin?.bindUserId === userId),
      'GitHub state must carry bindUserId');
    assert.ok(stored.some(sess => sess?.claudeLogin?.bindUserId === userId),
      'Claude state must carry bindUserId');
    for (const provider of ['google', 'apple', 'x', 'openai', 'linuxdo', 'discord', 'microsoft']) {
      assert.ok(stored.some(sess => sess?.[`${provider}Login`]?.bindUserId === userId),
        `${provider} state must carry bindUserId`);
    }
    assert.ok(stored.some(sess => sess?.feishuBind?.userId === userId),
      'Feishu state must carry bindUserId');

    const anonymous = await request(server.port, 'GET', '/auth/github?bind=1');
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));

    console.log('PASS account bindings: state round-trip, provider status, last-method guard, unbind and bind intent');
  } finally {
    if (server) await server.stop().catch(() => {});
    await pool.end().catch(() => {});
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
