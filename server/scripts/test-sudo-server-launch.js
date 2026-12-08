'use strict';

// Boot the real server entry twice against an isolated PostgreSQL cluster, then
// log in and compare an authenticated endpoint plus the sudo-status endpoint.
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'launch-test-password';

function request(port, method, route, { body, cookie, headers = {} } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: route, method,
      headers: {
        ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        resolve({
          status: res.statusCode,
          body: data,
          cookie: res.headers['set-cookie']?.map(item => item.split(';')[0]).join('; '),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => req.destroy(new Error('server launch HTTP timeout')));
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

async function seedUser(pool) {
  const hash = await bcrypt.hash(PASSWORD, 4);
  await pool.query(
    `INSERT INTO users (username, email, password_hash, balance, is_admin)
     VALUES ('launch-user', 'launch@example.test', $1, 10, FALSE)
     ON CONFLICT (username) DO NOTHING`,
    [hash]
  );
}

async function observe(env, connection) {
  const server = await startEmbedded(env);
  try {
    const pool = new Pool({ ...connection, max: 2 });
    try { await seedUser(pool); } finally { await pool.end(); }
    const csrf = await request(server.port, 'GET', '/api/csrf-token');
    assert.equal(csrf.status, 200, JSON.stringify(csrf.body));
    const login = await request(server.port, 'POST', '/auth/login', {
      body: { login: 'launch@example.test', password: PASSWORD },
      cookie: csrf.cookie,
      headers: { 'X-CSRF-Token': csrf.body.token },
    });
    assert.equal(login.status, 200, `login failed: ${JSON.stringify(login.body)}\n${server.errors()}`);
    assert(login.cookie, 'login must issue a session cookie');
    const connectors = await request(server.port, 'GET', '/api/connectors', { cookie: login.cookie });
    assert.equal(connectors.status, 200, JSON.stringify(connectors.body));
    assert(Array.isArray(connectors.body), 'connector list must be an array');
    const sudo = await request(server.port, 'GET', '/api/security/sudo', { cookie: login.cookie });
    assert.equal(sudo.status, 200, JSON.stringify(sudo.body));
    assert.equal(sudo.body.sudo.active, false);
    return {
      loginStatus: login.status,
      connectorCount: connectors.body.length,
      sudoActive: sudo.body.sudo.active,
      sudoKeys: Object.keys(sudo.body.sudo).sort(),
    };
  } finally {
    await server.stop();
  }
}

(async () => {
  const cluster = createIsolatedPostgres('server-launch');
  const connection = cluster.connection;
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_DB_HOST: connection.host,
    CR_DB_PORT: String(connection.port),
    CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user,
    CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'server-launch-isolated-session-secret',
    CR_RUNTIME: 'server',
    CR_EDITION: 'team',
    NODE_ENV: 'test',
  };
  try {
    const first = await observe(env, connection);
    const second = await observe(env, connection);
    assert.deepEqual(second, first, 'both boots must report consistent authenticated state');
    console.log(`server launch: two isolated boots, login, /api/connectors and /api/security/sudo consistent ${JSON.stringify(first)} passed`);
  } finally {
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
