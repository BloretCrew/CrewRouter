'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { Client } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { ensureProviderUsageHistory } = require('../utils/provider-usage-history');

function loadUsageAgg(pool) {
  const filename = require.resolve('../utils/usage-agg');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const stubs = {
    '../models/database': { pool }, '../config-loader': {}, '../logger': { info() {} }, './retention-config': {},
    './retention-log': { logRetention() {} },
    http: { get(_opts, respond) { respond({ statusCode: 200, resume() {} }); return { on() {} }; } },
  };
  runInNewContext(readFileSync(filename, 'utf8'), {
    module, setTimeout: queueMicrotask, require: name => stubs[name] ?? localRequire(name),
  }, { filename });
  return module.exports;
}

test('每日聚合只写入变化的组，并保持自然日边界与原有指标', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'usage-daily-agg');
  const client = cluster.track(new Client(cluster.connection));
  await client.connect();
  await cluster.assertIsolation(client);
  await client.query(`SET TIME ZONE 'Asia/Shanghai';
    CREATE TABLE usage_records (
      id bigint PRIMARY KEY, created_at timestamp, user_id integer, provider_id text, model_id text,
      api_key_id integer, request_source text, tokens_used bigint, cached_tokens bigint, weighted_tokens bigint,
      cost numeric, latency_ms integer, prompt_tokens bigint, completion_tokens bigint
    );
    CREATE TABLE usage_message_analysis (usage_id bigint UNIQUE, workspace_path text);
    INSERT INTO usage_records VALUES
      (1, '2026-01-01 23:59:59.999999', NULL, 'p', NULL, NULL, '', 10, 2, 15, 0.5, 100, 7, 3),
      (2, '2026-01-01 00:00:00', 0, 'p', '', 0, NULL, 20, 4, 25, 1.0, NULL, 12, 8),
      (3, '2026-01-01 12:00:00', 1, 'p', 'model', 1, 'codex', 5, 0, 5, 0, 40, 3, 2),
      (4, '2026-01-02 00:00:00', 0, 'p', '', 0, '', 200, 0, 200, 0, 1, 100, 100)`);
  await ensureProviderUsageHistory(client);
  const { ensureUsageDailyAggTable, aggregateDateRange, backfillDailyAgg } = loadUsageAgg(client);
  await ensureUsageDailyAggTable();

  const aggregate = () => aggregateDateRange('2026-01-01', '2026-01-01');
  const read = async () => (await client.query(`SELECT agg_date::text, user_id, model_id, api_key_id, request_source,
    request_count::int, tokens_used::int, cached_tokens::int, weighted_tokens::int, cost::text,
    latency_sum::int, latency_count, prompt_tokens::int, completion_tokens::int, xmin::text
    FROM usage_daily_agg ORDER BY agg_date, user_id`)).rows;
  assert.equal((await aggregate()).rows, 2);
  const initial = await read();
  assert.deepEqual(initial[0], {
    agg_date: '2026-01-01', user_id: 0, model_id: '', api_key_id: 0, request_source: 'unknown',
    request_count: 2, tokens_used: 30, cached_tokens: 6, weighted_tokens: 40, cost: '1.5',
    latency_sum: 100, latency_count: 1, prompt_tokens: 19, completion_tokens: 11, xmin: initial[0].xmin,
  });
  assert.equal((await aggregate()).rows, 0);
  assert.deepEqual(await read(), initial);

  await client.query('UPDATE usage_records SET latency_ms = 101 WHERE id = 1');
  assert.equal((await aggregate()).rows, 1);
  const updated = await read();
  assert.equal(updated[0].latency_sum, 101);
  assert.notEqual(updated[0].xmin, initial[0].xmin);
  assert.deepEqual(updated[1], initial[1]);

  await client.query('UPDATE usage_records SET latency_ms = 102 WHERE id = 1');
  assert.equal((await backfillDailyAgg({ startDate: '2026-01-02', endDate: '2026-01-02' })).aggregated, 1);
  const backfilled = await read();
  assert.deepEqual(backfilled.slice(0, 2), updated);
  assert.equal(backfilled[2].agg_date, '2026-01-02');
});

test('每日回填只探测缺失的自然日边界，并裁剪首尾月份', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'usage-backfill-bounds');
  const client = cluster.track(new Client(cluster.connection));
  await client.connect();
  await cluster.assertIsolation(client);
  await client.query(`CREATE TABLE usage_records (created_at timestamp, user_id int, model_id text, api_key_id int, request_source text);
    INSERT INTO usage_records (created_at) VALUES ('2024-02-27 23:00'), ('2024-02-29'), ('2024-03-01'), ('2024-03-02');
    SET TIME ZONE 'Asia/Shanghai';
    SET DateStyle TO 'German, DMY'`);
  const queries = [];
  const { backfillDailyAgg } = loadUsageAgg({ async query(sql, params) {
    queries.push({ sql, params });
    return client.query(sql, params);
  } });

  const explicit = await backfillDailyAgg({ dryRun: true, startDate: '2024-02-29', endDate: '2024-03-01' });
  assert.equal(explicit.aggregated, 2);
  assert.deepEqual(queries.splice(0).map(({ params }) => [...params]), [
    ['2024-02-29', '2024-02-29'], ['2024-03-01', '2024-03-01'],
  ]);

  const from = await backfillDailyAgg({ dryRun: true, startDate: '2024-03-01' });
  assert.equal(from.aggregated, 2);
  const latest = queries.splice(0);
  assert.match(latest[0].sql, /MAX\(created_at\)/);
  assert.doesNotMatch(latest[0].sql, /MIN\(created_at\)/);
  assert.deepEqual([...latest[1].params], ['2024-03-01', '2024-03-02']);

  const until = await backfillDailyAgg({ dryRun: true, endDate: '2024-02-29' });
  assert.equal(until.aggregated, 2);
  const earliest = queries.splice(0);
  assert.match(earliest[0].sql, /MIN\(created_at\)/);
  assert.doesNotMatch(earliest[0].sql, /MAX\(created_at\)/);
  assert.deepEqual([...earliest[1].params], ['2024-02-27', '2024-02-29']);

  assert.equal((await backfillDailyAgg({ dryRun: true })).aggregated, 4);
  const all = queries.splice(0);
  assert.match(all[0].sql, /MIN\(created_at\).*MAX\(created_at\)/);
  assert.deepEqual(all.slice(1).map(({ params }) => [...params]), [
    ['2024-02-27', '2024-02-29'], ['2024-03-01', '2024-03-02'],
  ]);
});
