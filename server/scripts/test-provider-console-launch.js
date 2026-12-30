'use strict';

// Real server/index.js boot twice against one isolated PostgreSQL cluster:
// /auth/me.providerManager, admin/non-admin provider API permissions and CSRF.
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'launch-provider-password';
const ADMIN = { username: 'launch-admin', email: 'launch-admin@example.test' };
const NORMAL = { username: 'launch-normal', email: 'launch-normal@example.test' };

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
          headers: res.headers,
          body: data,
          setCookie,
          cookie: setCookie.map(item => item.split(';')[0]).join('; '),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => req.destroy(new Error('provider console launch HTTP timeout')));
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
  const token = await request(port, 'GET', '/api/csrf-token', { cookie });
  assert.equal(token.status, 200);
  cookie = `${cookie}; ${token.cookie}`.replace(/^;\s*/, '');
  for (const [route, body] of [
    ['/api/setup/edition', { edition: 'team' }],
    ['/api/setup/mode', { mode: 'passport' }],
    ['/api/setup/admin', { ...ADMIN, password: PASSWORD }],
  ]) {
    const res = await request(port, 'POST', route, { body, cookie, csrf: token.body.token });
    assert.equal(res.status, 200, `${route}: ${JSON.stringify(res.body)}`);
  }
}

async function login(port, account) {
  const token = await request(port, 'GET', '/api/csrf-token');
  assert.equal(token.status, 200);
  const res = await request(port, 'POST', '/auth/login', {
    body: { login: account.email, password: PASSWORD },
    cookie: token.cookie,
    csrf: token.body.token,
  });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.body)}`);
  const sessionCookie = res.cookie;
  const sessionToken = await request(port, 'GET', '/api/csrf-token', { cookie: sessionCookie });
  assert.equal(sessionToken.status, 200);
  return { ...res, csrfCookie: res.cookie, csrfToken: sessionToken.body.token };
}

async function ensureNormalUser(connection) {
  const pool = new Pool({ ...connection, max: 1 });
  try {
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [NORMAL.email]);
    if (existing.rows.length) return;
    const admin = await pool.query('SELECT password_hash FROM users WHERE email = $1', [ADMIN.email]);
    assert(admin.rows.length === 1);
    await pool.query(
      'INSERT INTO users (username, email, password_hash, is_admin, balance) VALUES ($1, $2, $3, FALSE, 10)',
      [NORMAL.username, NORMAL.email, admin.rows[0].password_hash]
    );
  } finally {
    await pool.end();
  }
}

async function observe(env, connection) {
  const server = await startEmbedded(env);
  try {
    await ensureAdmin(server.port);
    await ensureNormalUser(connection);

    const adminLogin = await login(server.port, ADMIN);
    const adminMe = await request(server.port, 'GET', '/auth/me', { cookie: adminLogin.cookie });
    assert.equal(adminMe.status, 200, JSON.stringify(adminMe.body));
    assert.equal(adminMe.body.isAdmin, true);
    assert.equal(adminMe.body.providerManager, true, 'team admin must be providerManager');

    const adminList = await request(server.port, 'GET', '/api/admin/providers?page=1&limit=10', { cookie: adminLogin.cookie });
    assert.equal(adminList.status, 200, JSON.stringify(adminList.body));
    assert(Array.isArray(adminList.body.items || adminList.body));

    const created = await request(server.port, 'POST', '/api/admin/providers', {
      cookie: adminLogin.cookie,
      csrf: adminLogin.csrfToken,
      body: { name: 'Launch Provider', base_url: 'https://launch.example.test/v1', format: 'openai', enabled: true },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const providerId = created.body.id;
    assert(providerId);
    const detail = await request(server.port, 'GET', `/api/admin/providers/${encodeURIComponent(providerId)}`, { cookie: adminLogin.cookie });
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.headers['cache-control'], 'no-store');
    assert.equal(detail.body.name, 'Launch Provider');

    const missingCsrf = await request(server.port, 'POST', '/api/admin/providers', {
      cookie: adminLogin.cookie,
      body: { name: 'No CSRF', base_url: 'https://csrf.example.test/v1', format: 'openai' },
    });
    assert.equal(missingCsrf.status, 403, 'write without CSRF token must be rejected');

    const normalLogin = await login(server.port, NORMAL);
    const normalMe = await request(server.port, 'GET', '/auth/me', { cookie: normalLogin.cookie });
    assert.equal(normalMe.status, 200, JSON.stringify(normalMe.body));
    assert.equal(normalMe.body.isAdmin, false);
    assert.equal(normalMe.body.providerManager, false, 'team normal user must not be providerManager');
    const normalRead = await request(server.port, 'GET', '/api/admin/providers?page=1&limit=10', { cookie: normalLogin.cookie });
    assert.equal(normalRead.status, 403, 'normal user must not list system providers');
    const normalWrite = await request(server.port, 'POST', '/api/admin/providers', {
      cookie: normalLogin.cookie,
      csrf: normalLogin.csrfToken,
      body: { name: 'Forbidden', base_url: 'https://forbidden.example.test/v1', format: 'openai' },
    });
    assert.equal(normalWrite.status, 403, 'normal user must not create system providers');

    return {
      adminProviderManager: adminMe.body.providerManager,
      normalProviderManager: normalMe.body.providerManager,
      adminListStatus: adminList.status,
      createdStatus: created.status,
      detailCacheControl: detail.headers['cache-control'],
      missingCsrfStatus: missingCsrf.status,
      normalReadStatus: normalRead.status,
      normalWriteStatus: normalWrite.status,
    };
  } finally {
    await server.stop();
  }
}

(async () => {
  const cluster = createIsolatedPostgres('provider-console-launch');
  const connection = cluster.connection;
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_DB_HOST: connection.host,
    CR_DB_PORT: String(connection.port),
    CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user,
    CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'provider-console-launch-isolated-session-secret',
    CR_RUNTIME: 'server',
    CR_EDITION: 'team',
    NODE_ENV: 'test',
  };
  try {
    const first = await observe(env, connection);
    const second = await observe(env, connection);
    assert.deepEqual(second, first, 'two boots must produce consistent provider permission results');
    console.log(`PASS provider console launch: two isolated boots, providerManager, admin write, no-store detail, CSRF, normal 403 ${JSON.stringify(first)}`);
  } finally {
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
