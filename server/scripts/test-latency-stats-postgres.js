'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { clearLatencyStatsCache, queryLatencyStats } = require('../utils/latency-stats');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

test('隔离 PostgreSQL：延迟百分位、限流快照与用户范围', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'latency-stats');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  const schema = `latency_stats_${process.pid}`;
  await db.query(`CREATE SCHEMA ${schema}`);
  await db.query(`SET search_path TO ${schema}`);
  try {
    await db.query(`
      CREATE TABLE models (id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE usage_records (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER,
        model_id TEXT,
        provider_id TEXT,
        request_source TEXT,
        is_stream BOOLEAN,
        ttft_ms INTEGER,
        e2e_ms INTEGER,
        tpot_ms NUMERIC(12,3),
        output_tps NUMERIC(12,3),
        upstream_processing_ms INTEGER,
        service_tier VARCHAR(32),
        rate_limit JSONB,
        prompt_tokens INTEGER,
        cached_tokens INTEGER,
        completion_tokens INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO models VALUES ('m1', 'Model 1');
      INSERT INTO providers VALUES ('p1', 'Provider 1');
      INSERT INTO usage_records
        (user_id, model_id, provider_id, request_source, is_stream, ttft_ms, e2e_ms, tpot_ms, output_tps, upstream_processing_ms, service_tier, rate_limit, prompt_tokens, cached_tokens, completion_tokens, created_at)
      VALUES
        (1, 'm1', 'p1', 'codex', true, 100, 1100, 10, 100, 50, 'default', '{"headers":{"x-ratelimit-remaining-requests":"9"}}'::jsonb, 1000, 400, 10, '2026-10-20 10:00:00'),
        (1, 'm1', 'p1', 'codex', true, 200, 1300, 20, 50, 60, 'priority', NULL, 1000, 500, 10, '2026-10-21 10:00:00'),
        (1, 'm1', 'p1', 'codex', false, NULL, 800, NULL, NULL, 70, 'default', NULL, 1000, 600, 10, '2026-10-21 11:00:00'),
        (2, 'm1', 'p1', 'claude_code', true, 900, 2000, 90, 10, 80, 'default', NULL, 1000, 100, 10, '2026-10-21 12:00:00');
    `);
    clearLatencyStatsCache();
    let reportQueries = 0;
    const queryable = { query(sql, params) {
      reportQueries++;
      const aggregates = [...sql.matchAll(/percentile_cont\(([^)]*)\)/gi)].map(match => match[1]);
      assert.equal(aggregates.length, 16, 'one ordered aggregate per metric in each report section');
      assert.ok(aggregates.every(argument => argument === 'ARRAY[0.5, 0.75, 0.95, 0.99]::double precision[]'));
      return db.query(sql, params);
    } };

    const user = await queryLatencyStats(queryable, { start: '2026-10-20', end: '2026-10-21', is_stream: '1' }, 'user', 1);
    assert.equal(user.summary.requests, 2);
    const ttft = { p50: 150, p75: 175, p95: 195, p99: 199 };
    assert.deepEqual(user.summary.ttft, ttft);
    assert.equal(user.summary.outputTps.p50, 75);
    assert.equal(user.summary.cacheHitRate, 0.45);
    assert.equal(user.byModel[0].name, 'Model 1');
    assert.equal(user.byProvider[0].name, 'Provider 1');
    assert.deepEqual(user.byModel[0].ttft, ttft);
    assert.deepEqual(user.byProvider[0].ttft, ttft);
    assert.equal(user.rateLimits[0].providerName, 'Provider 1');
    const observed = (await db.query('SELECT created_at FROM usage_records WHERE rate_limit IS NOT NULL')).rows[0].created_at;
    assert.deepEqual(user.rateLimits[0].observedAt, observed);
    assert.equal(user.coverage.measuredRequests, 2);
    assert.deepEqual(user.daily.map(row => row.requests), [1, 1]);
    assert.deepEqual(user.daily[0].ttft, { p50: 100, p75: 100, p95: 100, p99: 100 });
    assert.equal(reportQueries, 1);

    const admin = await queryLatencyStats(queryable, { start: '2026-10-20', end: '2026-10-21' }, 'admin', null);
    assert.equal(admin.summary.requests, 4);
    assert.equal(admin.summary.measuredRequests, 4);
    assert.equal(admin.byModel[0].requests, 4);
    assert.equal(admin.byProvider[0].requests, 4);
    assert.deepEqual(admin.daily.map(row => row.requests), [1, 3]);
    assert.equal(admin.summary.ttft.p50, 200, 'missing samples do not contribute to percentiles');
    assert.equal(reportQueries, 2);

    const empty = await queryLatencyStats(queryable, { start: '2026-10-20', end: '2026-10-21' }, 'user', 99);
    assert.equal(empty.summary.requests, 0);
    assert.deepEqual(empty.summary.ttft, { p50: null, p75: null, p95: null, p99: null });
    assert.deepEqual([empty.byModel, empty.byProvider, empty.daily, empty.rateLimits], [[], [], [], []]);
    assert.equal(reportQueries, 3);

    await context.test('top groups have stable ties and preserve missing catalog entries', async () => {
      await db.query(`
        INSERT INTO models VALUES ('m-01', 'Shared name'), ('m-02', 'Shared name');
        INSERT INTO providers VALUES ('p-01', 'Shared provider'), ('p-02', 'Shared provider');
        INSERT INTO usage_records (user_id, model_id, provider_id, e2e_ms, created_at)
        SELECT 3, 'm-' || LPAD(group_number::text, 2, '0'), 'p-' || LPAD(group_number::text, 2, '0'),
               group_number, '2026-10-21 10:00:00'
        FROM generate_series(1, 52) AS groups(group_number)
        UNION ALL SELECT 3, 'm-52', NULL, 100, '2026-10-21 10:00:00'::timestamp
      `);
      const report = await queryLatencyStats(queryable, { start: '2026-10-21', end: '2026-10-21' }, 'user', 3);
      assert.equal(report.summary.requests, 53);
      assert.equal(report.byModel.length, 50);
      assert.equal(report.byProvider.length, 50);
      assert.deepEqual(report.byModel.slice(0, 4).map(({ id, name, requests }) => [id, name, requests]), [
        ['m-52', 'm-52', 2], ['m-01', 'Shared name', 1], ['m-02', 'Shared name', 1], ['m-03', 'm-03', 1],
      ]);
      assert.equal(report.byModel.at(-1).id, 'm-49');
      assert.equal(report.byModel[0].e2e.p50, 76);
      assert.deepEqual(report.byProvider.slice(0, 3).map(({ id, name }) => [id, name]), [
        ['p-01', 'Shared provider'], ['p-02', 'Shared provider'], ['p-03', 'p-03'],
      ]);
      assert.equal(report.byProvider.at(-1).id, 'p-50');
    });
  } finally {
    clearLatencyStatsCache();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  }
});
