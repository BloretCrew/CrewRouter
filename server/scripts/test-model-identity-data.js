'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { ensureUsageModelIdentityColumns, MODEL_IDENTITY_COLUMNS } = require('../utils/usage-model-migration');
const filters = require('../utils/usage-logs-filter');
const { csvEscape } = require('../utils/csv');
const { sendUsageLogsExport } = require('../utils/usage-logs-export');
const { readUsageOverview } = require('../utils/usage-overview');
const { readUserUsageFilterOptions } = require('../utils/user-usage-filter-options');
const { REQUEST_SOURCES, sourceLabel } = require('../utils/request-source');
const { buildAdminMultiStatsResponse } = require('../utils/admin-multi-stats-response');
const { readAdminMultiStats } = require('../utils/admin-multi-stats-query');
const { ensureProviderUsageHistory, archiveProviderUsage, makeProviderUsageSourceSql } = require('../utils/provider-usage-history');
const { ensureUsageLogIndexes } = require('../utils/usage-log-indexes');
const { createModelIdentity, createModelIdentityStream } = require('../utils/model-identity');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const read = file => (file === 'routes/user.js' || file === 'routes/admin.js' || file === 'routes/sessions-view.js'
  ? require('./test-support/router-source').read(file)
  : fs.readFileSync(path.join(__dirname, '..', file), 'utf8'));
const logger = { info() {}, warn() {}, error() {}, stream() {} };
const row = { id: 7, user_id: 41, requested_model: '=client', resolved_model: 'route', response_model: 'upstream', tokens_used: 12, prompt_tokens: 8, completion_tokens: 4, cost: '0.125', created_at: new Date('2026-01-01T00:00:00Z') };
const TRACE_EVENT_SELECT = (() => {
  const traceSource = fs.readFileSync(path.join(__dirname, '../routes/user/trace-sessions.js'), 'utf8');
  const match = /const TRACE_EVENT_SELECT = `([\s\S]*?)`;/.exec(traceSource);
  if (!match) throw new Error('node:test fixture missing TRACE_EVENT_SELECT');
  return match[1];
})();

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert(start >= 0, name);
  const end = source.indexOf('\n}\n', start);
  return source.slice(start, end + 2);
}

function loadHandler(file, route, pool, dependencies = {}) {
  const source = read(file);
  const start = source.indexOf(`router.get('${route}',`);
  assert(start >= 0, route);
  const end = source.indexOf('\n});', start) + 4;
  let handler;
  const context = {
    router: { get(_route, ...handlers) { handler = handlers.at(-1); } },
    requireAuth() {}, requireAdmin() {}, pool, Logger: logger,
    ...filters,
    ...require('../utils/usage-request-source-sql'),
    csvEscape, sendUsageLogsExport,
    attachModelSeriesIconsInMemory: require('../utils/model-series').attachModelSeriesIconsInMemory,
    TRACE_EVENT_SELECT,
    attachTraceEventModels: (rows) => (rows || []).map(row => ({
      ...row,
      model: {
        id: row.resolved_model_id || row.model_id || '',
        model_id: row.resolved_model_id || row.model_id || '',
        name: row.model_name || row.model_id || '',
        alias: row.model_alias || '',
        upstream_model_id: row.model_upstream_id || row.model_id || '',
        series: row.model_series || '',
        model_series: row.model_series || '',
        icon_url: row.model_icon_url || '',
        series_icon_url: row.model_series_icon_url || '',
        provider_name: row.provider_name || '',
        provider_base_url: row.provider_base_url || ''
      }
    })),
    analyzeMessages: () => ({}),
    ...dependencies
  };
  vm.runInNewContext(source.slice(start, end), context);
  return handler;
}

function response() {
  return { statusCode: 200, headers: {}, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; }, send(data) { this.data = data; }, setHeader(key, value) { this.headers[key] = value; } };
}

async function testReads() {
  for (const file of ['routes/user.js', 'routes/admin.js']) {
    for (const route of ['/usage-logs', '/usage-logs/:id', '/usage-logs/export']) {
      const routeSource = read(file);
      const registration = routeSource.slice(routeSource.indexOf(`router.get('${route}',`)).split('async (req, res)')[0];
      assert(registration.includes('requireAuth'));
      if (file.includes('admin')) assert(registration.includes('requireAdmin'));
      const calls = [];
      const pool = { async query(sql, params) {
        calls.push({ sql, params });
        for (const field of MODEL_IDENTITY_COLUMNS) assert(sql.includes(`u.${field}`));
        if (file.includes('user')) {
          assert(sql.includes('u.user_id = $'));
          assert(params.includes(41));
        }
        return { rows: [route === '/usage-logs' ? { total: '1', ...row } : row] };
      } };
      const handler = loadHandler(file, route, pool);
      const res = response();
      await handler({ authUser: { id: 41 }, query: {}, params: { id: '7' } }, res);
      assert.strictEqual(res.statusCode, 200);
      if (route.endsWith('export')) {
        const lines = res.data.replace(/^\ufeff/, '').split('\n');
        assert(lines[0].endsWith('客户端请求模型,路由模型,上游响应模型'));
        assert(lines[1].endsWith("'=client,route,upstream"));
      } else {
        const actual = res.data.log || res.data.logs[0];
        for (const field of MODEL_IDENTITY_COLUMNS) assert.strictEqual(actual[field], row[field]);
        assert.strictEqual(actual.cost, row.cost);
        assert.strictEqual(actual.tokens_used, row.tokens_used);
      }
      if (route.endsWith(':id')) {
        const denied = loadHandler(file, route, { async query() { return { rows: [] }; } });
        const missing = response();
        await denied({ authUser: { id: 42 }, query: {}, params: { id: '7' } }, missing);
        assert.strictEqual(missing.statusCode, 404);
      }
    }
  }
  await testTraceReads();
}

async function testTraceReads() {
  for (const [route, format] of [
    ['/trace-sessions/:publicId', 'json'],
    ['/trace-sessions/:publicId/export', 'json'],
    ['/trace-sessions/:publicId/export', 'csv'],
  ]) {
    let count = 0;
    const pool = { async query(sql, params) {
      count++;
      if (count === 1) {
        assert(sql.includes('user_id = $2'));
        assert.deepStrictEqual(Array.from(params), ['trace', 41]);
        return { rows: [{ id: 2 }] };
      }
      assert(sql.includes('ur.user_id = $2'));
      assert.deepStrictEqual(Array.from(params), [2, 41]);
      return { rows: [row] };
    } };
    const handler = loadHandler('routes/user.js', route, pool);
    const res = response();
    await handler({ authUser: { id: 41 }, params: { publicId: 'trace' }, query: { format } }, res);
    assert.strictEqual(res.statusCode, 200);
    if (format === 'csv') {
      assert.strictEqual(res.headers['Content-Type'], 'text/csv; charset=utf-8');
      assert.match(res.data, /^\ufeffid,created_at,/);
      assert.ok(res.data.endsWith("'=client,route,upstream"));
    } else {
      assert.strictEqual(res.data.events[0].response_model, 'upstream');
    }
    const denied = loadHandler('routes/user.js', route, { async query() { return { rows: [] }; } });
    const missing = response();
    await denied({ authUser: { id: 42 }, params: { publicId: 'trace' }, query: {} }, missing);
    assert.strictEqual(missing.statusCode, 404);
  }
}

function testSessionMerging() {
  const source = read('routes/sessions-view.js');
  const context = {
    crypto: require('crypto'),
    parseMessagesToEvents: () => [{ type: 'text', role: 'user', text: 'same' }],
    truncStr: value => value,
    LIMIT_THINKING: 300,
    LIMIT_TEXT: 2000,
    MAX_EVENTS_PER_RECORD: 120,
  };
  vm.createContext(context);
  for (const name of ['cleanDisplayText', 'isSystemTextEvent', 'appendResponseEvents', 'matchCommonPrefix', 'isSameMessageEvents']) {
    vm.runInContext(functionSource(source, name), context);
  }
  vm.runInContext(functionSource(source, 'buildDetailRecords'), context);
  const records = context.buildDetailRecords([row, { ...row, id: 8, response_model: 'other' }]);
  assert.strictEqual(records.length, 1);
  assert.strictEqual(records[0].tokens, 24);
  assert.strictEqual(records[0].repeatCount, 2);
  assert.strictEqual(records[0].modelIdentities[1].response_model, 'other');
  assert.strictEqual(context.buildDetailRecords([{ id: 9 }])[0].response_model, null);
  assert(read('routes/sessions-view/detail-queries.js').includes('model_id, requested_model, resolved_model, response_model'));
}

