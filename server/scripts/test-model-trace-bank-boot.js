'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { loadBundledMetadata, sha256 } = require('../utils/model-trace-core');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const ADMIN = { username: 'bank-admin', email: 'bank-admin@example.test', password: 'bank-admin-password' };

function request(port, method, route, { body, cookie, csrf, headers = {} } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: route, method,
      headers: {
        ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        const setCookie = res.headers['set-cookie'] || [];
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: data,
          raw,
          cookie: setCookie.map(item => item.split(';')[0]).join('; '),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error(`HTTP timeout ${method} ${route}`)));
    req.end(payload);
  });
}

function startEmbedded(env) {
  const script = `
    process.env.CR_SKIP_AUTOSTART = '1';
    const server = require('./server/index.js');
    server.startServer({ port: 0, host: '127.0.0.1', backgroundTasks: true, plugins: false, store: false })
      .then(handle => {
        process.stdout.write('READY ' + handle.address().port + '\\n');
        process.stdin.once('data', async () => { await server.stopServer(); process.exit(0); });
      })
      .catch(error => { console.error(error); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script], { cwd: PROJECT_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { errors += chunk.toString(); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`boot timeout\n${errors}\n${output}`)), 180000);
    const onData = () => {
      const match = output.match(/READY (\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve({
        port: Number(match[1]),
        logs: () => output + errors,
        async stop() {
          child.stdin.write('stop\n');
          await new Promise(done => child.once('exit', done));
        },
      });
    };
    child.stdout.on('data', onData);
    child.once('exit', code => {
      if (code !== 0) { clearTimeout(timer); reject(new Error(`server exited ${code}\n${errors}\n${output}`)); }
    });
  });
}

async function csrf(port, cookie) {
  const res = await request(port, 'GET', '/api/csrf-token', { cookie });
  assert.equal(res.status, 200);
  return { token: res.body.token, cookie: [cookie, res.cookie].filter(Boolean).join('; ') };
}

async function setupAdmin(port) {
  const status = await request(port, 'GET', '/api/setup/status');
  if (!status.body.needsSetup && !status.body.needsEdition) return;
  let cookie = status.cookie;
  const token = await csrf(port, cookie);
  cookie = token.cookie;
  const headers = { Cookie: cookie, 'X-CSRF-Token': token.token };
  assert.equal((await request(port, 'POST', '/api/setup/edition', { body: { edition: 'team' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/mode', { body: { mode: 'passport' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/admin', { body: ADMIN, headers })).status, 200);
}

async function login(port) {
  const token = await csrf(port, '');
  const res = await request(port, 'POST', '/auth/login', {
    body: { login: ADMIN.email, password: ADMIN.password },
    headers: { Cookie: token.cookie, 'X-CSRF-Token': token.token },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const next = await csrf(port, res.cookie);
  return { cookie: next.cookie, csrf: next.token };
}

async function seedFixture(pool, admin) {
  const vendor = path.resolve(PROJECT_ROOT, 'public/vendor/modeltrace');
  const bankText = fs.readFileSync(path.join(vendor, 'data/unified_bank.json'), 'utf8');
  const bank = JSON.parse(bankText);
  const detector = fs.readFileSync(path.join(vendor, 'data/shared_detector.bin'));
  const metadata = await loadBundledMetadata();
  await pool.query(`INSERT INTO model_trace_banks
    (version, built_at, source, source_meta, bank_hash, detector_hash, algorithm_version, candidate_count, manifest, bank, bank_text, detector, status, is_active)
    VALUES ('fixture-boot-v1', $1, 'fixture', '{}'::jsonb, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, 'ready', FALSE)
    ON CONFLICT (version) DO NOTHING`,
  [bank.built_at, metadata.bank_hash, metadata.detector_hash, metadata.algorithm_version, bank.models.length,
    JSON.stringify(metadata), JSON.stringify(bank), bankText, detector]);
  await pool.query("INSERT INTO providers (id, name, base_url, format, api_key, key_mode, enabled) VALUES ('boot-p','Boot Provider','https://example.com','openai','boot-secret','fixed',TRUE) ON CONFLICT (id) DO NOTHING");
  await pool.query("INSERT INTO models (id, name, upstream_model_id, model_multiplier, provider, enabled) VALUES ('boot-m','Boot Model','boot-model',1,'boot-p',TRUE) ON CONFLICT (id) DO NOTHING");
  await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,$2,TRUE) ON CONFLICT DO NOTHING', [admin.team_id, 'boot-m']);
  return { bank, detector, metadata };
}

async function observe(env, connection, { fixture, label }) {
  const server = await startEmbedded(env);
  const pool = new Pool({ ...connection, max: 3 });
  try {
    const port = server.port;
    await setupAdmin(port);
    const auth = await login(port);
    const admin = (await pool.query('SELECT id, team_id, is_admin FROM users WHERE email=$1', [ADMIN.email])).rows[0];
    assert.equal(admin.is_admin, true);
    await pool.query('UPDATE users SET balance=1000 WHERE id=$1', [admin.id]);
    if (label === 'first') await seedFixture(pool, admin);

    const bankRes = await request(port, 'GET', '/api/user/model-trace/bank', { cookie: auth.cookie });
    assert.equal(bankRes.status, 200, JSON.stringify(bankRes.body));
    const bankView = bankRes.body;
    assert.ok(bankView.asset_version);
    assert.equal(bankView.asset_base_url, `/api/user/model-trace/assets/${bankView.asset_version}`);
    assert.ok(bankView.candidate_count >= 83);
    assert.ok(Array.isArray(bankView.candidates));

    const assetPrefix = `/api/user/model-trace/assets/${bankView.asset_version}`;
    const metaRes = await request(port, 'GET', `${assetPrefix}/metadata.json`, { cookie: auth.cookie });
    assert.equal(metaRes.status, 200);
    assert.match(metaRes.headers['cache-control'] || '', /immutable/);
    const meta = JSON.parse(metaRes.raw.toString('utf8'));
    assert.equal(meta.bank_hash, bankView.bank_version);
    const bankAsset = await request(port, 'GET', `${assetPrefix}/data/unified_bank.json`, { cookie: auth.cookie });
    assert.equal(bankAsset.status, 200);
    assert.equal(sha256(bankAsset.raw), meta.bank_hash);
    const detectorAsset = await request(port, 'GET', `${assetPrefix}/data/shared_detector.bin`, { cookie: auth.cookie });
    assert.equal(detectorAsset.status, 200);
    assert.equal(sha256(detectorAsset.raw), meta.detector_hash);

    // 未登录 / 非管理员 / 缺少 CSRF 拒绝；管理员可查询、改配置、检查、激活历史版本。
    assert.equal((await request(port, 'GET', '/api/admin/model-trace/bank/status')).status, 401);
    await pool.query('UPDATE users SET is_admin=FALSE WHERE id=$1', [admin.id]);
    assert.equal((await request(port, 'GET', '/api/admin/model-trace/bank/status', { cookie: auth.cookie })).status, 403);
    await pool.query('UPDATE users SET is_admin=TRUE WHERE id=$1', [admin.id]);

    const statusRes = await request(port, 'GET', '/api/admin/model-trace/bank/status', { cookie: auth.cookie });
    assert.equal(statusRes.status, 200, JSON.stringify(statusRes.body));
    assert.equal(statusRes.body.active.version, bankView.asset_version);
    assert.ok(statusRes.body.bundled && statusRes.body.bundled.version === 'bundled');
    assert.ok(statusRes.body.versions.some(item => item.version === 'fixture-boot-v1'));

    assert.equal((await request(port, 'PUT', '/api/admin/model-trace/bank/config', {
      body: { enabled: false, intervalMinutes: 15 }, cookie: auth.cookie,
    })).status, 403);
    const configRes = await request(port, 'PUT', '/api/admin/model-trace/bank/config', {
      body: { enabled: false, intervalMinutes: 15 }, cookie: auth.cookie, csrf: auth.csrf,
    });
    assert.equal(configRes.status, 200, JSON.stringify(configRes.body));
    assert.equal(configRes.body.config.intervalMinutes, 15);
    assert.equal(configRes.body.config.enabled, false);

    assert.equal((await request(port, 'POST', '/api/admin/model-trace/bank/check', {
      body: {}, cookie: auth.cookie,
    })).status, 403);
    const checkRes = await request(port, 'POST', '/api/admin/model-trace/bank/check', {
      body: {}, cookie: auth.cookie, csrf: auth.csrf,
    });
    assert.equal(checkRes.status, 200, JSON.stringify(checkRes.body));
    assert.ok(checkRes.body.bank && checkRes.body.bank.active);
    const checkedStatus = await request(port, 'GET', '/api/admin/model-trace/bank/status', { cookie: auth.cookie });
    assert.ok(checkedStatus.body.status.lastCheckedAt);
    if (checkRes.body.ok === true) assert.ok(checkedStatus.body.status.lastNpmVersion);

    const activateFixture = await request(port, 'POST', '/api/admin/model-trace/bank/activate', {
      body: { version: 'fixture-boot-v1' }, cookie: auth.cookie, csrf: auth.csrf,
    });
    assert.equal(activateFixture.status, 200, JSON.stringify(activateFixture.body));
    assert.equal(activateFixture.body.bank.active.version, 'fixture-boot-v1');
    assert.equal((await request(port, 'POST', '/api/admin/model-trace/bank/activate', {
      body: { version: 'missing-version' }, cookie: auth.cookie, csrf: auth.csrf,
    })).status, 404);
    const activateBundled = await request(port, 'POST', '/api/admin/model-trace/bank/activate', {
      body: { version: 'bundled' }, cookie: auth.cookie, csrf: auth.csrf,
    });
    assert.equal(activateBundled.status, 200, JSON.stringify(activateBundled.body));
    assert.equal(activateBundled.body.bank.active.version, 'bundled');

    await new Promise(resolve => setTimeout(resolve, 400));
    const logs = (await pool.query("SELECT action, resource_type, description FROM operation_logs WHERE resource_type='model_trace_bank' ORDER BY id")).rows;
    assert.ok(logs.length >= 4, `expected audit logs, got ${JSON.stringify(logs)}`);
    assert.ok(logs.some(row => /配置/.test(row.description)));
    assert.ok(logs.some(row => /检查/.test(row.description)));
    assert.ok(logs.some(row => /激活/.test(row.description)));

    // 创建任务记录当前活动版本。
    const activeBank = (await request(port, 'GET', '/api/user/model-trace/bank', { cookie: auth.cookie })).body;
    const keyId = crypto.createHash('sha256').update('boot-secret').digest('hex').slice(0, 24);
    const createRes = await request(port, 'POST', '/api/user/model-trace/jobs', {
      body: { model_id: 'boot-m', key_id: keyId, idempotency_key: crypto.randomUUID() },
      cookie: auth.cookie, csrf: auth.csrf,
    });
    assert.equal(createRes.status, 202, JSON.stringify(createRes.body));
    assert.equal(createRes.body.job.version.asset_version, activeBank.asset_version);
    assert.equal(createRes.body.job.target.model_id, 'boot-m');
    const cancelRes = await request(port, 'POST', `/api/user/model-trace/jobs/${createRes.body.job.id}/cancel`, {
      body: {}, cookie: auth.cookie, csrf: auth.csrf,
    });
    assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body));

    return {
      assetVersion: bankView.asset_version,
      candidateCount: bankView.candidate_count,
      bankVersion: bankView.bank_version,
      config: configRes.body.config,
      checkOk: checkRes.body.ok === true,
      auditCount: logs.length,
      bootLogHasScheduler: /模型指纹库自动更新/.test(server.logs()),
    };
  } finally {
    await server.stop();
    await pool.end();
  }
}

async function main() {
  const cluster = createIsolatedPostgres('model-trace-bank-boot');
  const connection = cluster.connection;
  const tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-mt-boot-config-'));
  const configPath = path.join(tempConfigDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ runtime: 'server', app: { name: 'CrewRouter' } }));
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_CONFIG_PATH: configPath,
    CR_DB_HOST: connection.host,
    CR_DB_PORT: String(connection.port),
    CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user,
    CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'model-trace-bank-boot-isolated-secret',
    CR_RUNTIME: 'server',
    CR_EDITION: 'team',
    NODE_ENV: 'test',
    CR_MODEL_TRACE_BANK_AUTO_UPDATE: '0',
  };
  try {
    const first = await observe(env, connection, { label: 'first' });
    const second = await observe(env, connection, { label: 'second' });
    assert.equal(second.assetVersion, first.assetVersion);
    assert.equal(second.candidateCount, first.candidateCount);
    assert.equal(second.bankVersion, first.bankVersion);
    assert.equal(second.config.intervalMinutes, first.config.intervalMinutes);
    assert.equal(second.config.enabled, false);
    assert.ok(first.bootLogHasScheduler, 'boot starts fingerprint bank scheduler');
    console.log(`PASS model-trace-bank-boot: two isolated server boots consistent, bank/asset APIs, admin auth/CSRF/audit, config/check/rollback, job version snapshot ${JSON.stringify({ ...first, secondAssetVersion: second.assetVersion })}`);
  } finally {
    fs.rmSync(tempConfigDir, { recursive: true, force: true });
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
