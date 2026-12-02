'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');
const { Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

function loadStore(pool, timers = {}) {
  const filename = require.resolve('../utils/message-analysis-store');
  const localRequire = createRequire(filename);
  const localModule = { exports: {} };
  const dependencies = { '../models/database': { pool }, '../logger': { info() {}, warn() {} } };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: localModule, require: name => dependencies[name] ?? localRequire(name), ...timers,
  }, { filename });
  return localModule.exports;
}

test('共享消息报表保留用户范围和历史回退，不读取完整分析正文', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'message-report');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE users (id integer PRIMARY KEY);
    CREATE TABLE usage_records (id integer PRIMARY KEY, user_id integer, messages jsonb);
    INSERT INTO users VALUES (1), (2);
    INSERT INTO usage_records VALUES (1, 1, '[]'), (2, 2, '[]'), (3, 1, '[]')`);
  const projections = [];
  const batchLengths = [];
  let afterFetch;
  const store = loadStore({ query: db.query.bind(db), async connect() {
    const client = await db.connect();
    return { release: error => client.release(error), async query(sql, params) {
      if (sql.includes('AS git_present')) projections.push(sql);
      const result = await client.query(sql, params);
      if (sql.startsWith('FETCH')) {
        batchLengths.push(result.rows.length);
        const callback = afterFetch;
        afterFetch = undefined;
        await callback?.();
      }
      return result;
    } };
  } });
  await store.ensureMessageAnalysisTable();
  await db.query(`INSERT INTO usage_message_analysis (usage_id, user_id, created_at, request_source, workspace_path,
      message_count, metadata_message_count, block_counts, "values") VALUES
    (1, 1, '2024-01-01', 'codex', '/actual', 1, 1000000000, '{"git_status":1}', '{"git_status":"private text"}'),
    (2, 2, '2024-01-01', 'codex', '/actual', 1, 0, '{"git_status":1}', '{"git_status":false}'),
    (3, 1, '2024-01-02', 'codex', '', 1, 0, '{}', '{"workspace_path":"/legacy","git_status":""}')`);

  const range = { start: '2024-01-01', end: '2024-01-02' };
  const admin = await store.readMessageAnalysisStats(range);
  assert.equal(admin.summary.requests, 3);
  assert.equal(admin.summary.git_requests, 1);
  assert.equal(admin.summary.metadata_requests, 1);
  const user = await store.readMessageAnalysisStats(range, 1);
  assert.equal(user.summary.requests, 2);
  assert.equal(user.summary.analysis_status.analyzed_requests, 2);
  assert.deepEqual(Array.from(user.by_workspace, row => row.workspace_path), ['/actual', '/legacy']);
  const filtered = await store.readMessageAnalysisStats({ ...range, request_source: ' CODEX ', workspace_path: '/actual', block: 'git_status!' }, 1);
  assert.equal(filtered.summary.requests, 1);
  assert.equal(filtered.summary.git_requests, 1);
  assert.equal((await store.readMessageAnalysisStats({ ...range, workspace_path: '/legacy' }, 1)).summary.requests, 0);
  assert.equal(projections.length, 4);
  assert.ok(projections.every(sql => !sql.includes('observed_fields')));
  assert.doesNotMatch(JSON.stringify(admin), /private text/);

  await db.query(`INSERT INTO usage_records SELECT id, 1, '[]' FROM generate_series(4, 505) id;
    INSERT INTO usage_message_analysis (usage_id, user_id, created_at, request_source, message_count, tokens_used)
    SELECT id, 1, '2024-01-02', 'codex', 1, 2 FROM generate_series(4, 505) id`);
  afterFetch = () => db.query(`INSERT INTO usage_records VALUES (506, 1, '[]');
    INSERT INTO usage_message_analysis (usage_id, user_id, created_at, message_count)
    VALUES (506, 1, '2024-01-02', 1)`);
  const wide = await store.readMessageAnalysisStats(range, 1);
  assert.deepEqual(batchLengths.slice(-2), [500, 4]);
  assert.equal(wide.summary.sample_size, 504);
  assert.equal(wide.summary.total_tokens, 1004);
  assert.equal(wide.summary.analysis_status.analyzed_requests, 504);
  await assert.rejects(store.readMessageAnalysisStats({ ...range, start: 'invalid-date' }, 1), { code: '22007' });
  assert.equal((await store.readMessageAnalysisStats(range, 1)).summary.sample_size, 505);
});

test('消息分析批量写入，跳过已删除或已分析的请求，并保留用量精度', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'message-analysis');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE users (id integer PRIMARY KEY);
    CREATE TABLE usage_records (id integer PRIMARY KEY, user_id integer REFERENCES users(id),
      created_at timestamp, request_source text, messages jsonb, tokens_used bigint, cost numeric);
    INSERT INTO users VALUES (1)`);
  await db.query(`INSERT INTO usage_records
    SELECT id, 1, TIMESTAMP '2024-01-01 00:00:00.123456', 'CODEX', $1::jsonb, 9007199254740993, 0.12345678
    FROM generate_series(1, 5) id`, [JSON.stringify([{ role: 'user', content: '<user_info>Workspace Path: /example</user_info>' }])]);

  let writes = 0;
  let pendingReads = 0;
  const store = loadStore({ async query(sql, params) {
    if (sql.includes('INSERT INTO usage_message_analysis')) writes += 1;
    const result = await db.query(sql, params);
    if (sql.includes('SELECT ur.id, ur.messages') && ++pendingReads === 1) {
      await db.query(`DELETE FROM usage_records WHERE id = 1;
        INSERT INTO usage_message_analysis(usage_id, created_at, workspace_path) VALUES (2, '2024-01-01', '/existing');
        UPDATE usage_records SET cost = -1 WHERE id = 3`);
    }
    return result;
  } });
  await store.ensureMessageAnalysisTable();
  const result = await store.scanPendingMessageAnalysis();
  assert.equal(result.error, undefined);
  assert.equal(result.scanned, 2);
  assert.equal(writes, 1);
  const { rows } = await db.query(`SELECT usage_id, workspace_path, tokens_used::text, cost::text, request_source,
      to_char(created_at, 'US') AS micros, "values"->>'workspace_path' AS analyzed_path
    FROM usage_message_analysis ORDER BY usage_id`);
  assert.deepEqual(rows.map(row => [row.usage_id, row.workspace_path]), [[2, '/existing'], [4, '/example'], [5, '/example']]);
  assert.deepEqual(rows[1], { usage_id: 4, workspace_path: '/example', tokens_used: '9007199254740993',
    cost: '0.12345678', request_source: 'codex', micros: '123456', analyzed_path: '/example' });
  assert.equal((await store.scanPendingMessageAnalysis()).scanned, 0);
  assert.equal(writes, 1);
});