async function testIndependentWrites() {
  const source = read('routes/playground.js');
  const calls = [];
  const context = {
    pool: {},
    Logger: logger,
    adjustBillingCost: async (_weightedTokens, pointsCost) => pointsCost,
    async recordUsageAndDeduct({ usageQuery, usageValues, pointsCost }) {
      calls.push({ sql: usageQuery, params: usageValues });
      return { pointsToDeduct: pointsCost };
    },
    ...require('../utils/media-redact'),
    clientMetaFromReq: () => ({ requestSource: 'unknown', userAgent: null }),
    ...require('../utils/request-metrics'),
    recordQuotaData() {},
    require: name => {
      if (name === '../plugins/hooks') return { applyStatsRecord: async () => ({}) };
      throw new Error(name);
    }
  };
  vm.createContext(context);
  vm.runInContext(`async ${functionSource(source, 'recordUsage')}`, context);
  const identity = createModelIdentity('client', 'route');
  const stream = createModelIdentityStream(identity);
  stream.push('data: {"model":"up');
  stream.push('stream"}\r\n\r\ndata: [DONE]\n\n');
  stream.finish();
  await context.recordUsage(
    41, 'local', 12, 12, 0, 0, 0.125,
    [], 'text', { promptTokens: 8, completionTokens: 4 },
    null, {}, 'stop', { body: {} }, identity.snapshot(), undefined
  );
  assert.strictEqual(calls.length, 1);
  const [call] = calls;
  for (const field of MODEL_IDENTITY_COLUMNS) assert(call.sql.includes(field));
  assert.deepStrictEqual(Array.from(call.params.slice(14, 17)), ['client', 'route', 'upstream']);
  assert.strictEqual(call.params[0], 41);
  assert.strictEqual(call.params[2], 12);
  const observeIndex = source.indexOf('modelIdentity.observe(data)');
  assert(observeIndex >= 0 && observeIndex < source.indexOf('let reply = data;'));
  assert(source.includes("createPlaygroundSseReader(playgroundPluginFormat ? 'plugin' : provider.format, modelIdentity,"));
  const agent = read('routes/agent.js');
  const mockAgentFetch = async () => ({ ok: true, json: async () => ({ model: 'original', usage: {} }) });
  const ctx = {
    createModelIdentity,
    loadProvider: async () => ({ format: 'anthropic' }), keyAttempts: () => ['key'],
    upstreamUrl: () => 'https://mock.invalid/messages', validateUrl: async url => ({ ok: true, url: new URL(url) }),
    systemPrompt: () => '', anthropicTools: () => [], toAnthropicMessages: value => value,
    quotaFetch: mockAgentFetch,
    fetch: mockAgentFetch,
    parseModelResponse: () => ({ model: 'rewritten' }), extractUsage: () => ({}), AbortSignal
  };
  vm.createContext(ctx);
  vm.runInContext(`async ${functionSource(agent, 'callManageModel')}`, ctx);
  const reply = await ctx.callManageModel({ id: 'local', upstream_model_id: 'route' }, []);
  assert.strictEqual(reply.identity.response_model, 'original');
  assert.strictEqual(reply.identity.resolved_model, 'route');
  assert.strictEqual(reply.identity.requested_model, null);
  const billingSource = read('utils/agent-billing.js');
  const billingWrites = [];
  let released = false;
  const billingClient = {
    async query(sql, params) {
      if (sql.includes('INSERT INTO usage_records')) {
        billingWrites.push({ sql, params });
        return { rows: [{ id: 71 }] };
      }
      if (sql.startsWith('SELECT')) return { rows: [{ team_id: null }] };
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql) || sql.startsWith('UPDATE usage_records')) return { rows: [] };
      throw new Error(`Unexpected billing fixture SQL: ${sql}`);
    },
    release() { released = true; }
  };
  const billingContext = {
    pool: { connect: async () => billingClient },
    calculateCost: () => ({ weightedTokens: 12, pointsCost: 0.125 }),
    clientMetaFromReq: context.clientMetaFromReq,
    logAgentError(error) { throw error; },
    require: name => {
      if (name === './quota-request-context') return { linkUsage: async () => {} };
      if (name === '../plugins/hooks') return { hasSubscribers: () => false, apply: async () => ({}), applyStatsRecord: async () => ({}) };
      if (name === './balance') return { deductPoints: async (_userId, _points, client) => {
        assert.strictEqual(client, billingClient);
        return { ok: true, pointsToDeduct: 0.125 };
      } };
      throw new Error(`Unexpected billing fixture dependency: ${name}`);
    }
  };
  vm.createContext(billingContext);
  vm.runInContext(functionSource(billingSource, 'loadPluginHooks'), billingContext);
  vm.runInContext(`async ${functionSource(billingSource, 'applyAgentBillingHooks')}`, billingContext);
  vm.runInContext(`async ${functionSource(billingSource, 'recordAgentUsage')}`, billingContext);
  await billingContext.recordAgentUsage({ userId: 41, modelConfig: { id: 'local' }, requestType: 'agent_manage', promptTokens: 8, completionTokens: 4, identity: identity.snapshot() });
  assert.strictEqual(billingWrites.length, 1);
  assert.deepStrictEqual(Array.from(billingWrites[0].params.slice(-3)), ['client', 'route', 'upstream']);
  assert.strictEqual(billingWrites[0].params[2], 12);
  assert.strictEqual(released, true);
  assert(agent.includes('identities.every(item => item?.response_model'));
}

async function testMigrationMock() {
  let fields = ['id'];
  let alters = 0;
  const client = { async query(sql) {
    if (sql.includes('current_setting')) return { rows: [{ lock_timeout: '15s', statement_timeout: '0' }] };
    if (sql.includes('pg_attribute')) return { rows: fields.map(column_name => ({ column_name })) };
    if (sql.startsWith('ALTER')) { alters++; fields = fields.concat(MODEL_IDENTITY_COLUMNS); }
    return { rows: [] };
  } };
  await ensureUsageModelIdentityColumns(client);
  await ensureUsageModelIdentityColumns(client);
  assert.strictEqual(alters, 1);
  assert(read('scripts/init-db.js').includes('await ensureUsageModelIdentityColumns(client)'));
  assert(require('./test-support/migration-source').source.includes("require('../../utils/usage-model-migration').ensureUsageModelIdentityColumns(client)"));
}

async function testIsolatedDatabase() {
  const { Client } = require('pg');
  const cluster = createIsolatedPostgres('model-identity');
  const client = new Client(cluster.connection);
  const blocker = new Client(cluster.connection);
  const schema = `identity_test_${process.pid}`;
  try {
    await client.connect();
    await blocker.connect();
    await cluster.assertIsolation(client);
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await blocker.query(`SET search_path TO ${schema}`);
    await client.query('CREATE TABLE users (id INTEGER PRIMARY KEY)');
    await client.query('CREATE TABLE models (id VARCHAR(100) PRIMARY KEY)');
    await client.query('CREATE TABLE api_keys (id INTEGER PRIMARY KEY)');
    const createTable = read('scripts/init-db.js').match(/CREATE TABLE IF NOT EXISTS usage_records \([\s\S]*?\n      \)/)[0];
    await client.query(createTable.replace('usage_records', 'fresh_usage_records'));
    await client.query('INSERT INTO fresh_usage_records DEFAULT VALUES');
    const fresh = (await client.query('SELECT * FROM fresh_usage_records')).rows[0];
    for (const field of MODEL_IDENTITY_COLUMNS) assert.strictEqual(fresh[field], null);
    await client.query('CREATE TABLE usage_records (id SERIAL PRIMARY KEY, tokens_used INTEGER, cost NUMERIC)');
    await client.query('INSERT INTO usage_records(tokens_used,cost) VALUES (12,0.125)');
    for (let i = 0; i < 2; i++) {
      await client.query('BEGIN');
      await ensureUsageModelIdentityColumns(client);
      await client.query('COMMIT');
    }
    const historical = (await client.query('SELECT * FROM usage_records')).rows[0];
    for (const field of MODEL_IDENTITY_COLUMNS) assert.strictEqual(historical[field], null);
    assert.strictEqual(historical.tokens_used, 12);
    assert.strictEqual(historical.cost, '0.125');
    const columns = await client.query("SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'usage_records' AND column_name = ANY($2)", [schema, MODEL_IDENTITY_COLUMNS]);
    assert.strictEqual(columns.rows.length, 3);
    for (const col of columns.rows) {
      assert.strictEqual(col.data_type, 'text');
      assert.strictEqual(col.is_nullable, 'YES');
      assert.strictEqual(col.column_default, null);
    }
    await client.query('BEGIN');
    await client.query('INSERT INTO usage_records(requested_model,resolved_model,response_model) VALUES ($1,$2,$3)', ['client', 'route', 'upstream']);
    await client.query('ROLLBACK');
    assert.strictEqual((await client.query('SELECT COUNT(*)::int AS n FROM usage_records')).rows[0].n, 1);
    await client.query('BEGIN');
    await client.query('INSERT INTO usage_records(tokens_used,cost,requested_model,resolved_model,response_model) VALUES ($1,$2,$3,$4,$5)', [12, '0.125', 'client', 'route', 'upstream']);
    await client.query('COMMIT');
    const saved = (await client.query('SELECT * FROM usage_records ORDER BY id DESC LIMIT 1')).rows[0];
    assert.strictEqual(saved.response_model, 'upstream');
    assert.strictEqual(saved.tokens_used, 12);
    assert.strictEqual(saved.cost, '0.125');
    await client.query('ALTER TABLE usage_records DROP COLUMN response_model');
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE usage_records IN ACCESS EXCLUSIVE MODE');
    await client.query('BEGIN');
    const start = Date.now();
    await assert.rejects(ensureUsageModelIdentityColumns(client), error => error.code === '55P03');
    assert(Date.now() - start < 20000);
    await client.query('ROLLBACK');
    await blocker.query('ROLLBACK');
    await client.query('BEGIN');
    await ensureUsageModelIdentityColumns(client);
    await client.query('COMMIT');
    const settings = await client.query("SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout");
    assert.strictEqual(settings.rows[0].lock_timeout, '0');
    assert.strictEqual(settings.rows[0].statement_timeout, '0');
    console.log('PASS isolated PostgreSQL nullable TEXT, historical NULL, repeat migration, rollback and bounded lock wait');
  } finally {
    try { await Promise.all([client.end(), blocker.end()]); }
    finally { cluster.stop(); }
  }
}

