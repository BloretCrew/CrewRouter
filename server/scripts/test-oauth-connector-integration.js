'use strict';

// CR-5：一次设备授权打通模型与远程连接的端到端验证。
// 隔离 PostgreSQL + 真实主服务：设备码 → 无需选 Key 的 step-up 授权 →
// token api_key_id 为 null → 自助注册连接器 → WS hello 在线 → 撤销授权后断开并拒绝。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const speakeasy = require('speakeasy');
const { WebSocket } = require('ws');
const { createCluster } = require('./test-oauth-clients-postgres');
const { CliClient } = require('../../cli/lib/client');
const { loginPassword } = require('../../cli/lib/auth');
const { sha256Hex } = require('../utils/key-hash');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function until(fn, timeoutMs = 30000, label = 'condition') {
  const started = Date.now();
  while (true) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await sleep(100);
  }
}

function connectWs(url, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_request, response) => reject(Object.assign(new Error(`HTTP ${response.statusCode}`), { statusCode: response.statusCode })));
    ws.once('error', reject);
  });
}

function frameReader(ws) {
  const queue = [];
  const waiters = [];
  ws.on('message', raw => {
    const frame = JSON.parse(String(raw));
    const waiter = waiters.shift();
    if (waiter) waiter(frame); else queue.push(frame);
  });
  return {
    send(frame) { ws.send(JSON.stringify(frame)); },
    next(match = () => true, timeoutMs = 8000) {
      const index = queue.findIndex(match);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WebSocket frame timeout')), timeoutMs);
        const waiter = frame => {
          if (!match(frame)) { queue.push(frame); waiters.unshift(waiter); return; }
          clearTimeout(timer);
          resolve(frame);
        };
        waiters.push(waiter);
      });
    },
    response(id) { return this.next(frame => frame.type === 'response' && frame.id === id); },
  };
}

