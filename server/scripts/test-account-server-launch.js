'use strict';

// 真实 server/index.js 两次启动：OOBE 管理员、密码登录、公用设备 Cookie、统一会话。
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'launch-account-password';
const ADMIN = { username: 'launch-admin', email: 'launch-admin@example.test' };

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
        const sessionCookie = setCookie.find(item => item.startsWith('connect.sid='));
        resolve({
          status: res.statusCode,
          body: data,
          setCookie,
          sessionSetCookie: sessionCookie || null,
          cookie: setCookie.map(item => item.split(';')[0]).join('; '),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => req.destroy(new Error('account launch HTTP timeout')));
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
        logs: () => output,
        errors: () => errors,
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

async function ensureAdmin(port) {
  const status = await request(port, 'GET', '/api/setup/status');
  assert.equal(status.status, 200, JSON.stringify(status.body));
  if (!status.body.needsSetup && !status.body.needsEdition) return;
  let cookie = status.cookie;
  const editionToken = await request(port, 'GET', '/api/csrf-token', { cookie });
  assert.equal(editionToken.status, 200);
  cookie = `${cookie}; ${editionToken.cookie}`.replace(/^;\s*/, '');
  const edition = await request(port, 'POST', '/api/setup/edition', {
    body: { edition: 'team' }, cookie, csrf: editionToken.body.token,
  });
  assert.equal(edition.status, 200, JSON.stringify(edition.body));
  const mode = await request(port, 'POST', '/api/setup/mode', {
    body: { mode: 'passport' }, cookie, csrf: editionToken.body.token,
  });
  assert.equal(mode.status, 200, JSON.stringify(mode.body));
  const admin = await request(port, 'POST', '/api/setup/admin', {
    body: { ...ADMIN, password: PASSWORD }, cookie, csrf: editionToken.body.token,
  });
  assert.equal(admin.status, 200, JSON.stringify(admin.body));
}

async function login(port, publicDevice) {
  const token = await request(port, 'GET', '/api/csrf-token');
  assert.equal(token.status, 200);
  const res = await request(port, 'POST', '/auth/login', {
    body: { login: ADMIN.email, password: PASSWORD, publicDevice },
    cookie: token.cookie,
    csrf: token.body.token,
  });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.body)}`);
  return { ...res, csrfCookie: token.cookie };
}

function sessionCookieFlags(res) {
  assert.ok(res.sessionSetCookie, 'login must issue connect.sid');
  return res.sessionSetCookie.toLowerCase();
}

async function observe(env) {
  const server = await startEmbedded(env);
  try {
    await ensureAdmin(server.port);

    const persistent = await login(server.port, false);
    const persistentFlags = sessionCookieFlags(persistent);
    assert.match(persistentFlags, /(?:max-age|expires)=/, 'persistent login must set Max-Age or Expires');
    assert.equal(persistent.body.id, 1);
    assert.equal(persistent.body.username, ADMIN.username);
    assert.equal(persistent.body.email, ADMIN.email);
    assert.equal(persistent.body.isAdmin, true);
    assert.equal(typeof persistent.body.balance, 'number');
    assert.equal(typeof persistent.body.refund_balance, 'number');
    assert.deepEqual(Object.keys(persistent.body).sort(), [
      'avatar', 'balance', 'email', 'id', 'isAdmin', 'refund_balance', 'username',
    ]);

    const me = await request(server.port, 'GET', '/auth/me', { cookie: persistent.cookie });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.id, persistent.body.id);
    assert.equal(me.body.username, persistent.body.username);
    assert.equal(typeof me.body.balance, 'number');
    assert.equal(me.body.needsPasswordSetup, false);

    const status = await request(server.port, 'GET', '/auth/status', { cookie: persistent.cookie });
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.authMode, 'passport');
    assert.ok(status.body.providers && typeof status.body.providers === 'object');
    for (const id of ['password', 'feishu', 'passport', 'github', 'claude', 'discord', 'microsoft']) {
      assert.ok(status.body.providers[id], `missing provider ${id}`);
    }
    assert.equal(status.body.providers.password.enabled, true);
    assert.equal(status.body.providers.password.signup, 'invite');

    const publicDevice = await login(server.port, true);
    const publicFlags = sessionCookieFlags(publicDevice);
    assert.doesNotMatch(publicFlags, /(?:max-age|expires)=/, 'public-device login must not set Max-Age or Expires');
    const publicMe = await request(server.port, 'GET', '/auth/me', { cookie: publicDevice.cookie });
    assert.equal(publicMe.status, 200, JSON.stringify(publicMe.body));
    assert.equal(publicMe.body.username, ADMIN.username);

    return {
      loginStatus: persistent.status,
      persistentFlags: /max-age=/.test(persistentFlags) ? 'max-age' : 'expires',
      publicDevicePersistent: /(?:max-age|expires)=/.test(publicFlags),
      sessionKeys: Object.keys(persistent.body).sort(),
      meStatus: me.status,
      statusAuthMode: status.body.authMode,
      providerIds: Object.keys(status.body.providers).sort(),
      passwordSignup: status.body.providers.password.signup,
    };
  } finally {
    await server.stop();
  }
}

(async () => {
  const cluster = createIsolatedPostgres('account-server-launch');
  const connection = cluster.connection;
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_DB_HOST: connection.host,
    CR_DB_PORT: String(connection.port),
    CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user,
    CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'account-server-launch-isolated-session-secret',
    CR_RUNTIME: 'server',
    CR_EDITION: 'team',
    NODE_ENV: 'test',
  };
  try {
    const first = await observe(env);
    const second = await observe(env);
    assert.deepEqual(second, first, 'both boots must report consistent login and session state');
    console.log(`PASS account server launch: two isolated boots, OOBE admin, persistent/public-device cookies, /auth/me and /auth/status consistent ${JSON.stringify(first)}`);
  } finally {
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