async function testUsagePagination(client) {
  await client.query(`
    CREATE TABLE usage_records (
      id INT PRIMARY KEY, user_id INT, model_id TEXT, provider_id TEXT, api_key_id INT,
      tokens_used INT, prompt_tokens INT, completion_tokens INT, cached_tokens INT, request_type TEXT,
      request_source TEXT, user_agent TEXT, latency_ms INT, ip_address TEXT, plugin_meta JSONB,
      cost NUMERIC, created_at TIMESTAMPTZ, requested_model TEXT, resolved_model TEXT, response_model TEXT,
      is_stream BOOLEAN, ttft_ms INT, tpot_ms NUMERIC, output_tps NUMERIC, e2e_ms INT,
      upstream_processing_ms INT, service_tier TEXT,
      oauth_authorization_id BIGINT, oauth_client_id TEXT
    );
    CREATE TEMP TABLE users (id INTEGER PRIMARY KEY, username TEXT);
    CREATE TEMP TABLE api_keys (id INTEGER PRIMARY KEY, key_prefix TEXT, name TEXT);
    CREATE TEMP TABLE models (id TEXT PRIMARY KEY, name TEXT, provider TEXT, upstream_model_id TEXT, alias TEXT, series TEXT, icon_url TEXT);
    CREATE TEMP TABLE series (name TEXT PRIMARY KEY, icon_url TEXT);
    CREATE TEMP TABLE providers (id TEXT PRIMARY KEY, name TEXT);
    INSERT INTO users VALUES (41, 'Alice'), (42, 'Bob');
    INSERT INTO providers VALUES ('primary', 'Primary');
    INSERT INTO models VALUES ('local', 'Resolved model', 'primary', 'upstream', 'alias', 'series');
    INSERT INTO usage_records (id, user_id, model_id, provider_id, created_at) VALUES
      (1, 41, 'upstream', 'primary', '2026-10-21 12:00+08'),
      (2, 42, 'upstream', 'primary', '2026-10-21 12:00+08'),
      (3, 41, 'missing', 'missing', '2026-10-21 12:00+08');
    INSERT INTO api_keys VALUES (4, 'sk-test', 'key,"quoted"');
    UPDATE usage_records SET response_model = 'response-' || id;
    UPDATE usage_records SET request_source = '' WHERE id = 3;
    UPDATE usage_records SET api_key_id = 4, request_source = 'codex', requested_model = '=client',
      resolved_model = 'route', is_stream = FALSE, cost = 0, latency_ms = 0, ttft_ms = 0,
      tpot_ms = 1.25, output_tps = 80, e2e_ms = 120, upstream_processing_ms = 90, service_tier = 'priority',
      ip_address = '127.0.0.1', plugin_meta = '{"customInstructions":[{"file":"notes.md"},{"file":"guide.md"}]}'
      WHERE id = 1;
  `);
  for (const file of ['routes/user.js', 'routes/admin.js']) {
    const admin = file.includes('admin');
    const calls = [];
    const pool = { query(sql, params) { calls.push(sql); return client.query(sql, params); } };
    const handler = loadHandler(file, '/usage-logs', pool);
    async function page(query) {
      calls.length = 0;
      const res = response();
      await handler({ authUser: { id: 41 }, query }, res);
      assert.equal(res.statusCode, 200);
      return res.data;
    }
    const first = await page({ limit: '1' });
    assert.equal(first.total, admin ? 3 : 2);
    assert.equal(Number(first.logs[0].id), 3);
    assert.equal(first.logs[0].model_name, 'missing');
    assert.equal(calls.length, 1);
    const countSource = sql => sql.split('SELECT COUNT(*) AS total')[1].split(') totals')[0];
    assert.doesNotMatch(countSource(calls[0]), /JOIN/);
    assert.match(calls[0], /LIMIT \$\d+ OFFSET \$\d+\s*\) u\s*LEFT JOIN/);
    assert.ok(first.logs[0].created_at instanceof Date);
    assert.equal(Object.hasOwn(first.logs[0], 'total'), false);
    const second = await page({ limit: '1', page: '2' });
    assert.equal(Number(second.logs[0].id), admin ? 2 : 1);
    assert.match(calls[0], /SELECT u\.id FROM usage_records u[\s\S]*LIMIT CASE WHEN \$\d+::bigint < totals\.total[\s\S]* OFFSET \$\d+\s*\) page_ids JOIN LATERAL \(\s*SELECT \* FROM usage_records WHERE id = page_ids\.id/);
    const filtered = await page({ model_q: 'alias', ...(admin ? { user_q: 'Alice', provider_q: 'Primary' } : {}) });
    assert.equal(filtered.total, 1);
    assert.equal(Number(filtered.logs[0].id), 1);
    assert.equal(filtered.logs[0].model_name, 'Resolved model');
    assert.equal(calls.length, 1);
    assert.match(countSource(calls[0]), /LEFT JOIN LATERAL/);
    assert.doesNotMatch(countSource(calls[0]), /JOIN api_keys/);
    const filteredQuery = { limit: '1', model_q: 'alias' };
    const filteredDeep = await page({ ...filteredQuery, page: '2' });
    assert.equal(filteredDeep.total, admin ? 2 : 1);
    assert.deepStrictEqual(filteredDeep.logs.map(log => Number(log.id)), admin ? [1] : []);
    const beyond = await page({ limit: '1', page: '9' });
    assert.equal(beyond.total, first.total);
    assert.equal(beyond.logs.length, 0);
    const huge = await page({ page: '9'.repeat(400), limit: '200' });
    assert.equal(huge.total, first.total);
    assert.equal(huge.page, Number.MAX_SAFE_INTEGER);
    assert.equal(huge.logs.length, 0);
    const negativeLimit = await page({ limit: '-1' });
    assert.equal(negativeLimit.logs.length, 1);
    const unmatched = await page({ model_id: 'no-match' });
    assert.equal(unmatched.total, 0);
    assert.equal(unmatched.logs.length, 0);
    const unknown = await page({ request_source: 'unknown' });
    assert.equal(unknown.total, admin ? 2 : 1);
    assert.deepStrictEqual(unknown.logs.map(log => Number(log.id)), admin ? [3, 2] : [3]);
    assert.ok(unknown.logs.every(log => log.request_source === 'unknown'));
    const known = await page({ request_source: 'codex' });
    assert.deepStrictEqual(known.logs.map(log => Number(log.id)), [1]);
    assert.match(calls[0], /u\.request_source = \$\d+/);
  }
}

async function testUsageExport(client) {
  assert.strictEqual(csvEscape('a,"b"\n'), '"a,""b""\n"');
  assert.strictEqual(csvEscape(' \t=SUM(1)'), "' \t=SUM(1)");
  assert.strictEqual(csvEscape(null), '');
  assert.strictEqual(csvEscape(-1), '-1');
  const demoRoute = require('../demo/routes').stack.find(layer => layer.route?.path === '/usage-logs/export').route;
  const demo = response();
  demoRoute.stack[0].handle({}, demo);
  assert.equal(demo.headers['Content-Type'], 'text/csv; charset=utf-8');
  assert.match(demo.data, /^\ufeff时间,模型,/);
  const [demoHeader, demoFirstRow, ...demoRemainingRows] = demo.data.slice(1).split('\n');
  assert.equal(demoRemainingRows.length, 49);
  assert.match(demoFirstRow, /^[^,]+,GPT-4\.1,gpt-4\.1,/);

  for (const file of ['routes/user.js', 'routes/admin.js']) {
    const admin = file.includes('admin');
    const calls = [];
    const pool = { query(sql, params) { calls.push({ sql, params }); return client.query(sql, params); } };
    const handler = loadHandler(file, '/usage-logs/export', pool);
    async function exportLines(query) {
      calls.length = 0;
      const res = response();
      await handler({ authUser: { id: 41 }, query }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['Content-Type'], 'text/csv; charset=utf-8');
      assert.match(res.headers['Content-Disposition'], new RegExp(`^attachment; filename="${admin ? '' : 'my-'}usage-logs-(?:\\d{4}-)(?:\\d{2}-){4}\\d{2}\\.csv"$`));
      assert.equal(res.data[0], '\uFEFF');
      assert.equal(calls.length, 1);
      assert.doesNotMatch(calls[0].sql, /COUNT\(|OFFSET/);
      return res.data.slice(1).split('\n');
    }

    const [header, ...limited] = await exportLines({ limit: '2' });
    assert.equal(header, [
      '时间', ...(admin ? ['用户名', '用户ID'] : []), '模型', '上游模型ID', '系列', '供应商',
      'Key前缀', 'Key名称', 'OAuth 客户端', 'OAuth 授权 ID', '请求类型', '客户端', '总Token', '输入Token', '输出Token', '缓存Token',
      '积分', '延迟ms', '流式', 'TTFTms', 'TPOTms', '输出TPS', 'E2Ems', '上游处理ms', '服务层级',
      'IP', ...(admin ? ['自定义提示词文件'] : []), '客户端请求模型', '路由模型', '上游响应模型',
    ].join(','));
    if (!admin) assert.equal(demoHeader, header);
    assert.deepStrictEqual(limited.map(line => line.split(',').at(-1)), ['response-3', admin ? 'response-2' : 'response-1']);
    assert.match(calls[0].sql, /ORDER BY u\.created_at DESC, u\.id DESC\s*LIMIT \$\d+\s*\) u\s*LEFT JOIN/);
    assert.doesNotMatch(calls[0].sql.split('SELECT u.*')[1].split('LIMIT')[0], /JOIN/);

    const [, ...filtered] = await exportLines({
      limit: '60000', model_q: 'alias',
      ...(admin ? { user_q: 'Alice', provider_q: 'Primary' } : { user_id: '42' }),
    });
    assert.equal(calls[0].params.at(-1), 50000);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0], [
      '2026-10-21 12:00:00', ...(admin ? ['Alice', '41'] : []), 'Resolved model', 'upstream', 'series',
      'Primary', 'sk-test', '"key,""quoted"""', '', '', '', 'Codex', '0', '0', '0', '0', '0', '0', '否',
      '0', '1.25', '80', '120', '90', 'priority', '127.0.0.1', ...(admin ? ['"notes.md,guide.md"'] : []),
      "'=client", 'route', 'response-1',
    ].join(','));
    assert.equal((await exportLines({ model_id: 'no-match' })).length, 1);
    const [, ...unknown] = await exportLines({ request_source: 'unknown' });
    assert.deepStrictEqual(unknown.map(line => line.split(',').at(-1)), admin ? ['response-3', 'response-2'] : ['response-3']);
  }
}

async function runUsagePagination() {
  const { Client } = require('pg');
  const cluster = createIsolatedPostgres('usage-pagination');
  const client = new Client(cluster.connection);
  try {
    await client.connect();
    await cluster.assertIsolation(client);
    await testUsagePagination(client);
    await testUsageExport(client);
    await testTraceReads();
    await testHistoricalModelLookup(client);
    await testUsagePageIndexes(client, cluster.connection);
    await testUsageOverviews(client);
    await testProjectUsageOverview(client);
    await testUsageFilterOptions(client);
    await testAdminMultiStats(client);
    console.log('PASS usage-log pagination, CSV export, single-scan usage overviews and filter options');
  } finally {
    try { await client.end(); }
    finally { cluster.stop(); }
  }
}

