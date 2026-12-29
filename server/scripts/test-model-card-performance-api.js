'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { refreshModelPerformanceSnapshots } = require('../utils/model-performance-store');

const ADMIN = { username: 'perf-admin', email: 'perf-admin@example.test', password: 'perf-password' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function request(port, method, route, { body, headers = {} } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers: {
      ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
      ...headers,
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        const setCookie = res.headers['set-cookie'] || [];
        resolve({ status: res.statusCode, body: data, cookie: setCookie.map(value => value.split(';')[0]).join('; ') });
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
      .then(handle => { process.stdout.write('READY ' + handle.address().port + '\\n');
        process.stdin.once('data', async () => { await server.stopServer(); process.exit(0); }); })
      .catch(error => { console.error(error); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script], { cwd: process.cwd(), env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk.toString(); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`boot timeout\n${errors}`)), 180000);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/READY (\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve({
        port: Number(match[1]),
        async stop() {
          child.stdin.write('stop\n');
          await new Promise(done => child.once('exit', done));
        },
      });
    });
    child.once('exit', code => {
      if (code !== 0) { clearTimeout(timer); reject(new Error(`exited ${code}\n${errors}`)); }
    });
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
  let cookie = status.cookie;
  const token = await csrf(port, cookie);
  cookie = token.cookie;
  const headers = { Cookie: cookie, 'X-CSRF-Token': token.token };
  assert.equal((await request(port, 'POST', '/api/setup/edition', { body: { edition: 'team' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/mode', { body: { mode: 'passport' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/admin', { body: { username: ADMIN.username, email: ADMIN.email, password: ADMIN.password }, headers })).status, 200);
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

test('隔离服务：模型库接口读取性能快照、排序筛选、独立重算和功能开关', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'model-card-api');
  const connection = cluster.connection;
  const upstream = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    let body = {};
    try { body = JSON.parse(text); } catch (_) {}
    if (body.model === 'm-fail-up') {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = payload => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    for (let i = 0; i < 12; i += 1) {
      send({ id: 'chatcmpl-perf', object: 'chat.completion.chunk', created: 1, model: 'm-ok-up',
        choices: [{ index: 0, delta: { ...(i === 0 ? { role: 'assistant' } : {}), content: 'abcdefghij' }, finish_reason: null }] });
      await sleep(25);
    }
    send({ id: 'chatcmpl-perf', object: 'chat.completion.chunk', created: 1, model: 'm-ok-up',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    send({ id: 'chatcmpl-perf', object: 'chat.completion.chunk', created: 1, model: 'm-ok-up',
      choices: [], usage: { prompt_tokens: 10, completion_tokens: 120, total_tokens: 130 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const deadProbe = http.createServer();
  await new Promise(resolve => deadProbe.listen(0, '127.0.0.1', resolve));
  const deadOrigin = `http://127.0.0.1:${deadProbe.address().port}`;
  await new Promise(resolve => deadProbe.close(resolve));
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_DB_HOST: connection.host,
    CR_DB_PORT: String(connection.port),
    CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user,
    CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'model-card-api-isolated-secret',
    CR_RUNTIME: 'server',
    CR_EDITION: 'team',
    NODE_ENV: 'test',
    CR_PROVIDER_PRIVATE_ORIGINS: `${upstreamOrigin},${deadOrigin}`,
    CRW_MASTER_KEY: 'model-card-api-master-key',
  };
  const server = await startEmbedded(env);
  const pool = cluster.track(new Pool({ ...connection, max: 3 }));
  try {
    const port = server.port;
    await setupAdmin(port);
    const auth = await login(port);
    await pool.query('UPDATE users SET balance = 100000 WHERE email = $1', [ADMIN.email]);
    const admin = (await pool.query('SELECT id, team_id FROM users WHERE email = $1', [ADMIN.email])).rows[0];
    await pool.query("INSERT INTO providers (id,name,base_url,api_key,format,enabled) VALUES ('p1','Provider One','http://127.0.0.1:1','secret','openai',TRUE)");
    const models = [
      ['m1', 'Alpha Ok'], ['m2', 'Beta Small'], ['m3', 'Gamma No Data'], ['m4', 'Delta Slow'],
    ];
    for (const [id, name] of models) {
      await pool.query(`INSERT INTO models (id,name,provider,enabled,upstream_model_id,context_window,model_kind,output_kind)
        VALUES ($1,$2,'p1',TRUE,$1,32000,'chat','chat')`, [id, name]);
      await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,$2,TRUE)', [admin.team_id, id]);
    }
    await pool.query(`INSERT INTO model_test_results (model_id, ok, latency_ms, tokens_per_second, total_tokens, tested_at)
      VALUES ('m1', TRUE, 9999, 1, 16, NOW()), ('m3', TRUE, 7777, 2, 16, NOW())`);

    await pool.query(`INSERT INTO providers (id,name,base_url,api_key,format,enabled) VALUES
      ('p-fail','Failover First',$1,'secret','openai',TRUE), ('p-ok','Failover Second',$2,'secret','openai',TRUE)`,
    [deadOrigin, upstreamOrigin]);
    for (const [id, name, provider, upstreamModel] of [
      ['m-fail', 'Failover First', 'p-fail', 'm-fail-up'],
      ['m-ok', 'Failover Second', 'p-ok', 'm-ok-up'],
    ]) {
      await pool.query(`INSERT INTO models (id,name,provider,enabled,upstream_model_id,context_window,model_kind,output_kind)
        VALUES ($1,$2,$3,TRUE,$4,32000,'chat','chat')`, [id, name, provider, upstreamModel]);
      await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,$2,TRUE)', [admin.team_id, id]);
    }
    const keyRes = await request(port, 'POST', '/api/user/api-keys', {
      body: { name: 'Performance Stream Key' },
      headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
    });
    assert.equal(keyRes.status, 200, JSON.stringify(keyRes.body));
    await pool.query(`INSERT INTO api_key_models (api_key_id, model_id, enabled, sort_order) VALUES
      ($1,'m-fail',TRUE,0), ($1,'m-ok',TRUE,1)`, [keyRes.body.id]);
    await pool.query("UPDATE api_keys SET current_model_id='m-fail' WHERE id=$1", [keyRes.body.id]);
    await pool.query(`INSERT INTO model_test_results (model_id,ok,latency_ms,tokens_per_second,total_tokens,tested_at)
      VALUES ('m-ok',TRUE,888,8,16,NOW())`);
    const streamed = await request(port, 'POST', '/v1/chat/completions', {
      body: { model: 'm-fail', stream: true, messages: [{ role: 'user', content: 'performance stream' }] },
      headers: { Authorization: `Bearer ${keyRes.body.key}` },
    });
    assert.equal(streamed.status, 200, JSON.stringify(streamed.body).slice(0, 1000));
    let liveRows = [];
    for (let i = 0; i < 50; i += 1) {
      liveRows = (await pool.query(`SELECT id, model_id, provider_id, request_type, is_stream, completion_tokens,
        ttft_ms, generation_ms, e2e_ms, performance_eligible, decode_eligible, decode_ms, decode_tokens,
        decode_exclusion, first_text_ms, flow_ms, metric_schema_version
        FROM usage_records WHERE model_id IN ('m-fail','m-ok') ORDER BY id`)).rows;
      if (liveRows.length) break;
      await sleep(100);
    }
    assert.equal(liveRows.length, 1, 'failover produces one usage row for the final request');
    assert.equal(liveRows[0].model_id, 'm-ok');
    assert.equal(liveRows[0].provider_id, 'p-ok');
    assert.equal(liveRows[0].is_stream, true);
    assert.equal(liveRows[0].completion_tokens, 120);
    assert.equal(liveRows[0].performance_eligible, true);
    assert.equal(liveRows[0].decode_eligible, true);
    assert.equal(liveRows[0].decode_tokens, 120);
    assert.ok(liveRows[0].decode_ms >= 100, JSON.stringify(liveRows[0]));
    assert.ok(liveRows[0].first_text_ms > 0);
    assert.ok(liveRows[0].flow_ms > 0);
    assert.equal(liveRows[0].metric_schema_version, 1);
    const testAfterLive = (await pool.query("SELECT latency_ms, tokens_per_second FROM model_test_results WHERE model_id='m-ok'")).rows[0];
    assert.equal(testAfterLive.latency_ms, 888);
    assert.equal(Number(testAfterLive.tokens_per_second), 8);

    const now = new Date();
    const row = (model, idx, ttft, total, decodeMs, decodeTokens, eligible) => {
      const created = new Date(now.getTime() - (idx + 1) * 60000);
      return pool.query(`INSERT INTO usage_records
        (user_id, model_id, provider_id, request_type, is_stream, completion_tokens, ttft_ms, generation_ms, e2e_ms,
         error_message, performance_eligible, decode_ms, decode_tokens, decode_eligible, decode_exclusion,
         first_text_ms, first_reasoning_ms, flow_ms, metric_schema_version, created_at)
        VALUES ($1,$2,'p1','chat',TRUE,$3,$4,$5,$6,NULL,TRUE,$7,$8,$9,$10,$4,NULL,$11,1,$12)`,
      [admin.id, model, decodeTokens || 100, ttft, total - ttft, total, decodeMs, decodeTokens, eligible,
        eligible ? null : 'held_flow', eligible ? Math.max(decodeMs * 0.8, 1) : 1, created]);
    };
    for (let i = 0; i < 5; i += 1) await row('m1', i, 100 + i * 100, 1100 + i * 100, 1000, 100 + i * 100, true);
    for (let i = 0; i < 5; i += 1) await row('m4', i, 500 + i * 100, 1600 + i * 100, 1000, 200 + i * 50, true);
    for (let i = 0; i < 3; i += 1) await row('m2', i, 50 + i * 50, 900 + i * 50, 800, 200, true);
    await refreshModelPerformanceSnapshots(pool, { now });

    const api = async sort => {
      const res = await request(port, 'GET', `/api/user/model-library/search?page=1&limit=30&sort=${encodeURIComponent(sort)}`, {
        headers: { Cookie: auth.cookie },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.models;
    };
    const ordered = await api('performance_ttft_asc');
    const knownIds = new Set(['m1', 'm2', 'm3', 'm4']);
    assert.deepEqual(ordered.filter(model => knownIds.has(model.model_id)).map(model => model.model_id), ['m1', 'm4', 'm2', 'm3']);
    const m1 = ordered.find(model => model.model_id === 'm1');
    const m2 = ordered.find(model => model.model_id === 'm2');
    const m3 = ordered.find(model => model.model_id === 'm3');
    assert.equal(m1.performance.state, 'ok');
    assert.deepEqual(m1.performance.ttft_ms, { p50: 300, n: 5 });
    assert.deepEqual(m1.performance.total_ms, { p50: 1300, n: 5 });
    assert.equal(m1.performance.output_tps.p50, 300);
    assert.equal(m1.performance.output_tps.n, 5);
    assert.equal(m1.performance.window_hours, 24);
    assert.equal(m1.performance.source, 'gateway_stream');
    assert.equal(m2.performance.state, 'insufficient');
    assert.equal(m2.performance.ttft_ms.p50, null);
    assert.equal(m2.performance.ttft_ms.n, 3);
    assert.equal(m3.performance.state, 'no_data', 'stale test value does not create performance data');
    assert.equal(m3.performance.ttft_ms.n, 0);
    assert.notEqual(m1.test_latency_ms, m1.performance.ttft_ms.p50);

    const insufficient = await request(port, 'GET', '/api/user/model-library/search?page=1&limit=30&performance=insufficient', {
      headers: { Cookie: auth.cookie },
    });
    assert.equal(insufficient.status, 200);
    assert.ok(insufficient.body.models.some(model => model.model_id === 'm2'));
    assert.ok(insufficient.body.models.every(model => !model.model_id.startsWith('m') || model.performance.state === 'insufficient'));
    const combined = await request(port, 'GET', '/api/user/model-library/search?page=1&limit=30&test=pass&performance=no_data', {
      headers: { Cookie: auth.cookie },
    });
    assert.equal(combined.status, 200);
    assert.ok(combined.body.models.some(model => model.model_id === 'm3'));
    assert.ok(!combined.body.models.some(model => model.model_id === 'm2'));

    const recomputed = (await pool.query(`
      SELECT model_id, COUNT(*)::int AS n,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms) AS ttft,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY e2e_ms) AS total
      FROM usage_records
      WHERE model_id = 'm1' AND performance_eligible IS TRUE
        AND created_at >= $1 AND created_at < $2
      GROUP BY model_id
    `, [new Date(now.getTime() - 24 * 3600_000), now])).rows[0];
    assert.equal(m1.performance.ttft_ms.n, recomputed.n);
    assert.equal(m1.performance.ttft_ms.p50, Math.round(Number(recomputed.ttft)));
    assert.equal(m1.performance.total_ms.p50, Math.round(Number(recomputed.total)));

    await pool.query(`INSERT INTO user_model_library_starred_models (user_id,team_id,provider_id,model_id)
      VALUES ($1,$2,'p1','m1')`, [admin.id, admin.team_id]);
    const library = await request(port, 'GET', '/api/user/model-library', { headers: { Cookie: auth.cookie } });
    assert.equal(library.status, 200);
    const starred = library.body.starred_models.find(model => model.model_id === 'm1');
    assert.equal(starred.performance.state, 'ok');
    assert.equal(starred.performance.ttft_ms.p50, 300);

    await pool.query("INSERT INTO settings (key,value) VALUES ('model_card_metrics_v2','false'::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value");
    const legacy = await api('test_latency_asc');
    assert.equal(legacy.find(model => model.model_id === 'm1').performance, undefined);
    assert.equal(legacy.find(model => model.model_id === 'm1').test_latency_ms, 9999);
    await pool.query("UPDATE settings SET value='true'::jsonb WHERE key='model_card_metrics_v2'");
    const enabled = await api('performance_tps_desc');
    assert.equal(enabled.find(model => model.model_id === 'm1').performance.state, 'ok');
    await sleep(20);
  } finally {
    await server.stop();
    await new Promise(resolve => upstream.close(resolve));
  }
});