test('定时扫描保留游标，失败后重试同一范围，并在持续有新记录时回扫', async () => {
  let tick;
  let attemptedId = 0;
  let empty = false;
  const cursors = [];
  const store = loadStore({ async query(sql, params) {
    if (sql.includes('SELECT ur.id, ur.messages')) {
      cursors.push(params[1] ?? null);
      if (cursors.length === 2) throw new Error('读取暂时失败');
      if (empty) return { rows: [] };
      return { rows: [{ id: ++attemptedId, messages: [] }] };
    }
    return { rows: [], rowCount: 1 };
  } }, {
    setInterval(callback) { tick = callback; return { unref() {} }; },
    clearInterval() {},
  });
  store.startMessageAnalysisWorker({ batchSize: 1 });
  try {
    await tick();
    for (let batch = 0; batch < 61; batch += 1) await tick();
    assert.deepEqual(cursors.slice(0, 4), [null, 1, 1, 2]);
    assert.deepEqual(cursors.slice(-2), [59, null]);
    empty = true;
    await tick();
    empty = false;
    await tick();
    assert.deepEqual(cursors.slice(-2), [61, null]);
  } finally {
    await store.stopMessageAnalysisWorker();
  }
});

test('消息分析状态合并计数并保留原始用量和分析记录各自的用户范围', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'message-analysis-status');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE users (id integer PRIMARY KEY);
    CREATE TABLE usage_records (id integer PRIMARY KEY, user_id integer, messages jsonb);
    INSERT INTO users VALUES (1), (2);
    INSERT INTO usage_records VALUES (1, 1, '[]'), (2, 1, '[]'), (3, 1, NULL), (4, 2, '[]'), (5, NULL, '[]')`);

  let statusPlan;
  const store = loadStore({ async query(sql, params) {
    if (sql.includes('AS total_requests')) {
      const { rows } = await db.query(`EXPLAIN (COSTS OFF, FORMAT JSON) ${sql}`, params);
      statusPlan = rows[0]['QUERY PLAN'][0].Plan;
    }
    return db.query(sql, params);
  } });
  await store.ensureMessageAnalysisTable();
  await db.query(`INSERT INTO usage_message_analysis (usage_id, user_id, created_at, analyzed_at) VALUES
    (1, 2, '2024-01-01', '2024-02-03'), (3, 1, '2024-01-01', '2024-02-02'), (4, 2, '2024-01-01', '2024-02-01')`);

  function countScans(plan, relation) {
    return Number(plan['Relation Name'] === relation)
      + (plan.Plans ?? []).reduce((total, child) => total + countScans(child, relation), 0);
  }
  for (const [userId, total_requests, pending_requests, analyzed_requests, lastDay] of [
    [null, 4, 2, 3, 3], [1, 2, 1, 1, 2], [2, 1, 0, 2, 3], [99, 0, 0, 0, null],
  ]) {
    const status = await store.getMessageAnalysisStatus(userId);
    assert.deepEqual({ ...status }, { total_requests, pending_requests, analyzed_requests,
      last_scanned_at: lastDay === null ? null : new Date(2024, 1, lastDay) });
    assert.equal(countScans(statusPlan, 'usage_records'), 1);
    assert.equal(countScans(statusPlan, 'usage_message_analysis'), 2);
  }
});

test('消息分析回填从上一批末尾继续，零写入不提前结束，读取错误不报成功', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'message-backfill');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE users (id integer PRIMARY KEY);
    CREATE TABLE usage_records (id integer PRIMARY KEY, user_id integer, created_at timestamp,
      request_source text, messages jsonb, tokens_used bigint, cost numeric);
    INSERT INTO usage_records (id, created_at, messages)
      SELECT id, '2024-01-01', '[]' FROM generate_series(1, 5) id`);

  const cursors = [];
  let failRead = false;
  const store = loadStore({ async query(sql, params) {
    if (!sql.includes('SELECT ur.id, ur.messages')) return db.query(sql, params);
    if (failRead) throw new Error('无法读取待分析记录');
    cursors.push(params[1] ?? null);
    const result = await db.query(sql, params);
    if (cursors.length === 1) {
      await db.query(`DELETE FROM usage_records WHERE id = 1;
        INSERT INTO usage_message_analysis(usage_id, created_at) VALUES (2, '2024-01-01')`);
    }
    return result;
  } });
  assert.equal(await store.backfillMessageAnalysis(2), 3);
  assert.deepEqual(cursors, [null, 2, 4, 5]);
  assert.deepEqual((await db.query('SELECT usage_id FROM usage_message_analysis ORDER BY usage_id')).rows.map(row => row.usage_id), [2, 3, 4, 5]);
  failRead = true;
  await assert.rejects(store.backfillMessageAnalysis(2), /无法读取待分析记录/);
});