async function testProjectUsageOverview(client) {
  const { readProjectUsageOverview } = require('../utils/project-usage-overview');
  await client.query(`CREATE TEMP TABLE usage_message_analysis (
    user_id int, created_at timestamp, workspace_path text, request_source text NOT NULL,
    tokens_used bigint, cost numeric, total_characters int
  );
  INSERT INTO usage_message_analysis VALUES
    (41, '2026-11-01 10:00', '/alpha', 'codex', 2000000000, 0.25, 10),
    (41, '2026-11-02 10:00', '/alpha', 'hermes', 2000000000, 0.50, 20),
    (41, '2026-11-02 10:00', '/beta', 'codex', 40, 0.10, 5),
    (41, '2026-11-02 10:00', '/gamma', 'codex', NULL, NULL, NULL),
    (41, '2026-11-02', ' ', 'codex', 99, 0, 5),
    (41, '2026-11-03', '/outside', 'codex', 99, 0, 5),
    (42, '2026-11-01', '/private', 'codex', 99, 0, 5)`);
  const queries = [];
  const handler = loadHandler('routes/user/usage.js', '/project-stats', {
    async query(sql, params) {
      queries.push({ sql, params });
      return client.query(sql, params);
    },
  }, { readProjectUsageOverview, getMessageAnalysisStatus: async userId => ({ userId }) });
  async function report(query) {
    const res = response();
    await handler({ authUser: { id: 41 }, query }, res);
    assert.equal(res.statusCode, 200);
    return res.data;
  }
  const range = { start: '2026-11-01', end: '2026-11-02' };
  const { summary, projects, daily } = await report(range);
  assert.deepEqual([summary.requests, summary.tokens, summary.cost, summary.projects, summary.active_days], [4, '4000000040', '0.85', 3, 2]);
  assert.deepEqual(summary.analysis_status, { userId: 41 });
  assert.deepEqual(projects.map(project => project.workspace_path), ['/alpha', '/beta', '/gamma']);
  assert.deepEqual(projects[0].sources, { codex: 1, hermes: 1 });
  assert.equal(projects[0].avg_characters, 15);
  assert.equal(projects[2].avg_characters, null);
  assert.deepEqual(daily.map(row => [row.date, row.requests, row.projects]), [['2026-11-01', 1, 1], ['2026-11-02', 3, 3]]);
  assert.equal(queries.length, 1);
  const [{ sql, params }] = queries;
  const { rows } = await client.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, params);
  function analysisScans(node) {
    return Number(node['Relation Name'] === 'usage_message_analysis')
      + (node.Plans || []).reduce((total, child) => total + analysisScans(child), 0);
  }
  assert.equal(analysisScans(rows[0]['QUERY PLAN'][0].Plan), 1);
  const filtered = await report({ ...range, request_source: ' CODEX ' });
  assert.equal(filtered.summary.requests, 3);
  assert.deepEqual(filtered.projects[0].sources, { codex: 1 });
  const empty = await report({ ...range, request_source: 'unknown' });
  assert.deepEqual([empty.summary.requests, empty.summary.projects, empty.summary.first_activity], [0, 0, null]);
  assert.equal(empty.projects.length + empty.daily.length, 0);
  await client.query('DROP TABLE usage_message_analysis');
}

function usageScans(node) {
  return Number(node['Relation Name'] === 'usage_records') + (node.Plans || []).reduce((count, child) => count + usageScans(child), 0);
}

async function testAdminMultiStats(client) {
  const projected = buildAdminMultiStatsResponse({}, [
    { user_id: 41, user_name: 'group::name', model_id: 'first', model_name: 'model', provider_id: 'primary', requests: '3' },
    { user_id: 42, user_name: 'group', model_id: 'second', model_name: 'name::model', provider_id: 'other', requests: '2' },
    { user_id: 41, user_name: 'group::name', model_id: 'first', model_name: 'model', provider_id: 'primary', requests: '1' }
  ], { accounts: [{ provider_id: 'primary', account_id: 'example' }] });
  assert.deepStrictEqual(projected.relationships.user_model, [
    { left: 'group::name', right: 'model', requests: 4, tokens: 0, cost: 0 },
    { left: 'group', right: 'name::model', requests: 2, tokens: 0, cost: 0 }
  ]);
  assert.deepStrictEqual(projected.combinations.map(row => row.quota_account_ids), [['example'], [], ['example']]);
  await client.query(`
    CREATE TEMP TABLE usage_message_analysis (usage_id INT PRIMARY KEY, workspace_path TEXT);
    INSERT INTO usage_records (id, user_id, model_id, provider_id, request_source, plugin_meta, created_at, tokens_used, cost, latency_ms)
      SELECT number, 41, 'local', 'primary', '', '[]', '2026-11-07 09:00+08', 2, 0.01, 12
      FROM generate_series(61001, 61501) AS number;
    INSERT INTO usage_message_analysis
      SELECT number, 'workspace-' || number FROM generate_series(61001, 61501) AS number;
  `);
  const calls = [];
  const db = { query(sql, params) { calls.push({ sql, params }); return client.query(sql, params); } };
  const handler = loadHandler('routes/admin/stats.js', '/stats/multi', db, {
    buildAdminMultiStatsResponse,
    readAdminMultiStats,
    require(name) {
      if (name === '../../utils/provider-quota-stats') return {
        ...require('../utils/provider-quota-stats'),
        queryProviderQuotaOverview: async () => ({ accounts: [
          { provider_id: 'primary', account_id: 'example' },
          { provider_id: 'primary', account_id: 'example' },
          { provider_id: 'other', account_id: 'not-matched' },
          { provider_id: 'primary', account_id: 'second' }
        ] })
      };
      throw new Error(`Unexpected multi stats dependency: ${name}`);
    }
  });
  async function stats(query = {}) {
    calls.length = 0;
    const res = response();
    await handler({ query: { start: '2026-11-07', end: '2026-11-07', ...query } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    return JSON.parse(JSON.stringify(res.data));
  }
  const full = await stats();
  assert.equal(full.combinations.length, 500);
  assert.deepStrictEqual(full.summary, {
    requests: '501', tokens: '1002', cost: '5.01', avg_latency: '12.0000000000000000',
    active_users: 1, active_teams: 1, active_projects: 501, active_models: 1, active_providers: 1, active_sources: 1
  });
  assert.ok(full.combinations.every(row => row.plugin_dim === '__none__' && !Object.hasOwn(row, 'summary')));
  const [{ sql, params }] = calls;
  const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON, COSTS OFF) ${sql}`, params);
  assert.equal(usageScans(rows[0]['QUERY PLAN'][0].Plan), 1);
  const empty = await stats({ workspace_path: 'missing' });
  assert.equal(empty.summary.requests, '0');
  assert.equal(empty.summary.avg_latency, null);
  assert.deepStrictEqual(empty.combinations, []);
  await ensureProviderUsageHistory(client);
  await archiveProviderUsage(client, { ids: [61001] });
  await client.query(`INSERT INTO usage_records (id, user_id, model_id, provider_id, created_at) VALUES
    (61502, 41, 'local', 'primary', '2026-11-07 00:00+08'),
    (61503, 41, 'local', 'primary', '2026-11-08 00:00+08');
    ANALYZE usage_records`);
  const associationQuery = { data_source: 'association', user_id: '41', team_id: '9', provider_id: 'primary' };
  assert.equal((await stats(associationQuery)).summary.requests, '502');
  const [associationCall] = calls;
  const associationPlan = await client.query(`EXPLAIN (ANALYZE, COSTS OFF) ${associationCall.sql}`, associationCall.params);
  assert.match(associationPlan.rows.map(row => row['QUERY PLAN']).join('\n'), /Index Cond: .*user_id = 41.*created_at >= .*created_at </);
  await client.query('DELETE FROM usage_records WHERE id = 61001');
  assert.equal((await stats(associationQuery)).summary.requests, '502');
  const association = await stats({ ...associationQuery, workspace_path: 'workspace-61001' });
  assert.equal(association.summary.requests, '1');
  assert.equal(association.summary.tokens, '2');
  assert.equal(association.summary.avg_latency, null);
  assert.equal(association.combinations[0].plugin_dim, '__unavailable__');
  assert.deepStrictEqual(association.combinations[0].quota_account_ids, ['example', 'second']);
  const emptyAssociation = await stats({ data_source: 'association', workspace_path: 'missing' });
  assert.equal(emptyAssociation.summary.requests, null);
  assert.deepStrictEqual(emptyAssociation.combinations, []);
  await client.query('DELETE FROM usage_records WHERE id IN (61502, 61503)');
  await client.query(`INSERT INTO usage_records (id, user_id, created_at) VALUES
    (61504, NULL, '2026-11-07 12:00+08'), (61505, 0, '2026-11-07 12:00+08')`);
  assert.equal((await stats({ data_source: 'association', user_id: '0' })).summary.requests, '2');
  assert.equal((await stats({ user_id: '0' })).summary.requests, '1');
  await archiveProviderUsage(client, { ids: [61504] });
  assert.equal((await stats({ data_source: 'association', user_id: '0' })).summary.requests, '2');
  const providerSource = makeProviderUsageSourceSql({ bounded: true, providerParam: 3 });
  const providerCount = async id => (await client.query(`SELECT SUM(request_count)::int AS total FROM ${providerSource} source`, [
    '2026-11-07', '2026-11-07', id
  ])).rows[0].total;
  await client.query("UPDATE usage_records SET provider_id = '' WHERE id = 61505");
  assert.equal(await providerCount(''), 2);
  assert.equal(await providerCount('primary'), 501);
  assert.equal(await providerCount('missing'), null);
  await client.query(`
    INSERT INTO provider_usage_daily_agg
      (agg_date, user_id, provider_id, model_id, api_key_id, request_source, workspace_path, request_count)
    SELECT '2026-11-07'::date, number, 'other', 'local', 0, 'unknown', '__unknown__', 1
    FROM generate_series(70001, 75000) number;
    ANALYZE provider_usage_daily_agg;
  `);
  const providerPlan = await client.query(`EXPLAIN (ANALYZE, COSTS OFF) SELECT * FROM ${providerSource} source`, [
    '2026-11-07', '2026-11-07', 'primary'
  ]);
  assert.match(providerPlan.rows.map(row => row['QUERY PLAN']).join('\n'), /using idx_provider_usage_provider_date/);

  await client.query(`
    INSERT INTO models (id, name, provider, upstream_model_id) VALUES
      ('alias-local', 'Alias target', 'primary', 'alias-upstream'),
      ('alias-second', 'Second target', 'primary', 'alias-upstream');
    INSERT INTO usage_records (id, user_id, model_id, provider_id, created_at) VALUES
      (62001, 41, 'upstream', 'primary', '2026-11-08 09:00+08'),
      (62002, 41, 'alias-upstream', 'primary', '2026-11-08 09:00+08'),
      (62003, 41, 'alias-local', 'primary', '2026-11-08 09:00+08'),
      (62004, 41, 'alias-upstream', NULL, '2026-11-08 09:00+08'),
      (62005, 41, NULL, 'primary', '2026-11-08 09:00+08');
  `);
  const historical = await stats({ start: '2026-11-08', end: '2026-11-08' });
  assert.equal(historical.summary.active_models, 3);
  assert.deepStrictEqual(historical.combinations.find(row => row.model_id === 'upstream').model_name, 'Exact');
  assert.deepStrictEqual(historical.combinations.find(row => row.model_id === 'alias-upstream' && row.provider_id === 'primary').model_name, 'Alias target');
  assert.deepStrictEqual(historical.combinations.find(row => row.model_id === 'alias-upstream' && row.provider_id === null).model_name, '未知模型');
  assert.deepStrictEqual(historical.combinations.find(row => row.model_id === null).model_name, '未知模型');

  await client.query(`
    INSERT INTO usage_records (id, user_id, created_at, latency_ms) VALUES
      (63001, 41, '2026-11-09 09:00+08', 0), (63002, 41, '2026-11-09 09:01+08', 6),
      (63003, 41, '2026-11-09 09:02+08', NULL), (63004, 41, '2026-11-09 09:03+08', 30);
    INSERT INTO usage_message_analysis VALUES (63002, '__unknown__'), (63004, 'known');
  `);
  const grouped = await stats({ start: '2026-11-09', end: '2026-11-09' });
  assert.equal(grouped.summary.requests, '4');
  assert.equal(grouped.summary.avg_latency, '12.0000000000000000');
  assert.equal(grouped.summary.active_projects, 2);
  assert.equal(grouped.combinations.length, 2);
  assert.equal(grouped.combinations[0].workspace_path, '__unknown__');
  assert.equal(grouped.combinations[0].requests, '3');
  assert.equal(grouped.combinations[0].avg_latency, '3.0000000000000000');
  const [groupedQuery] = calls;
  const plan = (await client.query(`EXPLAIN (ANALYZE, FORMAT JSON, COSTS OFF) ${groupedQuery.sql}`, groupedQuery.params))
    .rows[0]['QUERY PLAN'][0].Plan;
  assert.equal(usageScans(plan), 1);
  assert.equal(plan.Plans.find(node => node['Subplan Name'] === 'CTE grouped')?.['Actual Rows'], 2);
}

async function testUsageFilterOptions(client) {
  await client.query(`
    CREATE TEMP TABLE user_teams (user_id INT, team_id INT);
    INSERT INTO users (id, username) VALUES (91, 'Filter test'), (92, 'No usage');
    INSERT INTO user_teams VALUES (91, 9), (92, 9);
    INSERT INTO usage_records (id, user_id, model_id, provider_id, request_source) VALUES
      (60001, 91, 'local', 'primary', 'codex'),
      (60002, 91, 'local', 'primary', 'codex'),
      (60003, 91, 'deleted-model', 'deleted-provider', ''),
      (60004, 91, NULL, NULL, 'legacy-client'),
      (60005, 91, NULL, NULL, NULL),
      (60006, 93, 'other-user-model', 'other-user-provider', 'other-user-source');
  `);
  const calls = [];
  let pending = Promise.resolve();
  const db = { query(sql, params) {
    calls.push({ sql, params });
    const result = pending.then(() => client.query(sql, params));
    pending = result.catch(() => {});
    return result;
  } };
  const handler = loadHandler('routes/user/usage-logs.js', '/stats/filters', db, { readUserUsageFilterOptions });
  async function options(userId) {
    calls.length = 0;
    const res = response();
    await handler({ authUser: { id: userId }, query: { user_id: '93' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ params }) => params.length === 1 && params[0] === userId));
    return res.data;
  }
  const used = await options(91);
  assert.deepStrictEqual(used.models, [
    { model_id: 'local', name: 'Resolved model' },
    { model_id: 'deleted-model', name: 'deleted-model' }
  ]);
  assert.deepStrictEqual(used.providers, [
    { provider_id: 'primary', name: 'Primary' },
    { provider_id: 'deleted-provider', name: 'deleted-provider' }
  ]);
  const expectedSources = new Set(['codex', 'legacy-client', 'unknown', ...Object.values(REQUEST_SOURCES)]);
  assert.deepStrictEqual(used.sources, Array.from(expectedSources, id => ({ id, name: sourceLabel(id) })));
  const [{ sql, params }] = calls;
  const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON, COSTS OFF) ${sql}`, params);
  assert.equal(usageScans(rows[0]['QUERY PLAN'][0].Plan), 1);

  const empty = await options(92);
  assert.deepStrictEqual(empty.models, []);
  assert.deepStrictEqual(empty.providers, []);
  assert.deepStrictEqual(empty.sources.map(({ id }) => id), Object.values(REQUEST_SOURCES));
  assert.deepStrictEqual(used.teams, [{ id: 9, name: 'Primary Team' }]);
  assert.deepStrictEqual(empty.teams, used.teams);
}

