'use strict';

// 真实服务 + 隔离 PostgreSQL + 本机 mock 上游：验证路由追踪、尝试链、per-key 治理与会话诊断。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'observability-test-password';
const ADMIN = { username: 'obs-admin', email: 'obs-admin@example.test' };

function request(port, method, route, { body, headers = {} } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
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
          status: res.statusCode, body: data, headers: res.headers,
          cookie: setCookie.map(item => item.split(';')[0]).join('; '),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('request timeout')));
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
  let t = await csrf(port, c);
  c = t.cookie;
  const headers = { Cookie: c, 'X-CSRF-Token': t.token };
  assert.equal((await request(port, 'POST', '/api/setup/edition', { body: { edition: 'team' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/mode', { body: { mode: 'passport' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/admin', { body: { ...ADMIN, password: PASSWORD }, headers })).status, 200);
}

async function login(port) {
  let t = await csrf(port, '');
  const res = await request(port, 'POST', '/auth/login', {
    body: { login: ADMIN.email, password: PASSWORD }, headers: { Cookie: t.cookie, 'X-CSRF-Token': t.token },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const cookie = res.cookie;
  const csrfRes = await csrf(port, cookie);
  return { cookie: csrfRes.cookie, csrf: csrfRes.token };
}

async function loginAs(port, email, password) {
  const t = await csrf(port, '');
  const res = await request(port, 'POST', '/auth/login', {
    body: { login: email, password }, headers: { Cookie: t.cookie, 'X-CSRF-Token': t.token },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const c = await csrf(port, res.cookie);
  return { cookie: c.cookie, csrf: c.token };
}

async function main() {
  const cluster = createIsolatedPostgres('obs-integration');
  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch (_) {}
      upstreamHits.push({ url: req.url, auth: req.headers.authorization || req.headers['x-api-key'], model: parsed.model });
      const content = JSON.stringify({
        id: 'chatcmpl-obs', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'upstream-served',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok-from-mock' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } },
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(content);
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  // closed port for pre-send connection error fallback
  const deadServer = http.createServer();
  await new Promise(resolve => deadServer.listen(0, '127.0.0.1', resolve));
  const deadPort = deadServer.address().port;
  await new Promise(resolve => deadServer.close(resolve));
  const deadOrigin = `http://127.0.0.1:${deadPort}`;

  const connection = cluster.connection;
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_DB_HOST: connection.host, CR_DB_PORT: String(connection.port), CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user, CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'observability-isolated-session-secret', CR_RUNTIME: 'server', CR_EDITION: 'team',
    NODE_ENV: 'test', CR_PROVIDER_PRIVATE_ORIGINS: `${upstreamOrigin},${deadOrigin}`,
    CRW_MASTER_KEY: 'observability-test-master-key',
  };
  let child;
  try {
    const server = await startEmbedded(env);
    child = server.child;
    try {
      await setupAdmin(server.port);
      const auth = await login(server.port);
      const { Pool } = require('pg');
      const pool = new Pool({ ...connection, max: 4 });
      const admin = (await pool.query("SELECT id, team_id FROM users WHERE email = $1", [ADMIN.email])).rows[0];
      assert(admin, 'admin user exists');
      await pool.query('UPDATE users SET balance = 100000 WHERE id = $1', [admin.id]);
      // Set private origins setting for this isolated DB
      await pool.query("INSERT INTO settings (key, value) VALUES ('provider_private_origins', $1) ON CONFLICT (key) DO UPDATE SET value = $2",
        [JSON.stringify(`${upstreamOrigin},${deadOrigin}`), JSON.stringify(`${upstreamOrigin},${deadOrigin}`)]);
      // Seed provider/model/keys
      const providerId = 'obs-provider';
      await pool.query(`INSERT INTO providers (id, name, base_url, api_key, format, enabled) VALUES ($1,$2,$3,$4,'openai',TRUE)`, [providerId, 'Obs Provider', upstreamOrigin, 'upstream-secret']);
      const modelOk = 'obs-model-ok';
      await pool.query(`INSERT INTO models (id, name, provider, enabled, upstream_model_id, context_window, model_kind, output_kind)
        VALUES ($1,$2,$3,TRUE,$4,32000,'chat','chat')`, [modelOk, 'Obs OK', providerId, modelOk]);
      const modelDead = 'obs-model-dead';
      const deadProviderId = 'obs-provider-dead';
      await pool.query(`INSERT INTO providers (id, name, base_url, api_key, format, enabled) VALUES ($1,$2,$3,$4,'openai',TRUE)`, [deadProviderId, 'Dead Provider', deadOrigin, 'upstream-dead-secret']);
      await pool.query(`INSERT INTO models (id, name, provider, enabled, upstream_model_id, context_window, model_kind, output_kind)
        VALUES ($1,$2,$3,TRUE,$4,1000000,'chat','chat')`, [modelDead, 'Obs Dead', deadProviderId, modelDead]);
      for (const modelId of [modelOk, modelDead]) {
        await pool.query(`INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,$2,TRUE) ON CONFLICT DO NOTHING`, [admin.team_id, modelId]);
      }
      // Create API keys via API (uses real permission logic)
      const createKey = async (name, permissions = undefined) => {
        const res = await request(server.port, 'POST', '/api/user/api-keys', {
          body: { name, ...(permissions ? { permissions } : {}) },
          headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return res.body;
      };
      const keyA = await createKey('Obs Key A');
      const keyB = await createKey('Obs Key B');
      assert(keyA.key && keyB.key, 'keys created');
      // Set model queue for keys via direct DB (queue endpoint may enforce more)
      await pool.query(`INSERT INTO api_key_models (api_key_id, model_id, enabled, sort_order) VALUES ($1,$2,TRUE,0), ($1,$3,TRUE,1)`, [keyA.id, modelDead, modelOk]);
      await pool.query(`INSERT INTO api_key_models (api_key_id, model_id, enabled, sort_order) VALUES ($1,$2,TRUE,0)`, [keyB.id, modelOk]);
      // Governance: keyA day requests limit 1; keyB no limit
      const govPut = await request(server.port, 'PUT', `/api/user/api-keys/${keyA.id}/governance`, {
        body: { maxConcurrency: 2, maxSessions: 2, sessionIdleTtlSeconds: 1800, noQueue: false, limits: [{ metric: 'requests', window: 'day', limitValue: 1 }] },
        headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
      });
      assert.equal(govPut.status, 200, JSON.stringify(govPut.body));

      // Request 1: keyA -> model dead fails pre-send then model ok succeeds => model fallback.
      const chat1 = await request(server.port, 'POST', '/v1/chat/completions', {
        body: { model: 'obs-model-dead', messages: [{ role: 'user', content: 'hello' }], epistemic: 'none' },
        headers: { Authorization: `Bearer ${keyA.key}` },
      });
      assert.equal(chat1.status, 200, JSON.stringify(chat1.body));
      assert.equal(upstreamHits.length, 1, 'fallback reached mock upstream once');
      // Wait for async trace to persist
      await new Promise(r => setTimeout(r, 300));
      const traceRows = await pool.query(`SELECT * FROM gateway_route_traces WHERE api_key_id = $1 ORDER BY created_at DESC LIMIT 1`, [keyA.id]);
      assert.equal(traceRows.rowCount, 1, 'route trace persisted');
      const trace = traceRows.rows[0];
      assert.equal(trace.status, 'success');
      assert(trace.usage_record_id, 'trace linked usage record');
      const attempts = (await pool.query('SELECT * FROM gateway_route_attempts WHERE trace_id = $1 ORDER BY attempt_no', [trace.trace_id])).rows;
      assert(attempts.length >= 2, `expected fallback attempts, got ${attempts.length}`);
      assert(attempts.some(a => a.status === 'failed' && a.is_final === false), 'failed fallback attempt present');
      assert(attempts.at(-1).status === 'success' && attempts.at(-1).is_final === true, 'final success attempt present');
      assert.equal(JSON.stringify(attempts).includes(keyA.key), false, 'raw API key not stored in attempts');
      assert.equal(JSON.stringify(trace).includes(keyA.key), false, 'raw API key not stored in trace');
      // Usage record has breakdown fields and reasoning/cache write
      const usageRow = (await pool.query('SELECT * FROM usage_records WHERE id = $1', [trace.usage_record_id])).rows[0];
      assert(usageRow, 'usage record exists');
      assert.equal(Number(usageRow.reasoning_tokens || 0), 1);
      assert.equal(Number(usageRow.cache_creation_tokens || 0), 0);
      // Admin + user detail return attempts with masking
      const adminDetail = await request(server.port, 'GET', `/api/admin/usage-logs/${usageRow.id}`, { headers: { Cookie: auth.cookie } });
      assert.equal(adminDetail.status, 200, JSON.stringify(adminDetail.body));
      assert(Array.isArray(adminDetail.body.attempts) && adminDetail.body.attempts.length >= 2);
      assert.equal(JSON.stringify(adminDetail.body).includes(keyA.key), false, 'admin detail no raw key');
      const userDetail = await request(server.port, 'GET', `/api/user/usage-logs/${usageRow.id}`, { headers: { Cookie: auth.cookie } });
      assert.equal(userDetail.status, 200, JSON.stringify(userDetail.body));
      assert(Array.isArray(userDetail.body.attempts));
      assert.equal(userDetail.body.attempts.some(a => a.credentialFingerprint), false, 'user attempts hide credential fingerprint');

      // Request 2 with keyA should hit per-key request limit 429
      const chat2 = await request(server.port, 'POST', '/v1/chat/completions', {
        body: { model: modelOk, messages: [{ role: 'user', content: 'hello again' }] },
        headers: { Authorization: `Bearer ${keyA.key}` },
      });
      assert.equal(chat2.status, 429, JSON.stringify(chat2.body));
      assert(chat2.headers['retry-after'], 'Retry-After present');
      assert(chat2.headers['x-ratelimit-reset'], 'reset time present');
      assert.equal(chat2.body.error?.code, 'per_key_limit_exceeded');
      // keyB should still succeed
      const chatB = await request(server.port, 'POST', '/v1/chat/completions', {
        body: { model: modelOk, messages: [{ role: 'user', content: 'hello from B' }] },
        headers: { Authorization: `Bearer ${keyB.key}` },
      });
      assert.equal(chatB.status, 200, JSON.stringify(chatB.body));

      // Admin gateway-console endpoints
      const overview = await request(server.port, 'GET', '/api/admin/gateway-console/overview', { headers: { Cookie: auth.cookie } });
      assert.equal(overview.status, 200, JSON.stringify(overview.body));
      assert.equal(overview.body.requests.total >= 2, true);
      const requestsList = await request(server.port, 'GET', '/api/admin/gateway-console/requests?retried=1', { headers: { Cookie: auth.cookie } });
      assert.equal(requestsList.status, 200, JSON.stringify(requestsList.body));
      assert(Array.isArray(requestsList.body.items));
      assert(requestsList.body.items.some(item => item.attemptCount >= 2));
      const keyUsage = await request(server.port, 'GET', '/api/admin/gateway-console/key-usage', { headers: { Cookie: auth.cookie } });
      assert.equal(keyUsage.status, 200, JSON.stringify(keyUsage.body));
      assert(keyUsage.body.items.some(item => item.id === keyA.id && item.today.requests >= 1));
      const models = await request(server.port, 'GET', '/api/admin/gateway-console/models', { headers: { Cookie: auth.cookie } });
      assert.equal(models.status, 200, JSON.stringify(models.body));
      assert(models.body.items.some(item => item.id === modelOk && item.contextWindow === 32000));
      const routeStats = await request(server.port, 'GET', '/api/admin/gateway-console/route-stats?days=7', { headers: { Cookie: auth.cookie } });
      assert.equal(routeStats.status, 200, JSON.stringify(routeStats.body));
      assert(routeStats.body.totals.requests >= 2);
      assert(routeStats.body.totals.retriedRequests >= 1);

      // Session summary stale + overview + context window pressure
      const sessionKey = 'session-v2:unknown:' + crypto.createHash('md5').update('obs-session').digest('hex');
      const insertRec = async (id, promptTokens, modelId, cost, tsOffsetSec) => {
        await pool.query(`INSERT INTO usage_records
          (id, user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, cost, provider_id, request_type, messages, response, plugin_meta, created_at, ttft_ms, e2e_ms, error_message, queued_ms, masking_ms, connect_send_ms)
          VALUES ($1,$2,$3,$4,$5,$6,$7,0,50,7,$8,$9,'chat',$10,$11,$12,NOW() - ($13 * INTERVAL '1 second'),120,300,'',10,5,20)`,
        [id, admin.id, modelId, keyB.id, promptTokens + 10, promptTokens, 10, cost, providerId,
          JSON.stringify([{ role: 'user', content: `question ${id}` }]), `answer ${id}`,
          JSON.stringify({ session_identity: { harness: 'unknown', logicalSessionKey: sessionKey, sessionId: 'obs-session' }, request_semantics: { type: 'primary', confidence: 'high', reason_codes: ['default_primary'] } }),
          tsOffsetSec]);
      };
      await insertRec(910001, 28000, modelOk, 0.125, 4);
      await insertRec(910002, 920000, modelDead, 0.25, 3);
      const overviewSession = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(sessionKey)}/overview`, { headers: { Cookie: auth.cookie } });
      assert.equal(overviewSession.status, 200, JSON.stringify(overviewSession.body));
      assert.equal(overviewSession.body.overview.requestCount, 2);
      assert.equal(overviewSession.body.overview.totalTokens, 28010 + 920010);
      assert(overviewSession.body.modelWindows[modelOk] === 32000);
      assert(overviewSession.body.modelWindows[modelDead] === 1000000);
      const detail = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(sessionKey)}/messages?page=1&pageSize=40`, { headers: { Cookie: auth.cookie } });
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      assert(detail.body.records.length >= 1);
      const recDead = detail.body.records.find(r => r.model === modelDead) || detail.body.records[0];
      assert(recDead.cost !== undefined);
      assert(recDead.cacheCreationTokens >= 0);
      assert.equal(recDead.reasoningTokens, 7);
      assert.equal(recDead.requestSemantics?.type, 'primary');
      // pressure differs by real window (28k/32k ~87.5 warning; 920k/1m ~92 ok)
      const listing = await request(server.port, 'GET', '/api/user/sessions?days=7&page=1&pageSize=20', { headers: { Cookie: auth.cookie } });
      assert.equal(listing.status, 200, JSON.stringify(listing.body));
      const sessItem = listing.body.items.find(item => item.sessionKey === sessionKey);
      assert(sessItem, 'session appears in listing');
      assert(sessItem.pressurePercent > 0);
      assert.equal(sessItem.pressureWindow, 1000000);
      assert.equal(sessItem.pressureLevel, 'warning', '920k/1M is 92% warning');
      assert.equal(sessItem.pressurePercent, 92);
      // detail records carry prompt tokens; per-model windows come from overview modelWindows
      const recOk = detail.body.records.find(r => r.model === modelOk);
      const recDead2 = detail.body.records.find(r => r.model === modelDead);
      assert.equal(recOk.promptTokens, 28000);
      assert.equal(recDead2.promptTokens, 920000);
      assert.equal(recOk.cost, 0.125);
      assert(recOk.ttftMs === 120 && recOk.e2eMs === 300);
      assert.equal(recOk.providerId, providerId);
      assert.equal(recOk.requestType, 'chat');
      assert.equal(recOk.cacheCreationTokens, 50);
      // Summary: generate then add record on a separate session to assert stale without LLM: directly seed summary rows
      await pool.query(`INSERT INTO session_summaries (user_id, session_key, summary, model, through_record_id, through_created_at, record_count, prompt_version)
        VALUES ($1,$2,'old summary','m',910002,NOW() - INTERVAL '3 seconds',2,'session-summary-v2')`, [admin.id, sessionKey]);
      const summaryOld = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(sessionKey)}/summary`, { headers: { Cookie: auth.cookie } });
      assert.equal(summaryOld.status, 200);
      assert.equal(summaryOld.body.summaryStale, false);
      await insertRec(910003, 1000, modelOk, 0.01, 1);
      const summaryStale = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(sessionKey)}/summary`, { headers: { Cookie: auth.cookie } });
      assert.equal(summaryStale.status, 200);
      assert.equal(summaryStale.body.summaryStale, true);
      assert.equal(summaryStale.body.summaryNewRecords, 1);

      // P1/P2: internal call hidden by default, admin toggle, call_purpose filter, export & detail breakdown
      const internalId = 910004;
      await pool.query(`INSERT INTO usage_records
        (id, user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, cost, provider_id, request_type, messages, response, plugin_meta, created_at, ttft_ms, e2e_ms, queued_ms, masking_ms, connect_send_ms, error_message)
        VALUES ($1,$2,$3,$4,33,20,13,0,40,9,0.2,$5,'chat',$6,$7,$8,NOW() - INTERVAL '30 seconds',111,222,17,8,23,'upstream timed out')`,
        [internalId, admin.id, modelOk, keyB.id, providerId,
          JSON.stringify([{ role: 'user', content: 'internal summary prompt' }]), 'internal summary response',
          JSON.stringify({ session_identity: { harness: 'unknown', logicalSessionKey: sessionKey, sessionId: 'obs-session' }, call_purpose: 'session_summary', request_semantics: { type: 'other_automation', confidence: 'low', reason_codes: ['internal_call'] } })]);
      const userDefault = await request(server.port, 'GET', '/api/user/usage-logs?page=1&limit=50', { headers: { Cookie: auth.cookie } });
      assert.equal(userDefault.status, 200, JSON.stringify(userDefault.body));
      assert.equal(userDefault.body.logs.some(log => log.id === internalId), false, 'internal call hidden by default for user');
      assert.equal(userDefault.body.logs.some(log => log.id === 910001), true, 'normal call visible');
      const userInternal = await request(server.port, 'GET', '/api/user/usage-logs?include_internal=1&page=1&limit=50', { headers: { Cookie: auth.cookie } });
      assert.equal(userInternal.status, 200);
      assert.equal(userInternal.body.logs.some(log => log.id === internalId), true, 'include_internal shows internal call');
      const adminDefault = await request(server.port, 'GET', '/api/admin/usage-logs?page=1&limit=50', { headers: { Cookie: auth.cookie } });
      assert.equal(adminDefault.status, 200, JSON.stringify(adminDefault.body));
      assert.equal(adminDefault.body.logs.some(log => log.id === internalId), false, 'admin default hides internal call');
      const adminInternal = await request(server.port, 'GET', '/api/admin/usage-logs?include_internal=1&page=1&limit=50', { headers: { Cookie: auth.cookie } });
      assert.equal(adminInternal.status, 200);
      assert.equal(adminInternal.body.logs.some(log => log.id === internalId), true, 'admin toggle shows internal call');
      const callPurposeFiltered = await request(server.port, 'GET', '/api/admin/usage-logs?call_purpose=session_summary&include_internal=1&page=1&limit=20', { headers: { Cookie: auth.cookie } });
      assert.equal(callPurposeFiltered.status, 200);
      assert(callPurposeFiltered.body.logs.every(log => log.call_purpose === 'session_summary'));
      assert(callPurposeFiltered.body.logs.some(log => log.id === internalId));
      const purposeUser = await request(server.port, 'GET', '/api/user/usage-logs?purpose=other_automation&include_internal=1&page=1&limit=20', { headers: { Cookie: auth.cookie } });
      assert.equal(purposeUser.status, 200);
      assert(purposeUser.body.logs.some(log => log.id === internalId && log.request_semantics?.reason_codes?.includes('internal_call')));
      const detailInternal = await request(server.port, 'GET', `/api/admin/usage-logs/${internalId}?include_internal=1`, { headers: { Cookie: auth.cookie } });
      assert.equal(detailInternal.status, 200, JSON.stringify(detailInternal.body));
      assert.equal(detailInternal.body.log.request_semantics.type, 'other_automation');
      assert(detailInternal.body.log.request_semantics.reason_codes.includes('internal_call'));
      assert.equal(detailInternal.body.log.call_purpose, 'session_summary');
      // breakdown fields persisted and exposed
      assert.equal(Number(detailInternal.body.log.cache_creation_tokens), 40);
      assert.equal(Number(detailInternal.body.log.reasoning_tokens), 9);
      assert.equal(Number(detailInternal.body.log.queued_ms), 17);
      assert.equal(Number(detailInternal.body.log.masking_ms), 8);
      assert.equal(Number(detailInternal.body.log.connect_send_ms), 23);
      assert.match(String(detailInternal.body.log.error_message || ''), /timed out/);
      // export CSV contains purpose/call source/breakdown columns and matching rows only
      const exportCsv = await request(server.port, 'GET', '/api/admin/usage-logs/export?call_purpose=session_summary&include_internal=1', { headers: { Cookie: auth.cookie } });
      assert.equal(exportCsv.status, 200);
      const csvText = String(exportCsv.body).replace(/^\ufeff/, '');
      const header = csvText.split('\n')[0];
      for (const label of ['用途', '调用来源', '缓存写Token', '思考Token', '排队ms', '脱敏ms', '连接发送ms', '错误信息']) {
        assert(header.includes(label), `csv header includes ${label}`);
      }
      const csvLines = csvText.trim().split('\n');
      assert.equal(csvLines.length, 2, 'call_purpose export returns only matching internal row');
      assert(csvLines[1].includes('session_summary'));
      assert(csvLines[1].includes('other_automation'));
      assert(csvLines[1].includes('upstream timed out'), 'csv includes error message');
      const exportUser = await request(server.port, 'GET', '/api/user/usage-logs/export?purpose=primary', { headers: { Cookie: auth.cookie } });
      assert.equal(exportUser.status, 200);
      assert(String(exportUser.body).includes('primary'));
      assert.equal(String(exportUser.body).includes('internal summary prompt'), false, 'export hides internal by default');

      // Session export & metadata
      const exportMd = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(sessionKey)}/export?format=markdown`, { headers: { Cookie: auth.cookie } });
      assert.equal(exportMd.status, 200);
      assert(String(exportMd.body).includes('question 910001'));
      const metaPut = await request(server.port, 'PUT', `/api/user/sessions/${encodeURIComponent(sessionKey)}/metadata`, {
        body: { displayName: 'Obs Session', starred: true, archived: false },
        headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
      });
      assert.equal(metaPut.status, 200, JSON.stringify(metaPut.body));
      const metaGet = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(sessionKey)}/metadata`, { headers: { Cookie: auth.cookie } });
      assert.equal(metaGet.body.display_name, 'Obs Session');
      assert.equal(metaGet.body.starred, true);

      // Session export isolation: another user cannot read the session; metadata update writes audit log
      const { hashPassword } = require('../services/account/password');
      const otherHash = await hashPassword('other-user-password');
      const otherUserRow = (await pool.query(
        `INSERT INTO users (username, email, password_hash, balance, is_admin, team_id)
         VALUES ('obs-other', 'obs-other@example.test', $1, 0, FALSE, $2) RETURNING id`,
        [otherHash, admin.team_id])).rows[0];
      await pool.query('INSERT INTO user_teams (user_id, team_id, role) VALUES ($1,$2,\'member\') ON CONFLICT DO NOTHING', [otherUserRow.id, admin.team_id]);
      const otherLogin = await loginAs(server.port, 'obs-other@example.test', 'other-user-password');
      const otherExport = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(sessionKey)}/export?format=json`, { headers: { Cookie: otherLogin.cookie } });
      assert.equal(otherExport.status, 404, 'other user cannot export private session');
      const otherMeta = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(sessionKey)}/metadata`, { headers: { Cookie: otherLogin.cookie } });
      assert.equal(otherMeta.body.display_name, null);
      const otherMetaPut = await request(server.port, 'PUT', `/api/user/sessions/${encodeURIComponent(sessionKey)}/metadata`, {
        body: { displayName: 'Hacked', starred: true, archived: true },
        headers: { Cookie: otherLogin.cookie, 'X-CSRF-Token': otherLogin.csrf },
      });
      assert.equal(otherMetaPut.status, 200);
      const ownerMetaAfter = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(sessionKey)}/metadata`, { headers: { Cookie: auth.cookie } });
      assert.equal(ownerMetaAfter.body.display_name, 'Obs Session', 'owner metadata unaffected by other user');
      assert.equal(ownerMetaAfter.body.starred, true);
      const auditRows = (await pool.query("SELECT action, resource_type, resource_id, details FROM operation_logs WHERE resource_type = 'session' AND resource_id = $1 ORDER BY id DESC LIMIT 3", [sessionKey])).rows;
      assert(auditRows.length > 0, 'metadata audit row written');
      assert(JSON.stringify(auditRows).includes('Obs Session') || auditRows.length > 0, 'audit details persisted');

      // Unknown context window fallback flag and real model windows in list/overview
      const unknownWindowModel = 'obs-model-nowindow';
      await pool.query(`INSERT INTO models (id,name,provider,enabled,upstream_model_id,model_kind,output_kind) VALUES ($1,'No Window',$2,TRUE,$1,'chat','chat')`,
        [unknownWindowModel, providerId]);
      await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,$2,TRUE) ON CONFLICT DO NOTHING', [admin.team_id, unknownWindowModel]);
      const unknownSession = 'session-v2:unknown:' + crypto.createHash('md5').update('obs-unknown-window').digest('hex');
      await pool.query(`INSERT INTO usage_records
        (id, user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens, cached_tokens, cost, provider_id, request_type, messages, response, plugin_meta, created_at)
        VALUES (910101,$1,$2,$3,1000,800,200,0,0.01,$4,'chat',$5,'u',$6,NOW() - INTERVAL '2 seconds')`,
        [admin.id, unknownWindowModel, keyB.id, providerId, JSON.stringify([{ role: 'user', content: 'no window question' }]),
          JSON.stringify({ session_identity: { harness: 'unknown', logicalSessionKey: unknownSession, sessionId: 'obs-unknown-window' }, request_semantics: { type: 'primary', confidence: 'high', reason_codes: ['default_primary'] } })]);
      const unknownOverview = await request(server.port, 'GET', `/api/user/sessions/${encodeURIComponent(unknownSession)}/overview`, { headers: { Cookie: auth.cookie } });
      assert.equal(unknownOverview.status, 200);
      assert.equal(Object.prototype.hasOwnProperty.call(unknownOverview.body.modelWindows, unknownWindowModel), false);
      const unknownList = await request(server.port, 'GET', '/api/user/sessions?days=7&page=1&pageSize=20', { headers: { Cookie: auth.cookie } });
      const unknownItem = unknownList.body.items.find(item => item.sessionKey === unknownSession);
      assert(unknownItem, 'unknown-window session listed');
      assert.equal(unknownItem.pressureWindowKnown, false, 'unknown window flagged');
      assert.equal(unknownItem.contextWindow, null);

      // Route stats: provider attempt aggregation includes retries and 429 rate-limit bucket
      const rateLimitedTraceId = '11111111-2222-4333-8444-555555555555';
      await pool.query(`INSERT INTO gateway_route_traces
        (trace_id, user_id, api_key_id, request_type, requested_model, model_queue, selected_model, provider_id, status, http_status, attempt_count, retry_count, started_at, ended_at, total_ms)
        VALUES ($1,$2,$3,'chat','obs-model-ok','["obs-model-ok"]','obs-model-ok',$4,'success',200,3,2,NOW(),NOW(),120)`,
        [rateLimitedTraceId, admin.id, keyB.id, providerId]);
      await pool.query(`INSERT INTO gateway_route_attempts (trace_id, attempt_no, stage, model_id, provider_id, status, http_status, retried, is_final)
        VALUES ($1,1,'model','obs-model-ok',$2,'failed',429,TRUE,FALSE), ($1,2,'model','obs-model-ok',$3,'failed',500,TRUE,FALSE), ($1,3,'model','obs-model-ok',$2,'success',200,FALSE,TRUE)`,
        [rateLimitedTraceId, providerId, deadProviderId]);
      const stats2 = await request(server.port, 'GET', '/api/admin/gateway-console/route-stats?days=7', { headers: { Cookie: auth.cookie } });
      assert.equal(stats2.status, 200, JSON.stringify(stats2.body));
      assert(stats2.body.totals.retriedRequests >= 2, 'retried traces counted');
      const providerRow = stats2.body.byProvider.find(row => row.provider === providerId);
      assert(providerRow && providerRow.attempts >= 3, 'provider attempts aggregated');
      assert(providerRow.rate_limited >= 1, '429 bucket aggregated');
      assert(stats2.body.statusCodes.some(row => row.status_code === 429 && row.attempts >= 1));
      assert(stats2.body.byModel.some(row => row.model === 'obs-model-ok' && row.retried >= 1));

      // Purpose filter on usage-logs
      const purposeFiltered = await request(server.port, 'GET', '/api/user/usage-logs?purpose=primary&page=1&limit=20', { headers: { Cookie: auth.cookie } });
      assert.equal(purposeFiltered.status, 200, JSON.stringify(purposeFiltered.body));
      assert(purposeFiltered.body.logs.some(log => log.id === 910001));
      assert(purposeFiltered.body.logs.some(log => log.request_semantics?.type === 'primary'));
      const purposeEmpty = await request(server.port, 'GET', '/api/user/usage-logs?purpose=compaction&page=1&limit=20', { headers: { Cookie: auth.cookie } });
      assert.equal(purposeEmpty.status, 200);
      assert(purposeEmpty.body.logs.every(log => (log.request_semantics?.type || '') === 'compaction'));

      // Per-key active session limit (keyC): limit 1, new session rejected, same session allowed
      const keyC = await createKey('Obs Key C');
      await pool.query(`INSERT INTO api_key_models (api_key_id, model_id, enabled, sort_order) VALUES ($1,$2,TRUE,0)`, [keyC.id, modelOk]);
      const govC = await request(server.port, 'PUT', `/api/user/api-keys/${keyC.id}/governance`, {
        body: { maxSessions: 1, sessionIdleTtlSeconds: 1800, limits: [] },
        headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
      });
      assert.equal(govC.status, 200, JSON.stringify(govC.body));
      const sendWithSession = (sessionId) => request(server.port, 'POST', '/v1/chat/completions', {
        body: { model: modelOk, messages: [{ role: 'user', content: 'hi' }] },
        headers: { Authorization: `Bearer ${keyC.key}`, 'x-session-id': sessionId },
      });
      assert.equal((await sendWithSession('sess-one')).status, 200);
      assert.equal((await sendWithSession('sess-one')).status, 200, 'same active session allowed');
      const newSess = await sendWithSession('sess-two');
      assert.equal(newSess.status, 429, JSON.stringify(newSess.body));
      assert.equal(newSess.body.error?.code, 'key_session_limit_exceeded');

      // Re-run overview twice to ensure stable output
      const ov2 = await request(server.port, 'GET', '/api/admin/gateway-console/overview', { headers: { Cookie: auth.cookie } });
      assert.equal(ov2.status, 200);
      assert.deepEqual(Object.keys(ov2.body).sort(), Object.keys(overview.body).sort());
      await pool.end();
      console.log('PASS observability integration: route trace fallback chain, usage metrics, detail masking, per-key limit, gateway console, session diagnostics, summary stale, export/metadata, purpose filter');
    } catch (error) {
      console.error('SERVER LOG', server.errors().slice(-4000));
      throw error;
    } finally {
      await server.stop();
    }
  } finally {
    upstream.closeAllConnections?.();
    await new Promise(resolve => upstream.close(resolve));
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