async function main() {
  const cluster = createCluster();
  const pool = new Pool(cluster.connection);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-oauth-connector-int-'));
  let service;
  let logs = '';
  let ws;
  try {
    const config = path.join(root, 'config.json');
    fs.writeFileSync(config, JSON.stringify({
      demo: false, runtime: 'server', edition: 'team',
      loginReport: { enabled: false }, statsReport: { enabled: false },
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(
      ([key]) => !/^(CR_|CRW_|CREWROUTER_|PG|DATABASE_URL$|ORIGIN$|RP_ID$|OAUTH_ISSUER$)/.test(key)
    ));
    Object.assign(env, {
      CR_SKIP_AUTOSTART: '1', CR_CONFIG_PATH: config, CR_EDITION: 'team',
      CR_DB_HOST: cluster.connection.host, CR_DB_PORT: String(cluster.connection.port),
      CR_DB_NAME: 'postgres', CR_DB_USER: 'postgres', CR_DB_PASSWORD: cluster.connection.password,
      CR_APP_PUBLIC_ORIGIN: base, CR_SESSION_SECRET: randomBytes(32).toString('hex'),
      CR_LOGIN_REPORT_ENABLED: 'false', CR_STATS_REPORT_ENABLED: 'false',
    });
    service = spawn(process.execPath, ['-e',
      `require('./server/index').startServer({port:${port},host:'127.0.0.1',backgroundTasks:false,plugins:false,store:false}).catch(error=>{console.error(error);process.exit(1)})`,
    ], { cwd: path.resolve(__dirname, '../..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    service.stdout.on('data', chunk => { logs += chunk; });
    service.stderr.on('data', chunk => { logs += chunk; });
    await until(async () => {
      if (service.exitCode !== null) throw new Error(`Server exited ${service.exitCode}\n${logs}`);
      try { return (await fetch(`${base}/api/version`)).ok; } catch { return false; }
    }, 60000, 'server startup');

    const setup = new CliClient({ baseUrl: base });
    await setup.post('/api/setup/edition', { edition: 'team' });
    await setup.post('/api/setup/mode', { mode: 'passport' });
    const password = randomBytes(20).toString('hex');
    const admin = await setup.post('/api/setup/admin', {
      username: 'oauth-admin', email: 'oauth-admin@example.test', password,
    });
    const username = 'blora-owner';
    const hash = await bcrypt.hash(password, 10);
    const owner = (await pool.query(
      `INSERT INTO users (username,password_hash,balance,team_id)
       SELECT $1,$2,25,team_id FROM users WHERE id=$3 RETURNING id`,
      [username, hash, admin.user.id]
    )).rows[0];
    await pool.query('INSERT INTO user_teams (user_id,team_id) SELECT id,team_id FROM users WHERE id=$1 AND team_id IS NOT NULL', [owner.id]);
    const keyValue = `cr-sk-oauth-${randomBytes(12).toString('hex')}`;
    const key = (await pool.query(
      `INSERT INTO api_keys (user_id,key_value,key_hash,name,enabled)
       VALUES ($1,$2,$3,'Work Key',TRUE) RETURNING id`,
      [owner.id, keyValue, sha256Hex(keyValue)]
    )).rows[0];

    const browser = new CliClient({ baseUrl: base });
    await loginPassword(browser, { login: username, password });
    const totpSecret = speakeasy.generateSecret({ length: 20 }).base32;
    await pool.query('UPDATE users SET two_factor_enabled=TRUE, totp_secret=$2 WHERE id=$1',
      [owner.id, JSON.stringify({ base32: totpSecret })]);

    // 设备码（四个 scope）：账户即使有启用中的 Key，授权页也不提供 Key 选择。
    const deviceResponse = await fetch(`${base}/oauth/device/code`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: 'blora-agent',
        scope: 'gateway:invoke console:read keys:manage connector:manage',
      }),
    });
    assert.equal(deviceResponse.status, 200);
    const device = await deviceResponse.json();
    const page = await browser.get(`/oauth/device?user_code=${encodeURIComponent(device.user_code)}`, { raw: true });
    assert.equal(page.statusCode, 200);
    assert.doesNotMatch(page.text, /name="api_key_id"|id="odApiKey"/);
    assert.doesNotMatch(page.text, /Work Key/);
    assert.match(page.text, /connector:manage/);
    assert.match(page.text, /本机远程连接/);

    const proof = await browser.post('/oauth/authorize/passkey', {
      user_code: device.user_code, verification_method: 'totp',
    });
    assert.ok(proof.challenge);
    const approval = await browser.post('/oauth/device/authorize', {
      user_code: device.user_code,
      decision: 'approve',
      challenge: proof.challenge,
      totp: speakeasy.totp({ secret: totpSecret, encoding: 'base32' }),
    });
    assert.equal(approval.approved, true);
    assert.equal((await pool.query('SELECT api_key_id FROM oauth_device_codes WHERE user_code = $1', [device.user_code])).rows[0].api_key_id, null);

    const tokenResponse = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: 'blora-agent',
        device_code: device.device_code,
      }),
    });
    assert.equal(tokenResponse.status, 200);
    const tokens = await tokenResponse.json();
    assert.match(tokens.access_token, /^crh_/);
    assert.match(tokens.refresh_token, /^crh_/);
    assert.equal(tokens.api_key_id, null);
    assert.equal(tokens.scope, 'gateway:invoke console:read keys:manage connector:manage');
    const storedTokenKeys = await pool.query(
      'SELECT kind, api_key_id FROM oauth_tokens WHERE token_hash = ANY($1::text[])',
      [[sha256Hex(tokens.access_token), sha256Hex(tokens.refresh_token)]]
    );
    assert.equal(storedTokenKeys.rowCount, 2);
    assert.ok(storedTokenKeys.rows.every(row => row.api_key_id === null));

    // 用访问令牌自助注册连接器。
    const enrollResponse = await fetch(`${base}/api/user/connectors/enroll`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Integration Workstation', platform: 'linux', version: '27.0.0' }),
    });
    assert.equal(enrollResponse.status, 201);
    const enrollment = await enrollResponse.json();
    assert.match(enrollment.connectorId, /^conn_[A-Za-z0-9_-]+$/);
    assert.match(enrollment.token, /^crc_[A-Za-z0-9_-]+$/);
    assert.equal(enrollment.wsUrl, `ws://127.0.0.1:${port}/api/connectors/ws`);
    assert.equal(enrollment.replacedConnectorId, null);

    ws = await connectWs(enrollment.wsUrl, enrollment.token);
    const io = frameReader(ws);
    io.send({ type: 'request', id: 'hello_int', method: 'hello', params: {
      protocolVersion: '1.0',
      connector: { id: enrollment.connectorId, name: 'Integration Workstation', version: '27.0.0' },
      capabilities: ['sessions.read', 'sessions.create', 'runs.status', 'events.history', 'runs.cancel_by_request'],
      limits: { maxPromptBytes: 262144, maxEventBatch: 200, heartbeatMs: 15000, requestTimeoutMs: 30000 },
    } });
    const helloResponse = await io.response('hello_int');
    assert.equal(helloResponse.ok, true);
    const listed = await fetch(`${base}/api/user/connectors`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    }).then(response => response.json());
    const entry = listed.find(item => item.id === enrollment.connectorId);
    assert.ok(entry, 'enrolled connector is listed');
    assert.equal(entry.source, 'oauth');
    assert.equal(entry.status, 'active');
    await until(async () => {
      const refreshed = await fetch(`${base}/api/user/connectors`, {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      }).then(response => response.json());
      return refreshed.find(item => item.id === enrollment.connectorId)?.online === true;
    }, 8000, 'connector online');

    // 模型网关接受同一 OAuth 令牌，并按账户级授权返回模型列表。
    const modelList = await fetch(`${base}/v1/models`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    assert.equal(modelList.status, 200);

    // 撤销单个连接器不影响模型令牌，也不影响其他连接器。
    const secondaryResponse = await fetch(`${base}/api/user/connectors/enroll`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Integration Secondary', platform: 'linux', version: '27.0.0' }),
    });
    assert.equal(secondaryResponse.status, 201);
    const secondary = await secondaryResponse.json();
    const secondaryRevoke = await fetch(`${base}/api/user/connectors/${secondary.connectorId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    assert.equal(secondaryRevoke.status, 200);
    assert.deepEqual(await secondaryRevoke.json(), { revoked: true });
    assert.equal((await fetch(`${base}/v1/models`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    })).status, 200, 'revoking one connector must not invalidate the model token');
    const afterSecondary = await fetch(`${base}/api/user/connectors`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    }).then(response => response.json());
    assert.equal(afterSecondary.find(item => item.id === enrollment.connectorId)?.status, 'active');
    assert.equal(afterSecondary.find(item => item.id === enrollment.connectorId)?.online, true);
    assert.equal(afterSecondary.find(item => item.id === secondary.connectorId)?.status, 'revoked');

    // 撤销 OAuth 授权：在线连接被断开、新升级被拒、访问令牌失效。
    const stored = (await pool.query(
      'SELECT authorization_id FROM oauth_tokens WHERE token_hash = $1',
      [sha256Hex(tokens.access_token)]
    )).rows[0];
    assert.ok(stored?.authorization_id, 'access token is bound to an authorization');
    const closed = new Promise(resolve => ws.once('close', () => resolve(true)));
    const revoked = await browser.post('/oauth/authorizations/revoke', { id: `app:${stored.authorization_id}` });
    assert.equal(revoked.ok, true);
    await Promise.race([closed, sleep(8000).then(() => { throw new Error('WebSocket not closed after revocation'); })]);
    assert.equal((await pool.query('SELECT status FROM agent_connectors WHERE id = $1', [enrollment.connectorId])).rows[0].status, 'revoked');
    await assert.rejects(connectWs(enrollment.wsUrl, enrollment.token), error => error.statusCode === 403);
    const identity = await fetch(`${base}/oauth/me`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    assert.equal(identity.status, 401);
    const failedEnroll = await fetch(`${base}/api/user/connectors/enroll`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Should fail' }),
    });
    assert.equal(failedEnroll.status, 401);

    console.log('OAuth connector integration: device login without key binding (api_key_id=null), gateway token, enroll, single-connector revoke, WS hello and authorization revocation passed.');
  } catch (error) {
    console.error(logs.replace(/crh_[A-Za-z0-9_-]+|crc_[A-Za-z0-9_-]+|[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}/g, '[redacted]'));
    throw error;
  } finally {
    try { ws?.close(); } catch (_) {}
    if (service && service.exitCode === null) {
      service.kill('SIGTERM');
      await Promise.race([new Promise(resolve => service.once('exit', resolve)), sleep(5000)]);
    }
    await pool.end().catch(() => {});
    cluster.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