async function testUsageOverviews(client) {
  await client.query(`
    SET TIME ZONE 'Asia/Shanghai';
    CREATE TEMP TABLE usage_daily_agg (agg_date date, user_id int, model_id text, api_key_id int,
      request_source text, tracks_requests boolean DEFAULT FALSE);
    CREATE TEMP TABLE usage_daily_snapshot_records (usage_id bigint PRIMARY KEY);
    CREATE TEMP TABLE team_models (team_id INT, model_id TEXT);
    CREATE TEMP TABLE teams (id INT PRIMARY KEY, name TEXT);
    ALTER TABLE users ADD COLUMN team_id INT;
    INSERT INTO teams VALUES (9, 'Primary Team');
    UPDATE users SET team_id = 9 WHERE id = 41;
    INSERT INTO team_models VALUES (9, 'local');
    INSERT INTO usage_records (id, user_id, model_id, provider_id, request_source, created_at,
      tokens_used, prompt_tokens, completion_tokens, cached_tokens, cost, latency_ms)
    VALUES
      (30001, 41, 'local', 'primary', 'codex', '2026-11-01 09:00', 10, 7, 3, 2, 0.25, 6),
      (30002, 41, 'local', 'primary', 'codex', '2026-11-01 09:30', 20, 13, 7, 4, 0.50, 9),
      (30003, 41, 'local', 'primary', NULL,    '2026-11-02 18:00', 30, 18, 12, NULL, 1.25, NULL),
      (30004, 41, 'local', 'primary', '',      '2026-11-02 09:00', NULL, NULL, NULL, NULL, NULL, NULL),
      (30005, 42, 'local', 'primary', 'codex', '2026-11-01 09:00', 99, 99, 99, 99, 99, 99),
      (30006, 41, 'local', 'primary', 'codex', '2026-11-03 00:00', 99, 99, 99, 99, 99, 99);
    UPDATE usage_records SET api_key_id = 4 WHERE id IN (30001, 30002, 30005);
    UPDATE usage_records SET api_key_id = 999 WHERE id = 30003;
    UPDATE usage_records SET plugin_meta = '{"plugin:demo": {"nested": [1, 2]}, "dim:label": null}' WHERE id = 30001;
    UPDATE usage_records SET plugin_meta = '{"plugin:demo": "second"}' WHERE id = 30002;
    UPDATE usage_records SET plugin_meta = '[]' WHERE id = 30003;
    UPDATE usage_records SET plugin_meta = 'null' WHERE id = 30004;
    UPDATE usage_records SET plugin_meta = '{"plugin:demo": "out of scope"}' WHERE id IN (30005, 30006);
    INSERT INTO usage_daily_agg (agg_date, user_id, model_id, api_key_id, request_source) VALUES
      ('2026-11-01', 41, 'local', 4, 'codex'),
      ('2026-11-02', 41, 'local', 999, 'unknown'),
      ('2026-11-02', 41, 'local', 0, 'unknown'),
      ('2026-11-03', 41, 'local', 0, 'codex');
  `);
  const calls = [];
  let pending = Promise.resolve();
  const db = { query(sql, params) {
    calls.push({ sql, params });
    const result = pending.then(() => client.query(sql, params));
    pending = result.catch(() => {});
    return result;
  } };
  let dualPlan = null;
  let purgedOnly = false;
  let failArchive = false;
  let archiveRows;
  let archivedSourceModels;
  let archiveLatency = { latency_total: 30, latency_samples: 1 };
  const archiveCalls = [];
  const snapshotCommands = [];
  let snapshotDetailReads = 0;
  const snapshotClient = { async query(sql, params) {
    if (/^(BEGIN|COMMIT|ROLLBACK)\b/.test(sql)) {
      snapshotCommands.push(sql);
      return client.query(sql, params);
    }
    snapshotDetailReads++;
    return db.query(sql, params);
  }, release() {} };
  db.connect = async () => snapshotClient;
  const handler = loadHandler('routes/user/usage.js', '/stats', db, {
    readUsageOverview,
    ...require('../utils/usage-overview-rows'),
    ...require('../utils/user-usage-breakdown'),
    ...require('../utils/postgres-read-snapshot'),
    ...require('../utils/usage-detail-ranges'),
    async fetchArchivedUserOverview(options, connection) {
      assert.equal(connection, snapshotClient);
      const { rows: [settings] } = await client.query(`SELECT current_setting('transaction_isolation') AS isolation,
        current_setting('transaction_read_only') AS read_only`);
      assert.deepEqual(settings, { isolation: 'repeatable read', read_only: 'on' });
      archiveCalls.push(options);
      if (failArchive) throw new Error('归档读取失败');
      const daily = archiveRows ?? (options.legacy || purgedOnly ? [{ date: options.legacy?.start ?? options.start,
        requests: 2, tokens: 30, cost: 0.75, latency_total: 30, latency_samples: 1 }] : []);
      const dailyBySource = daily.map(row => ({ ...row, request_source: 'codex' }));
      const sources = daily.length ? [{ request_source: 'codex', ...archiveLatency,
        requests: daily.reduce((sum, row) => sum + row.requests, 0) }] : [];
      const byModel = daily.length ? [{ model_id: 'local', model_name: 'Resolved model', requests: sources[0].requests,
        tokens: daily.reduce((sum, row) => sum + row.tokens, 0), ...archiveLatency }] : [];
      const byApiKey = daily.length ? [{ key_id: 4, key_name: 'key,"quoted"', key_prefix: 'sk-test',
        requests: byModel[0].requests, tokens: byModel[0].tokens, cost: 0.75, cached_tokens: 1 }] : [];
      const bySourceModel = archivedSourceModels ?? byModel.map(({ model_id, model_name, requests, tokens }) => ({
        request_source: 'codex', model_id, model_name, requests, tokens, cost: 0.75,
      }));
      return { daily, legacy: options.legacy, sources, dailyBySource, byModel, byApiKey, bySourceModel };
    },
    require(name) {
      if (name === '../../utils/usage-agg') return { computeDualPlan: async () => dualPlan };
      if (name === '../../utils/usage-logs-filter') return filters;
      if (name === '../../utils/source-stats') return require('../utils/source-stats');
      throw new Error(`Unexpected overview dependency: ${name}`);
    }
  });
  async function overview(query = {}, expectedQueries = 1) {
    calls.length = 0;
    const res = response();
    await handler({ authUser: { id: 41 }, query: { start: '2026-11-01', end: '2026-11-02', ...query } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, expectedQueries);
    return res.data;
  }

  const result = await overview();
  assert.deepStrictEqual(result.byPlugin, [
    { plugin_dim: 'plugin:demo', requests: '2', tokens: '30', cost: '0.75' },
    { plugin_dim: 'dim:label', requests: '1', tokens: '10', cost: '0.25' }
  ]);
  assert.deepStrictEqual(result.daily, [
    { date: '2026-11-01', requests: '2', tokens: '30', cost: '0.75', prompt_tokens: '20', completion_tokens: '10', cached_tokens: '6', avg_latency: '7.5000000000000000' },
    { date: '2026-11-02', requests: '2', tokens: '30', cost: '1.25', prompt_tokens: '18', completion_tokens: '12', cached_tokens: null, avg_latency: null }
  ]);
  assert.deepStrictEqual(result.hourly, [
    { hour: 9, requests: '3', tokens: '30', cost: '0.75', cached_tokens: '6' },
    { hour: 18, requests: '1', tokens: '30', cost: '1.25', cached_tokens: null }
  ]);
  assert.deepStrictEqual(result.dailyBySource, [
    { date: '2026-11-01', request_source: 'codex', requests: '2', tokens: '30', cost: '0.75' },
    { date: '2026-11-02', request_source: 'unknown', requests: '2', tokens: '30', cost: '1.25' }
  ]);
  assert.deepStrictEqual(result.byModel, [{
    model_id: 'local', model_name: 'Resolved model', requests: '4', tokens: '60', cost: '2.00',
    prompt_tokens: '38', completion_tokens: '22', cached_tokens: '6', avg_latency: '7.5000000000000000'
  }]);
  assert.deepStrictEqual(result.bySourceModel, [
    { request_source: 'codex', model_id: 'local', model_name: 'Resolved model', requests: '2', tokens: '30', cost: '0.75' },
    { request_source: 'unknown', model_id: 'local', model_name: 'Resolved model', requests: '2', tokens: '30', cost: '1.25' }
  ]);
  assert.deepStrictEqual(result.byApiKey, [{
    key_id: 4, key_name: 'key,"quoted"', key_prefix: 'sk-test', requests: '2', tokens: '30', cost: '0.75', cached_tokens: '6'
  }]);
  assert.equal(result.bySource.find(source => source.request_source === 'codex').avg_latency, 7.5);
  assert.equal(result.summary.total_tokens, '60');
  assert.equal(result.summary.total_cost, '2.00');
  assert.equal(result.summary.identified_rate, 0.5);
  assert.equal(result.summary.first_request.toISOString(), '2026-11-01T01:00:00.000Z');
  assert.equal(result.summary.last_request.toISOString(), '2026-11-02T10:00:00.000Z');

  async function assertSingleOverviewScan() {
    const grouped = calls.filter(({ sql }) => sql.includes('GROUP BY GROUPING SETS ((day)'));
    assert.equal(grouped.length, 1);
    const [{ sql, params }] = grouped;
    const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON, COSTS OFF) ${sql}`, params);
    assert.equal(usageScans(rows[0]['QUERY PLAN'][0].Plan), 1);
  }
  await assertSingleOverviewScan();

  const filtered = await overview({ model_id: 'local', provider_id: 'primary', team_id: '9', request_source: 'unknown' });
  assert.equal(filtered.summary.total_requests, '2');
  assert.equal(filtered.summary.unknown_requests, 2);
  assert.equal(filtered.byModel[0].requests, '2');
  assert.deepStrictEqual(filtered.bySourceModel, result.bySourceModel.slice(1));
  assert.deepStrictEqual(filtered.byApiKey, []);
  assert.deepStrictEqual(filtered.byPlugin, []);
  assert.deepStrictEqual((await overview({ request_source: 'codex' })).byPlugin, result.byPlugin);
  const empty = await overview({ model_id: 'missing' });
  assert.deepStrictEqual(empty.daily, []);
  assert.deepStrictEqual(empty.hourly, []);
  assert.deepStrictEqual(empty.dailyBySource, []);
  assert.deepStrictEqual(empty.byModel, []);
  assert.deepStrictEqual(empty.bySourceModel, []);
  assert.deepStrictEqual(empty.byPlugin, []);

  await client.query(`
    INSERT INTO usage_records (id, user_id, model_id, request_source, created_at)
      SELECT number, 41, 'missing-' || number, 'codex', '2026-11-05 09:00'
      FROM generate_series(50001, 50081) AS number;
    INSERT INTO usage_records (id, user_id, model_id, request_source, created_at)
      VALUES (50082, 41, NULL, 'codex', '2026-11-05 09:00');
    UPDATE usage_records SET plugin_meta = (
      SELECT jsonb_object_agg('plugin:' || number, true) FROM generate_series(100, 151) AS number
    ) WHERE id = 50082;
  `);
  const ranked = await overview({ start: '2026-11-05', end: '2026-11-05' });
  assert.equal(ranked.byModel.length, 82);
  assert.equal(ranked.bySourceModel.length, 80);
  assert.equal(ranked.byPlugin.length, 50);
  assert.deepStrictEqual(ranked.byPlugin.at(-1), { plugin_dim: 'plugin:149', requests: '1', tokens: null, cost: null });
  assert.deepStrictEqual(ranked.bySourceModel.at(-1), {
    request_source: 'codex', model_id: 'missing-50080', model_name: null, requests: '1', tokens: null, cost: null
  });
  assert.equal(ranked.byModel.at(-1).model_id, null);
  assert.equal(empty.summary.total_requests, '0');
  assert.equal(empty.summary.total_cost, null);

  purgedOnly = true;
  const combined = await overview({ end: '2026-11-01' });
  assert.equal(combined.summary.total_requests, 4);
  assert.deepEqual(combined.daily.map(row => [row.date, row.requests, row.avg_latency]), [['2026-11-01', 4, 15]]);
  assert.equal(combined.dailyBySource.length, 1);
  assert.equal(combined.dailyBySource[0].requests, 4);
  assert.equal(combined.bySourceModel[0].requests, 4);
  assert.equal(Object.hasOwn(combined.daily[0], 'latency_samples'), false);
  purgedOnly = false;
  archiveCalls.length = snapshotCommands.length = snapshotDetailReads = 0;
  dualPlan = { agg: { start: '2026-11-01', end: '2026-11-02' }, detailRanges: [] };
  const archived = await overview({ team_id: '9', end: '2026-11-01' });
  assert.equal(archived.daily.length, 1);
  assert.equal(archived.summary.total_requests, 2);
  assert.equal(archived.sourceSummary.total_requests, 2);
  assert.equal(archived.summary.avg_latency, 30);
  assert.equal(archived.byModel[0].requests, 2);
  assert.equal(archived.byApiKey[0].requests, 2);
  assert.deepEqual(archived.bySourceModel[0], {
    request_source: 'codex', model_id: 'local', model_name: 'Resolved model', requests: 2, tokens: 30, cost: 0.75,
  });
  assert.equal(archived.summary.total_tokens, 30);
  assert.equal(archiveCalls[0].teamId, '9');
  const snapshotBegin = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
  assert.deepEqual(snapshotCommands.splice(0), [snapshotBegin, 'COMMIT']);
  await client.query(`UPDATE usage_daily_agg SET tracks_requests = TRUE WHERE agg_date = '2026-11-01';
    INSERT INTO usage_daily_snapshot_records VALUES (30001), (30002);
    INSERT INTO usage_records (id, user_id, model_id, provider_id, api_key_id, request_source, created_at, tokens_used)
    VALUES (30009, 41, 'local', 'primary', 4, 'codex', '2026-11-01 10:00', 11);`);
  const withLateRequest = await overview({ team_id: '9', end: '2026-11-01' });
  assert.equal(withLateRequest.summary.total_requests, 3);
  assert.equal(withLateRequest.summary.total_tokens, 41);
  await client.query(`DELETE FROM usage_records WHERE id = 30009;`);
  snapshotCommands.length = snapshotDetailReads = 0;
  assert.equal((await overview({ provider_id: 'primary' })).summary.total_requests, '4');
  assert.equal(archiveCalls.length, 2);
  failArchive = true;
  assert.equal((await overview()).summary.total_requests, '4');
  assert.equal(archiveCalls.length, 3);
  assert.deepEqual(snapshotCommands.splice(0), [snapshotBegin, 'ROLLBACK']);
  assert.equal(empty.summary.first_request, null);

  failArchive = false;
  dualPlan = {
    agg: { start: '2026-11-02', end: '2026-11-02' },
    detailRanges: [{ start: '2026-11-01', end: '2026-11-01' }, { start: '2026-11-03', end: '2026-11-03' }],
  };
  const partial = await overview({ end: '2026-11-03' });
  assert.deepEqual(Array.from(partial.daily, row => [row.date, Number(row.tokens)]), [
    ['2026-11-01', 30], ['2026-11-02', 30], ['2026-11-03', 99],
  ]);
  assert.equal(partial.summary.total_requests, 5);
  assert.equal(partial.summary.total_tokens, 159);
  assert.equal(partial.sourceSummary.total_requests, 5);
  assert.equal(partial.bySource.find(row => row.request_source === 'codex').avg_latency, 36);
  assert.equal(partial.summary.avg_latency, 36);
  assert.equal(partial.byModel[0].requests, 5);
  assert.equal(partial.byModel[0].tokens, 159);
  assert.deepEqual(partial.bySourceModel[0], {
    request_source: 'codex', model_id: 'local', model_name: 'Resolved model', requests: 5, tokens: 159, cost: 100.5,
  });
  assert.equal(partial.bySourceModel.length, 1);
  assert.deepEqual(partial.byApiKey[0], {
    key_id: 4, key_name: 'key,"quoted"', key_prefix: 'sk-test', requests: 4, tokens: 60, cost: 1.5, cached_tokens: 7,
  });
  assert.equal(partial.byModel[0].avg_latency, 36);
  assert.equal(Object.hasOwn(partial.byModel[0], 'latency_samples'), false);
  assert.deepEqual(Array.from(partial.dailyBySource, row => row.date), ['2026-11-01', '2026-11-02', '2026-11-03']);
  assert.deepEqual(snapshotCommands.splice(0), [snapshotBegin, 'COMMIT']);
  assert.equal(snapshotDetailReads, 1);
  await assertSingleOverviewScan();

  dualPlan = { agg: { start: '2026-11-01', end: '2026-11-03' }, detailRanges: [] };
  await client.query(`DELETE FROM usage_daily_agg WHERE agg_date = '2026-11-02';`);
  archiveRows = [
    { date: '2026-11-01', requests: 2, tokens: 30 },
    { date: '2026-11-03', requests: 1, tokens: 99 },
  ];
  const gap = await overview({ end: '2026-11-03' });
  assert.deepEqual(calls[0].params.slice(1), ['2026-11-01', '2026-11-03', '2026-11-01', '2026-11-03']);
  assert.deepEqual(Array.from(gap.daily, row => row.date), ['2026-11-01', '2026-11-02', '2026-11-03']);
  assert.equal(gap.summary.total_requests, 5);
  assert.equal(gap.summary.total_tokens, 159);
  archiveRows = [];
  dualPlan = null;
  assert.equal((await overview()).summary.total_requests, '4');

  dualPlan = { agg: { start: '2026-11-01', end: '2026-11-01' } };
  archiveRows = [{ date: '2026-11-01', requests: 2, tokens: 30 }];
  archiveLatency = { latency_total: 0, latency_samples: 0 };
  assert.equal((await overview()).summary.avg_latency, null);

  dualPlan = { agg: { start: '2026-11-01', end: '2026-11-19' } };
  archiveRows = Array.from({ length: 10 }, (_, index) => ({
    date: `2026-11-${String(index * 2 + 1).padStart(2, '0')}`, requests: 1, tokens: 1,
  }));
  const fragmented = await overview({ end: '2026-11-20', model_id: 'local' });
  assert.match(calls[0].sql, /snapshot\.agg_date BETWEEN \$4::date AND \$5::date/);
  assert.deepEqual(Array.from(calls[0].params, param => Array.isArray(param) ? Array.from(param) : param), [
    41, '2026-11-01', '2026-11-20', '2026-11-01', '2026-11-19', 'local',
  ]);
  assert.equal(fragmented.summary.total_requests, 12);
  assert.equal(fragmented.summary.total_tokens, 40);
  await assertSingleOverviewScan();

  await client.query(`INSERT INTO usage_records (id, user_id, model_id, request_source, created_at)
    SELECT 1000 + number, 41, 'missing-' || number, 'codex', '2026-11-05 09:00'
    FROM generate_series(50001, 50080) AS number`);
  dualPlan = { agg: { start: '2026-11-04', end: '2026-11-04' } };
  archiveRows = [{ date: '2026-11-04', requests: 162, tokens: 11 }];
  archivedSourceModels = [
    ...Array.from({ length: 80 }, (_, index) => ({
      request_source: 'codex', model_id: `archived-${index}`, model_name: null, requests: 2, tokens: 0, cost: 0,
    })),
    { request_source: 'codex', model_id: 'missing-50081', model_name: null, requests: 2, tokens: 11, cost: 0.25 },
  ];
  const mergedRanking = await overview({ start: '2026-11-04', end: '2026-11-05' });
  assert.equal(mergedRanking.bySourceModel.length, 80);
  assert.deepEqual(mergedRanking.bySourceModel[0], {
    request_source: 'codex', model_id: 'missing-50081', model_name: null, requests: 3, tokens: 11, cost: 0.25,
  });
  await assertSingleOverviewScan();

  const adminHandler = loadHandler('routes/admin/stats.js', '/stats', db, {
    readUsageOverview,
    ...require('../utils/cache-hit-anomaly'),
    require(name) {
      assert.equal(name, '../../utils/source-stats');
      return require('../utils/source-stats');
    }
  });
  async function adminOverview(query) {
    calls.length = 0;
    const res = response();
    await adminHandler({ query }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    return JSON.parse(JSON.stringify(res.data));
  }
  const range = { start: '2026-11-01', end: '2026-11-02' };
  const admin = await adminOverview({ ...range, user_id: '41' });
  await assertSingleOverviewScan();
  assert.equal(admin.days, null);
  assert.deepStrictEqual(admin.range, range);
  assert.equal(admin.users, 2);
  assert.equal(admin.models, 20003);
  assert.equal(admin.apiKeys, 1);
  assert.deepStrictEqual(admin.daily, result.daily.toReversed().map(({ avg_latency, ...day }) => ({
    ...day, suspected_compaction_boundary: false
  })));
  assert.deepStrictEqual(admin.dailyBySource, result.dailyBySource);
  assert.deepStrictEqual(admin.bySource, result.bySource);
  assert.deepStrictEqual(admin.byModel, [{ model_id: 'local', model_name: 'Resolved model', requests: '4', tokens: '60', cached_tokens: '6', cost: '2.00' }]);
  assert.equal(admin.byTeam[0].team_name, 'Primary Team');
  assert.equal(admin.byTeam[0].requests, '4');
  assert.equal(admin.byTeam[0].avg_latency, '7.5000000000000000');
  assert.equal((await adminOverview(range)).sourceSummary.total_requests, 5);
  const missing = await adminOverview({ ...range, user_id: '999' });
  assert.equal(missing.users, admin.users);
  assert.equal(missing.models, admin.models);
  assert.equal(missing.apiKeys, admin.apiKeys);
  assert.deepStrictEqual(missing.daily, []);
  assert.deepStrictEqual(missing.dailyBySource, []);
  assert.deepStrictEqual(missing.byUser, []);
  assert.deepStrictEqual(missing.byTeam, []);
  assert.equal(missing.sourceSummary.total_requests, 0);
  await client.query(`INSERT INTO usage_records (id, user_id, created_at) VALUES (30007, 41, NOW()), (30008, 42, NOW())`);
  const rolling = await adminOverview({ days: '1', user_id: '41' });
  assert.deepStrictEqual(rolling.range, { days: 1 });
  assert.deepStrictEqual(rolling.byUser.map(({ user_id }) => user_id), [41]);

  await client.query(`
    INSERT INTO usage_records (id, user_id, model_id, provider_id, tokens_used, cached_tokens, cost)
      SELECT number, 77, 'upstream', 'primary', 2000000000, 2000000000, 0.01
      FROM generate_series(31001, 32000) AS number;
    INSERT INTO usage_records (id, user_id, model_id, provider_id, tokens_used, cached_tokens, cost) VALUES
      (32001, 77, 'first', 'primary', 1, NULL, 0.25),
      (32002, 77, 'upstream', 'other', 2, 1, 0.50),
      (32003, 77, 'upstream', NULL, 3, NULL, NULL),
      (32004, 77, 'removed', 'primary', NULL, NULL, NULL),
      (32005, 78, 'first', 'primary', 100, 100, 100);
  `);
  calls.length = 0;
  const rankings = await readUsageOverview(db, 'WHERE u.user_id = $1', [77], { admin: true });
  assert.deepStrictEqual(rankings.byModel, [
    { model_id: 'first', model_name: 'Historical disabled', requests: '1001', tokens: '2000000000001', cached_tokens: '2000000000000', cost: '10.25' },
    { model_id: 'upstream', model_name: 'Exact', requests: '2', tokens: '5', cached_tokens: '1', cost: '0.50' },
    { model_id: 'removed', model_name: 'removed', requests: '1', tokens: null, cached_tokens: null, cost: null }
  ]);
  assert.deepStrictEqual(rankings.byProvider, [
    { provider: 'Primary', requests: '1002', tokens: '2000000000001', cached_tokens: '2000000000000', cost: '10.25' },
    { provider: 'other', requests: '1', tokens: '2', cached_tokens: '1', cost: '0.50' },
    { provider: '未知', requests: '1', tokens: '3', cached_tokens: null, cost: null }
  ]);
  assert.deepStrictEqual(rankings.bySourceModel, [
    { request_source: 'unknown', model_id: 'upstream', model_name: 'Exact', requests: '1002', tokens: '2000000000005', cost: '10.50' },
    { request_source: 'unknown', model_id: 'first', model_name: 'Historical disabled', requests: '1', tokens: '1', cost: '0.25' },
    { request_source: 'unknown', model_id: 'removed', model_name: null, requests: '1', tokens: null, cost: null }
  ]);
  const [{ sql, params }] = calls;
  const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON, COSTS OFF) ${sql}`, params);
  function findRankingPlan(node, match) {
    if (match(node)) return node;
    for (const child of node.Plans || []) {
      const found = findRankingPlan(child, match);
      if (found) return found;
    }
  }
  const plan = rows[0]['QUERY PLAN'][0].Plan;
  const rawGroups = findRankingPlan(plan, node => node['Subplan Name'] === 'CTE catalog_usage');
  assert.equal(rawGroups?.['Actual Rows'], 8);
  assert.equal(usageScans(plan), 1);
  const upstreamIndex = findRankingPlan(plan, node => node['Index Name'] === 'idx_models_provider_upstream_id');
  assert.equal(upstreamIndex?.['Actual Loops'], 2);

  await client.query(`INSERT INTO providers VALUES ('other', 'Primary');
    UPDATE usage_records SET request_source = '' WHERE id = 32002;`);
  const sharedName = await readUsageOverview(db, 'WHERE u.user_id = $1', [77], { admin: true });
  assert.deepStrictEqual(sharedName.byProvider[0], {
    provider: 'Primary', requests: '1003', tokens: '2000000000003', cached_tokens: '2000000000001', cost: '10.75'
  });
  assert.deepStrictEqual(sharedName.bySourceModel, rankings.bySourceModel);

  await client.query(`
    INSERT INTO users (id, username, team_id)
      SELECT member, 'Member ' || member, 9 FROM generate_series(1001, 1101) AS member;
    INSERT INTO users (id, username, team_id) VALUES (1102, 'Former team member', 999);
    INSERT INTO usage_records (id, user_id, created_at, tokens_used, cached_tokens, cost, latency_ms)
      SELECT member + 40000, member, '2026-11-04 09:00', 1, 1, 0.01, NULL
      FROM generate_series(1001, 1101) AS member;
    INSERT INTO usage_records (id, user_id, created_at, tokens_used, cached_tokens, cost, latency_ms) VALUES
      (42001, 1001, '2026-11-04 09:01', 10, NULL, 0.25, 0),
      (42002, 1001, '2026-11-04 09:02', 10, NULL, 0.25, 6),
      (42003, 1002, '2026-11-04 09:03', 10, NULL, 0.25, 30),
      (42004, 1102, '2026-11-04 09:04', NULL, NULL, NULL, NULL),
      (42005, 9999, '2026-11-04 09:05', NULL, NULL, NULL, NULL),
      (42006, NULL, '2026-11-04 09:06', NULL, NULL, NULL, NULL);
  `);
  const membership = await adminOverview({ start: '2026-11-04', end: '2026-11-04' });
  assert.equal(membership.byUser.length, 100);
  assert.deepStrictEqual(membership.byUser[0], {
    user_id: 1001, user_name: 'Member 1001', requests: '3', tokens: '21', cached_tokens: '1', cost: '0.51', avg_latency: '3.0000000000000000'
  });
  assert.ok(!membership.byUser.some(({ user_id }) => user_id === 1101));
  assert.deepStrictEqual(membership.byTeam, [
    { team_id: 9, team_name: 'Primary Team', requests: '104', tokens: '131', cached_tokens: '101', cost: '1.76', avg_latency: '12.0000000000000000' },
    { team_id: null, team_name: '未分配 Team', requests: '3', tokens: null, cached_tokens: null, cost: null, avg_latency: null }
  ]);
  await assertSingleOverviewScan();
  const unknownMember = await adminOverview({ start: '2026-11-04', end: '2026-11-04', user_id: '9999' });
  assert.equal(unknownMember.byUser[0].user_name, '未知成员');
}

