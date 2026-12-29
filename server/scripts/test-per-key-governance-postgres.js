'use strict';

// 真实服务 + 隔离 PostgreSQL + 慢速 mock 上游：验证 per-key 限额、并发/排队、会话上限与跨周期恢复。
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'per-key-governance-password';
const ADMIN = { username: 'gov-admin', email: 'gov-admin@example.test' };

function request(port, method, route, { body, headers = {}, timeoutMs = 60000 } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const req = http.request({
      host: '127.0.0.1', port, path: route, method,
      headers: {
        ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...headers,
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
          status: res.statusCode, body: data, headers: res.headers, elapsedMs: Date.now() - startedAt,
          cookie: setCookie.map(item => item.split(';')[0]).join('; '),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timeout')));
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
        process.stdin.once('data', async () => { await server.stopServer(); process.exit(0); });
      })
      .catch(error => { console.error(error); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk.toString(); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server boot timeout\n${errors}`)), 180000);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/READY (\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve({
        child, port: Number(match[1]), logs: () => output, errors: () => errors,
        async stop() { child.stdin.write('stop\n'); await new Promise(r => child.once('exit', r)); },
      });
    });
    child.once('exit', code => { clearTimeout(timer); if (code !== 0) reject(new Error(`server exited ${code}\n${errors}`)); });
  });
}

async function csrf(port, cookie) {
  const res = await request(port, 'GET', '/api/csrf-token', { headers: cookie ? { Cookie: cookie } : {} });
  assert.equal(res.status, 200);
  return { token: res.body.token, cookie: [cookie, res.cookie].filter(Boolean).join('; ') };
}

async function setupAdmin(port) {
  const status = await request(port, 'GET', '/api/setup/status');
  if (!status.body.needsSetup && !status.body.needsEdition) return;
  let c = status.cookie;
  const t = await csrf(port, c);
  c = t.cookie;
  const headers = { Cookie: c, 'X-CSRF-Token': t.token };
  assert.equal((await request(port, 'POST', '/api/setup/edition', { body: { edition: 'team' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/mode', { body: { mode: 'passport' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/admin', { body: { ...ADMIN, password: PASSWORD }, headers })).status, 200);
}

async function login(port) {
  const t = await csrf(port, '');
  const res = await request(port, 'POST', '/auth/login', {
    body: { login: ADMIN.email, password: PASSWORD }, headers: { Cookie: t.cookie, 'X-CSRF-Token': t.token },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const c = await csrf(port, res.cookie);
  return { cookie: c.cookie, csrf: c.token };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const cluster = createIsolatedPostgres('per-key-governance');
  let slowHits = 0;
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch (_) {}
      const delay = parsed.model === 'slow-target' ? 650 : 0;
      if (delay) slowHits++;
      const send = () => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-gov', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'slow-target',
          choices: [{ index: 0, message: { role: 'assistant', content: 'gov-ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }));
      };
      if (delay) setTimeout(send, delay);
      else send();
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

  const connection = cluster.connection;
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_DB_HOST: connection.host, CR_DB_PORT: String(connection.port), CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user, CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'per-key-governance-isolated-secret', CR_RUNTIME: 'server', CR_EDITION: 'team',
    NODE_ENV: 'test', CR_PROVIDER_PRIVATE_ORIGINS: upstreamOrigin,
    CRW_MASTER_KEY: 'per-key-governance-master-key',
  };
  let server;
  let pool;
  try {
    server = await startEmbedded(env);
    const port = server.port;
    await setupAdmin(port);
    const auth = await login(port);
    const { Pool } = require('pg');
    pool = new Pool({ ...connection, max: 6 });
    const admin = (await pool.query('SELECT id, team_id FROM users WHERE email = $1', [ADMIN.email])).rows[0];
    await pool.query('UPDATE users SET balance = 100000 WHERE id = $1', [admin.id]);
    await pool.query("INSERT INTO settings (key, value) VALUES ('provider_private_origins', $1) ON CONFLICT (key) DO UPDATE SET value = $2",
      [JSON.stringify(upstreamOrigin), JSON.stringify(upstreamOrigin)]);
    await pool.query(`INSERT INTO providers (id, name, base_url, api_key, format, enabled) VALUES ('gov-p','Gov Provider',$1,'up-secret','openai',TRUE)`, [upstreamOrigin]);
    await pool.query(`INSERT INTO models (id,name,provider,enabled,upstream_model_id,model_kind,output_kind) VALUES
      ('gov-fast','Gov Fast','gov-p',TRUE,'fast-target','chat','chat'),
      ('gov-slow','Gov Slow','gov-p',TRUE,'slow-target','chat','chat')`);
    for (const modelId of ['gov-fast', 'gov-slow']) {
      await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,$2,TRUE) ON CONFLICT DO NOTHING', [admin.team_id, modelId]);
    }

    const createKey = async (name, models) => {
      const res = await request(port, 'POST', '/api/user/api-keys', {
        body: { name }, headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      for (let i = 0; i < models.length; i++) {
        await pool.query('INSERT INTO api_key_models (api_key_id, model_id, enabled, sort_order) VALUES ($1,$2,TRUE,$3)', [res.body.id, models[i], i]);
      }
      return res.body;
    };
    const putGov = (keyId, body) => request(port, 'PUT', `/api/user/api-keys/${keyId}/governance`, {
      body, headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
    });
    const chat = (key, model, extra = {}) => request(port, 'POST', '/v1/chat/completions', {
      body: { model, messages: [{ role: 'user', content: 'governance' }], stream: false },
      headers: { Authorization: `Bearer ${key.key}`, ...extra },
    });
    const governanceUsage = async keyId => {
      const res = await request(port, 'GET', `/api/user/api-keys/${keyId}/governance/usage`, { headers: { Cookie: auth.cookie } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.limits;
    };

    // 1) 请求数窗口限额 + 跨周期恢复 + 另一把 Key 不受影响
    const keyA = await createKey('Gov Key A', ['gov-fast']);
    const keyB = await createKey('Gov Key B', ['gov-fast']);
    assert.equal((await putGov(keyA.id, {
      maxConcurrency: 2, maxSessions: 2, sessionIdleTtlSeconds: 1800, noQueue: false,
      limits: [{ metric: 'requests', window: 'day', limitValue: 1 }],
    })).status, 200);
    assert.equal((await chat(keyA, 'gov-fast')).status, 200);
    const limited = await chat(keyA, 'gov-fast');
    assert.equal(limited.status, 429, JSON.stringify(limited.body));
    assert.equal(limited.body.error?.code, 'per_key_limit_exceeded');
    assert(Number(limited.headers['retry-after']) > 0, 'Retry-After must be positive');
    const resetSeconds = Number(limited.headers['x-ratelimit-reset']);
    assert(Number.isFinite(resetSeconds) && resetSeconds > Math.floor(Date.now() / 1000), 'reset time in future');
    assert.equal((await chat(keyB, 'gov-fast')).status, 200, 'same user other key unaffected');
    await sleep(120);
    let limitsA = await governanceUsage(keyA.id);
    assert.equal(limitsA[0].used, 1);
    assert.equal(limitsA[0].remaining, 0);
    assert(limitsA[0].resetAt, 'usage exposes reset time');
    // 模拟进入下一个日窗口：历史周期用量不再计入当前周期
    const limitIdA = limitsA[0].id;
    await pool.query("UPDATE api_key_limit_usage SET period_key = '1999-01-01' WHERE limit_id = $1", [limitIdA]);
    assert.equal((await chat(keyA, 'gov-fast')).status, 200, 'limit recovers in a new period');
    await sleep(150);
    limitsA = await governanceUsage(keyA.id);
    assert.equal(limitsA[0].used, 1, 'new period usage starts at 1');

    // 2) token / cost 限额结算与进度读取
    const keyF = await createKey('Gov Key F', ['gov-fast']);
    assert.equal((await putGov(keyF.id, {
      limits: [
        { metric: 'tokens', window: 'day', limitValue: 1000 },
        { metric: 'cost', window: 'month', limitValue: 1 },
      ],
    })).status, 200);
    assert.equal((await chat(keyF, 'gov-fast')).status, 200);
    await sleep(150);
    const limitsF = await governanceUsage(keyF.id);
    const tokenLimit = limitsF.find(item => item.metric === 'tokens');
    const costLimit = limitsF.find(item => item.metric === 'cost');
    assert(tokenLimit.used >= 16, `token usage settled, got ${tokenLimit.used}`);
    assert(costLimit.used > 0, `cost usage settled, got ${costLimit.used}`);
    assert(tokenLimit.resetAt && costLimit.resetAt);

    // 3) noQueue：满并发立即拒绝；请求结束后释放槽位
    const keyC = await createKey('Gov Key C', ['gov-slow']);
    assert.equal((await putGov(keyC.id, { maxConcurrency: 1, noQueue: true, limits: [] })).status, 200);
    const firstSlow = chat(keyC, 'gov-slow');
    await sleep(180);
    const rejected = await chat(keyC, 'gov-slow');
    assert.equal(rejected.status, 429, JSON.stringify(rejected.body));
    assert(rejected.headers['retry-after'], 'concurrency reject carries Retry-After');
    assert.equal(rejected.body.error?.code, 'per_key_limit_exceeded');
    const firstResult = await firstSlow;
    assert.equal(firstResult.status, 200, JSON.stringify(firstResult.body));
    assert(firstResult.elapsedMs >= 500, 'slow request was held open');
    assert.equal((await chat(keyC, 'gov-slow')).status, 200, 'slot released after request completion');

    // 4) 客户端断开连接后立即释放并发槽位
    const abortReq = http.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keyC.key}` },
    }, res => { res.resume(); });
    abortReq.on('error', () => {});
    abortReq.end(JSON.stringify({ model: 'gov-slow', messages: [{ role: 'user', content: 'abort me' }] }));
    await sleep(200);
    abortReq.destroy();
    await sleep(200);
    const afterAbort = await chat(keyC, 'gov-slow');
    assert.equal(afterAbort.status, 200, 'slot released after client disconnect');

    // 5) 允许排队：第二个请求等待第一个释放后成功，并记录 queued_ms
    const keyD = await createKey('Gov Key D', ['gov-slow']);
    assert.equal((await putGov(keyD.id, { maxConcurrency: 1, noQueue: false, limits: [] })).status, 200);
    const slowStart = Date.now();
    const holder = chat(keyD, 'gov-slow');
    await sleep(150);
    const waiter = chat(keyD, 'gov-slow');
    const [held, queued] = await Promise.all([holder, waiter]);
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    assert(queued.elapsedMs >= 400, `queued request waited (${queued.elapsedMs}ms)`);
    assert(queued.elapsedMs > held.elapsedMs, 'queued request finished after slot holder');
    await sleep(250);
    const queuedUsage = await pool.query(
      `SELECT queued_ms FROM usage_records WHERE api_key_id = $1 ORDER BY id DESC LIMIT 1`, [keyD.id]);
    assert(Number(queuedUsage.rows[0]?.queued_ms || 0) > 100, `queued_ms recorded: ${queuedUsage.rows[0]?.queued_ms}`);

    // 6) 最大活跃会话：新会话拒绝，同会话继续
    const keyE = await createKey('Gov Key E', ['gov-fast']);
    assert.equal((await putGov(keyE.id, { maxSessions: 1, sessionIdleTtlSeconds: 1800, limits: [] })).status, 200);
    const withSession = id => chat(keyE, 'gov-fast', { 'x-session-id': id });
    assert.equal((await withSession('gov-sess-1')).status, 200);
    assert.equal((await withSession('gov-sess-1')).status, 200, 'existing session allowed');
    const sessionDenied = await withSession('gov-sess-2');
    assert.equal(sessionDenied.status, 429, JSON.stringify(sessionDenied.body));
    assert.equal(sessionDenied.body.error?.code, 'key_session_limit_exceeded');
    assert(sessionDenied.headers['retry-after'], 'session rejection carries Retry-After');
    assert.equal((await withSession('gov-sess-1')).status, 200, 'existing session still allowed after reject');

    // 7) 配置与列表读取
    const govConfig = await request(port, 'GET', `/api/user/api-keys/${keyC.id}/governance`, { headers: { Cookie: auth.cookie } });
    assert.equal(govConfig.status, 200);
    assert.equal(govConfig.body.maxConcurrency, 1);
    assert.equal(govConfig.body.noQueue, true);
    const list = await request(port, 'GET', '/api/user/api-keys', { headers: { Cookie: auth.cookie } });
    assert.equal(list.status, 200);
    const listedC = (Array.isArray(list.body) ? list.body : []).find(item => item.id === keyC.id);
    assert(listedC, 'key C listed');
    assert.equal(Number(listedC.max_concurrency), 1);
    assert.equal(listedC.no_queue, true);

    // 8) 校验异常输入
    assert.equal((await putGov(keyA.id, { maxConcurrency: -1 })).status, 400);
    assert.equal((await putGov(keyA.id, { limits: [{ metric: 'bad', window: 'day', limitValue: 1 }] })).status, 400);
    assert.equal((await putGov(keyA.id, { limits: [{ metric: 'tokens', window: 'year', limitValue: 1 }] })).status, 400);

    console.log('PASS per-key governance: independent limits, 429 Retry-After/reset, cross-period recovery, token/cost settlement, noQueue immediate reject, queue wait, disconnect release, active session cap, config/usage API');
  } catch (error) {
    if (server) console.error('SERVER LOG', server.errors().slice(-4000));
    throw error;
  } finally {
    upstream.closeAllConnections?.();
    await new Promise(resolve => upstream.close(resolve));
    if (pool) await pool.end().catch(() => {});
    if (server) await server.stop().catch(() => {});
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