async function testUsagePageIndexes(client, connection) {
  await client.query(`
    CREATE INDEX idx_usage_records_user_created ON usage_records (user_id, created_at DESC);
    CREATE INDEX idx_usage_records_created ON usage_records (created_at DESC);
    INSERT INTO usage_records (id, user_id, created_at)
      SELECT number, 40 + number % 10, '2026-10-22 12:00'::timestamp
      FROM generate_series(10, 20009) AS number;
  `);
  await assert.rejects(client.query(`CREATE UNIQUE INDEX CONCURRENTLY idx_usage_records_created_id
    ON usage_records (created_at DESC)`), error => error.code === '23505');
  assert.equal((await client.query(`SELECT indisvalid FROM pg_index
    WHERE indexrelid = 'idx_usage_records_created_id'::regclass`)).rows[0].indisvalid, false);
  const { Client } = require('pg');
  const blocker = new Client(connection);
  const writer = new Client(connection);
  const peer = new Client(connection);
  const migrations = [];
  try {
    await blocker.connect();
    await writer.connect();
    await peer.connect();
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE usage_records IN ROW EXCLUSIVE MODE');
    const { rows: [{ pid: blockingPid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
    const { rows: [{ pid: migrationPid }] } = await client.query('SELECT pg_backend_pid() AS pid');
    const migrate = connection => {
      const migration = ensureUsageLogIndexes(connection);
      migrations.push(migration);
      migration.catch(() => {});
    };
    migrate(client);
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      const { rows: [{ blocked }] } = await writer.query(`SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked`, [blockingPid, migrationPid]);
      waiting = blocked;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(waiting, 'index rebuild waits for the existing writer');
    migrate(peer);
    await writer.query('SET lock_timeout = 500');
    await writer.query(`INSERT INTO usage_records (id, user_id, created_at) VALUES (20010, 41, '2026-10-22 12:00')`);
  } finally {
    try { await Promise.all([writer.end(), blocker.end()]); }
    finally {
      try { await Promise.all(migrations); }
      finally { await peer.end(); }
    }
  }
  await ensureUsageLogIndexes(client);
  const { rows: indexes } = await client.query(`SELECT indexrelid::regclass::text AS indexname, indisvalid FROM pg_index
    WHERE indrelid = 'usage_records'::regclass ORDER BY indexname`);
  assert.deepStrictEqual(indexes.map(row => row.indexname), [
    'idx_usage_records_created_id', 'idx_usage_records_user_created_id', 'usage_records_pkey',
  ]);
  assert.ok(indexes.every(row => row.indisvalid));
  await client.query('VACUUM ANALYZE usage_records');
  for (const [filter, index, offset, deepFirstId, stride] of [
    [filters.buildUsageLogsFilter({}), 'idx_usage_records_created_id', 10000, 10010, 1],
    [filters.buildUserUsageLogsFilter(41, {}), 'idx_usage_records_user_created_id', 1000, 10011, 10],
  ]) {
    let combinedPlan;
    const explainable = { async query(statement, params) {
      const explained = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON, COSTS OFF) ${statement}`, params);
      combinedPlan = explained.rows[0]['QUERY PLAN'][0].Plan;
      return client.query(statement, params);
    } };
    const columns = 'u.id, u.created_at, u.tokens_used, m.name AS model_name';
    function findPlan(node, matches) {
      if (matches(node)) return node;
      for (const child of node.Plans || []) {
        const match = findPlan(child, matches);
        if (match) return match;
      }
    }
    const indexedLimit = node => node['Node Type'] === 'Limit' && node.Plans?.[0]['Index Name'] === index;
    const first = await filters.readUsageLogsPage(explainable, filter, columns, 10, 0);
    assert.equal(first.logs[0].id, 20010);
    assert.ok(findPlan(combinedPlan, indexedLimit), `first page limit must sit directly above ${index}`);

    const deep = await filters.readUsageLogsPage(explainable, filter, columns, 10, offset);
    assert.equal(deep.total, first.total);
    assert.deepStrictEqual(deep.logs.map(log => log.id), Array.from({ length: 10 }, (_, position) => deepFirstId - position * stride));
    const limit = findPlan(combinedPlan, indexedLimit);
    assert.ok(limit, `deep page limit must sit directly above ${index}`);
    assert.equal(limit.Plans[0]['Node Type'], 'Index Only Scan');
    assert.equal(limit.Plans[0]['Heap Fetches'], 0);
    const rowFetch = findPlan(combinedPlan, node => node['Index Name'] === 'usage_records_pkey');
    assert.equal(rowFetch?.['Actual Loops'], 10);

    const beyond = await filters.readUsageLogsPage(explainable, filter, columns, 10, first.total);
    assert.deepStrictEqual(beyond, { total: first.total, logs: [] });
    const skippedLimit = findPlan(combinedPlan, node => node['Node Type'] === 'Limit'
      && node.Plans?.[0]['Relation Name'] === 'usage_records');
    assert.equal(skippedLimit?.Plans[0]['Actual Loops'], 0);
  }
}

async function testHistoricalModelLookup(client) {
  await client.query(`
    ALTER TABLE models ADD COLUMN enabled BOOLEAN DEFAULT TRUE;
    INSERT INTO models (id, name, provider, upstream_model_id, enabled) VALUES
      ('upstream', 'Exact', 'other', NULL, TRUE),
      ('first', 'Historical disabled', 'primary', 'upstream', FALSE),
      ('other-match', 'Irrelevant', 'other', 'upstream', TRUE);
    INSERT INTO models (id, provider, upstream_model_id)
      SELECT 'extra-' || number, 'primary', 'unrelated-' || number
      FROM generate_series(1, 20000) AS number;
  `);
  const migration = functionSource(read('db/migrations/model-library.js'), 'ensureModelResolutionIndexes');
  const migrate = vm.runInNewContext(`(async ${migration})`, { pool: client });
  await migrate();
  await migrate();
  await client.query('ANALYZE models');

  const lookup = `SELECT m.id, m.name FROM (VALUES ($1::text, $2::text)) u(model_id, provider_id) ${filters.MODELS_LATERAL_JOIN}`;
  for (const [modelId, providerId, id, name] of [
    ['upstream', 'other', 'upstream', 'Exact'],
    ['upstream', 'primary', 'first', 'Historical disabled'],
    ['upstream', 'missing', 'upstream', 'Exact'],
    ['upstream', null, 'upstream', 'Exact'],
    ['missing', 'primary', null, null],
  ]) {
    assert.deepStrictEqual((await client.query(lookup, [modelId, providerId])).rows, [{ id, name }]);
  }
  const plan = await client.query(`EXPLAIN (ANALYZE, COSTS OFF) ${lookup}`, ['upstream', 'primary']);
  assert.match(plan.rows.map(row => row['QUERY PLAN']).join('\n'), /Index(?: Only)? Scan using idx_models_provider_upstream_id/);
}

async function main() {
  if (process.argv.includes('--usage-pagination')) return runUsagePagination();
  await testMigrationMock();
  await testReads();
  testSessionMerging();
  await testIndependentWrites();
  await testIsolatedDatabase();
  console.log('PASS model identity data, route handlers, CSV safety, session merging and independent writes');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
