'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { Client, Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { ensureProviderUsageHistory } = require('../utils/provider-usage-history');
const { fetchArchivedUserOverview } = require('../utils/archived-user-usage-overview');
const { ensurePurgedUsageHistory, archivePurgedUsage } = require('../utils/purged-usage-history');
const { withTransaction } = require('../utils/postgres-transaction');
const { usageDetailDateFilter } = require('../utils/usage-detail-ranges');

function loadUsageAgg(pool, healthCheck = () => 200, clock = Date) {
  const filename = require.resolve('../utils/usage-agg');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const stubs = {
    '../models/database': { pool }, '../config-loader': {}, '../logger': { info() {} },
    './retention-config': { async getRetentionConfig() { return { aggEnabled: true, purgeDays: 90 }; } },
    './timezone': { shanghaiDateString: () => '2026-01-01' },
    './retention-log': { logRetention() {} },
    http: { get(_opts, respond) { respond({ statusCode: healthCheck(), resume() {} }); return { on() {} }; } },
  };
  const loadModule = (path, target) => runInNewContext(readFileSync(path, 'utf8'), {
    module: target, Date: clock, setTimeout: queueMicrotask, require: name => stubs[name] ?? localRequire(name),
  }, { filename: path });
  const healthModule = { exports: {} };
  loadModule(localRequire.resolve('./retention-health'), healthModule);
  stubs['./retention-health'] = healthModule.exports;
  loadModule(filename, module);
  return module.exports;
}

test('每日聚合只写入变化的组，并保持自然日边界与原有指标', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'usage-daily-agg');
  const client = cluster.track(new Pool({ ...cluster.connection, max: 1, connectionTimeoutMillis: 2000 }));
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
  const longWorkspace = require('node:crypto').randomBytes(9000).toString('hex') + '工作区';
  await client.query('INSERT INTO usage_message_analysis VALUES (3, $1)', [longWorkspace]);
  await ensureProviderUsageHistory(client);
  await ensurePurgedUsageHistory(client);
  const { ensureUsageDailyAggTable, aggregateDateRange, backfillDailyAgg, computeDualPlan } = loadUsageAgg(client);
  await ensureUsageDailyAggTable();
  await client.query(`CREATE TABLE snapshot_insert_attempts (usage_id bigint);
    CREATE FUNCTION count_snapshot_insert_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO snapshot_insert_attempts VALUES (NEW.usage_id);
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER count_snapshot_insert_attempt BEFORE INSERT ON usage_daily_snapshot_records
    FOR EACH ROW EXECUTE FUNCTION count_snapshot_insert_attempt();`);

  const aggregate = () => aggregateDateRange('2026-01-01', '2026-01-01');
  const snapshotIds = async () => (await client.query('SELECT usage_id FROM usage_daily_snapshot_records ORDER BY usage_id'))
    .rows.map(row => row.usage_id);
  const read = async () => (await client.query(`SELECT agg_date::text, user_id, model_id, api_key_id, request_source,
    request_count::int, tokens_used::int, cached_tokens::int, weighted_tokens::int, cost::text,
    latency_sum::int, latency_count, prompt_tokens::int, completion_tokens::int, xmin::text
    FROM usage_daily_agg ORDER BY agg_date, user_id`)).rows;
  assert.equal((await aggregate()).rows, 2);
  assert.equal((await client.query('SELECT workspace_path FROM provider_usage_daily_agg WHERE workspace_path=$1', [longWorkspace])).rowCount, 1);
  assert.deepEqual(await snapshotIds(), ['1', '2', '3']);
  const initial = await read();
  assert.deepEqual(initial[0], {
    agg_date: '2026-01-01', user_id: 0, model_id: '', api_key_id: 0, request_source: 'unknown',
    request_count: 2, tokens_used: 30, cached_tokens: 6, weighted_tokens: 40, cost: '1.5',
    latency_sum: 100, latency_count: 1, prompt_tokens: 19, completion_tokens: 11, xmin: initial[0].xmin,
  });
  assert.equal((await aggregate()).rows, 0);
  assert.deepEqual(await read(), initial);
  const snapshotInsertAttempts = async () => (await client.query('SELECT usage_id FROM snapshot_insert_attempts ORDER BY usage_id'))
    .rows.map(row => row.usage_id);
  assert.deepEqual(await snapshotInsertAttempts(), ['1', '2', '3']);

  await client.query('UPDATE usage_records SET latency_ms = 101 WHERE id = 1');
  assert.equal((await aggregate()).rows, 1);
  const updated = await read();
  assert.equal(updated[0].latency_sum, 101);
  assert.notEqual(updated[0].xmin, initial[0].xmin);
  assert.deepEqual(updated[1], initial[1]);

  await client.query('UPDATE usage_records SET latency_ms = 102 WHERE id = 1');
  await client.query(`ALTER TABLE usage_daily_agg ADD CONSTRAINT reject_test_day CHECK (agg_date <> DATE '2026-01-02')`);
  await assert.rejects(backfillDailyAgg({ startDate: '2026-01-02', endDate: '2026-01-02' }), { code: '23514' });
  assert.deepEqual(await snapshotIds(), ['1', '2', '3']);
  assert.equal((await client.query('SELECT usage_id FROM provider_usage_archived WHERE usage_id = 4')).rowCount, 0);
  assert.equal((await client.query("SELECT agg_date FROM provider_usage_daily_agg WHERE agg_date = DATE '2026-01-02'")).rowCount, 0);
  assert.deepEqual(await read(), updated);

  await client.query('ALTER TABLE usage_daily_agg DROP CONSTRAINT reject_test_day');
  assert.equal((await backfillDailyAgg({ startDate: '2026-01-02', endDate: '2026-01-02' })).aggregated, 1);
  assert.deepEqual(await snapshotIds(), ['1', '2', '3', '4']);
  const backfilled = await read();
  assert.deepEqual(backfilled.slice(0, 2), updated);
  assert.equal(backfilled[2].agg_date, '2026-01-02');
  assert.equal((await client.query("SELECT request_count::int FROM provider_usage_daily_agg WHERE agg_date = DATE '2026-01-02'")).rows[0].request_count, 1);

  const archivedDay = '2025-08-01';
  assert.equal((await computeDualPlan(archivedDay, archivedDay)).agg, null);
  await client.query(`INSERT INTO usage_records (id, created_at) VALUES (5, $1::date)`, [archivedDay]);
  assert.equal((await aggregateDateRange(archivedDay, archivedDay)).rows, 1);
  assert.deepEqual({ ...(await computeDualPlan(archivedDay, archivedDay)).agg }, { start: archivedDay, end: archivedDay });

  await withTransaction(client, async transaction => {
    await archivePurgedUsage(transaction, [1]);
    await transaction.query('DELETE FROM usage_records WHERE id = 1');
  });
  await client.query(`INSERT INTO usage_records (id, created_at, user_id, tokens_used) VALUES
    (6, '2026-01-01 10:00', 0, 40), (7, '2026-01-01 11:00', 1, 8)`);
  assert.equal((await backfillDailyAgg({ dryRun: true, startDate: '2026-01-01', endDate: '2026-01-01' })).aggregated, 2);
  assert.deepEqual(await snapshotIds(), ['2', '3', '4', '5']);
  assert.equal((await aggregate()).rows, 1);
  const afterPurge = await read();
  assert.deepEqual(await snapshotIds(), ['2', '3', '4', '5', '7']);
  assert.deepEqual(afterPurge.find(row => row.agg_date === '2026-01-01' && row.user_id === 0), updated[0]);
  assert.equal(afterPurge.find(row => row.agg_date === '2026-01-01' && row.user_id === 1 && row.model_id === '').tokens_used, 8);
  assert.equal((await aggregate()).rows, 0);
  assert.deepEqual(await snapshotInsertAttempts(), ['1', '2', '3', '4', '5', '7']);
});

test('归档表探测失败有退避，并在表上线后自动恢复', async () => {
  let now = 1;
  class Clock extends Date {
    static now() { return now; }
  }
  let probes = 0;
  const agg = loadUsageAgg({ async query(sql, params) {
    if (sql.includes('to_regclass')) {
      assert.deepEqual([...params], ['usage_daily_agg']);
      probes++;
      if (probes === 1) throw new Error('暂时无法探测');
      return { rows: [{ t: probes === 2 ? null : 'usage_daily_agg' }] };
    }
    assert.match(sql, /AS min_d/);
    return { rows: [{ min_d: '2025-08-01', max_d: '2025-08-31' }] };
  } }, undefined, Clock);
  const plan = () => agg.computeDualPlan('2025-08-01', '2025-08-31');
  assert.ok((await Promise.all([plan(), plan()])).every(result => result.agg === null));
  assert.equal(probes, 1);
  now += 30000;
  assert.equal((await plan()).agg, null);
  assert.equal((await plan()).agg, null);
  assert.equal(probes, 2);
  now += 30000;
  assert.deepEqual({ ...(await plan()).agg }, { start: '2025-08-01', end: '2025-08-31' });
  assert.equal(probes, 3);
});

test('历史统计重复规划复用覆盖缓存，并支持非 ISO 日期格式', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'usage-coverage-cache');
  const client = cluster.track(new Client(cluster.connection));
  await client.connect();
  await cluster.assertIsolation(client);
  let coverageReads = 0;
  const agg = loadUsageAgg({ async query(sql, params) {
    if (sql.includes('AS min_d')) coverageReads++;
    return client.query(sql, params);
  } });
  await client.query('CREATE SCHEMA archive_test; SET search_path TO archive_test');
  assert.equal((await agg.computeDualPlan('2025-08-01', '2025-08-31')).agg, null);
  await agg.ensureUsageDailyAggTable();
  await client.query(`SET DateStyle TO 'German, DMY';
    INSERT INTO usage_daily_agg (agg_date) VALUES ('2025-01-01'), ('2025-08-31')`);
  for (const attempt of [1, 2]) {
    const plan = await agg.computeDualPlan('2025-08-01', '2025-08-31');
    assert.equal(plan.detailRanges.length, 0, `第 ${attempt} 次规划`);
    assert.deepEqual({ ...plan.agg }, { start: '2025-08-01', end: '2025-08-31' });
  }
  assert.equal(coverageReads, 1);
  const partial = await agg.computeDualPlan('2024-12-31', '2025-12-01');
  assert.deepEqual({ ...partial.agg }, { start: '2025-01-01', end: '2025-08-31' });
  assert.deepEqual(Array.from(partial.detailRanges, range => ({ ...range })), [
    { start: '2024-12-31', end: '2024-12-31' }, { start: '2025-09-01', end: '2025-12-01' },
  ]);
  assert.equal(partial.aggPartial, true);
  agg.invalidateAggCoverageCache();
  await agg.computeDualPlan('2025-08-01', '2025-08-31');
  assert.equal(coverageReads, 2);
});

test('归档表初始化失败后不会留下半成品，并发初始化可以重试', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'usage-archive-schema');
  const pool = cluster.track(new Pool({ ...cluster.connection, max: 2 }));
  await cluster.assertIsolation(pool);
  await pool.query(`CREATE FUNCTION reject_archive_index() RETURNS event_trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION '归档索引创建失败'; END;
    $$;
    CREATE EVENT TRIGGER reject_archive_index ON ddl_command_start
    WHEN TAG IN ('CREATE INDEX') EXECUTE FUNCTION reject_archive_index();`);

  const first = loadUsageAgg(pool);
  await assert.rejects(first.ensureUsageDailyAggTable(), /归档索引创建失败/);
  assert.equal((await pool.query("SELECT to_regclass('usage_daily_agg') AS name")).rows[0].name, null);
  await pool.query('DROP EVENT TRIGGER reject_archive_index');

  const second = loadUsageAgg(pool);
  await Promise.all([first.ensureUsageDailyAggTable(), second.ensureUsageDailyAggTable()]);
  const { rows } = await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
    AND tablename = 'usage_daily_agg' AND indexname LIKE 'idx_usage_daily_agg_%' ORDER BY indexname`);
  assert.deepEqual(rows.map(row => row.indexname), [
    'idx_usage_daily_agg_date', 'idx_usage_daily_agg_date_source', 'idx_usage_daily_agg_user_date',
  ]);
});

test('并发规划共享归档边界读取，失效后不会返回或回填旧边界', async () => {
  let completeOldRead;
  let notifyOldReadStarted;
  const oldReadStarted = new Promise(resolve => { notifyOldReadStarted = resolve; });
  let coverageReads = 0;
  const agg = loadUsageAgg({ async query(sql) {
    if (sql.includes('to_regclass')) return { rows: [{ t: 'usage_daily_agg' }] };
    assert.match(sql, /AS min_d/);
    coverageReads++;
    if (coverageReads === 1) {
      return new Promise(resolve => {
        completeOldRead = resolve;
        notifyOldReadStarted();
      });
    }
    return { rows: [{ min_d: '2025-07-01', max_d: '2025-08-31' }] };
  } });
  const plan = () => agg.computeDualPlan('2025-07-01', '2025-08-31');
  const oldPlans = [plan(), plan()];
  await oldReadStarted;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(coverageReads, 1);
  agg.invalidateAggCoverageCache();
  const current = await plan();
  completeOldRead({ rows: [{ min_d: '2025-08-01', max_d: '2025-08-31' }] });
  assert.deepEqual({ ...current.agg }, { start: '2025-07-01', end: '2025-08-31' });
  for (const pending of oldPlans) assert.deepEqual((await pending).agg, current.agg);
  assert.deepEqual((await plan()).agg, current.agg);
  assert.equal(coverageReads, 2);
});

test('用户归档统计在数据库内汇总，并限制密钥排行的可见范围', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'usage-archive-daily');
  const client = cluster.track(new Client(cluster.connection));
  await client.connect();
  await cluster.assertIsolation(client);
  const agg = loadUsageAgg(client);
  await agg.ensureUsageDailyAggTable();
  await client.query(`CREATE TEMP TABLE team_models (team_id int, model_id text);
    CREATE TEMP TABLE models (id text PRIMARY KEY, name text);
    CREATE TEMP TABLE api_keys (id int PRIMARY KEY, user_id int, name text, key_prefix text);
    INSERT INTO api_keys VALUES (1, 41, 'Visible key', 'test-key'), (2, 42, 'Other key', 'other-key');
    INSERT INTO models VALUES ('included', 'Included model');
    INSERT INTO team_models VALUES (9, 'included'), (9, 'included'), (10, 'other');
    INSERT INTO usage_daily_agg (agg_date, user_id, model_id, api_key_id, request_source,
      request_count, tokens_used, prompt_tokens, completion_tokens, cached_tokens, cost, latency_sum, latency_count)
    VALUES
      ('2025-08-02', 41, 'included', 1, 'codex', 1, 0, 0, 0, 0, 0, 0, 0),
      ('2025-08-01', 41, 'included', 1, 'codex', 2, 20, 15, 5, 4, 0.25, 50, 2),
      ('2025-08-01', 41, 'included', 2, 'codex', 1, 10, 7, 3, 2, 0.50, 10, 1),
      ('2025-08-01', 41, 'other', 3, 'codex', 4, 99, 99, 0, 0, 0, 0, 0),
      ('2025-08-01', 41, 'included', 1, 'unknown', 8, 99, 99, 0, 0, 0, 0, 0),
      ('2025-08-01', 42, 'included', 1, 'codex', 16, 99, 99, 0, 0, 0, 0, 0),
      ('2025-08-03', 41, 'included', 1, 'codex', 32, 99, 99, 0, 0, 0, 0, 0)`);

  await ensurePurgedUsageHistory(client);
  await client.query(`INSERT INTO usage_purged_daily_agg (agg_date, user_id, model_id, api_key_id, request_source,
    request_count, tokens_used, prompt_tokens, completion_tokens, cached_tokens, cost, latency_sum, latency_count, weighted_tokens)
    VALUES ('2025-08-01', 41, 'included', 1, 'codex', 2, 20, 15, 5, 4, 0.25, 50, 2, 20),
           ('2025-07-31', 41, 'included', 1, 'codex', 1, 5, 4, 1, 0, 0.25, 10, 1, 5)`);
  const legacy = { start: '2025-08-01', end: '2025-08-02' };
  const options = { ...legacy, userId: 41, legacy };
  const reads = [];
  const filtered = await fetchArchivedUserOverview({ ...options, requestSource: 'codex', teamId: 9 }, {
    query(sql, params) {
      reads.push({ sql, params });
      return client.query(sql, params);
    },
  });
  assert.equal(reads.length, 1);
  const [{ sql, params }] = reads;
  const { rows: [explain] } = await client.query(`EXPLAIN (ANALYZE, COSTS OFF, FORMAT JSON) ${sql}`, params);
  function countArchiveScans(node) {
    return Number(node['Relation Name'] === 'usage_daily_agg') + (node.Plans ?? [])
      .reduce((sum, child) => sum + countArchiveScans(child), 0);
  }
  assert.equal(countArchiveScans(explain['QUERY PLAN'][0].Plan), 1);
  const { daily, sources, dailyBySource, byModel, byApiKey, bySourceModel } = filtered;
  assert.deepEqual(Array.from(daily, row => row.date), ['2025-08-01', '2025-08-02']);
  assert.deepEqual({ ...daily[0], avg_latency: Number(daily[0].avg_latency) }, {
    date: '2025-08-01', requests: '3', tokens: '30', prompt_tokens: '22', completion_tokens: '8',
    cached_tokens: '6', cost: '0.75', avg_latency: 20, latency_total: '60', latency_samples: '3',
  });
  assert.equal(daily[1].avg_latency, null);
  assert.equal(sources[0].request_source, 'codex');
  assert.equal(sources[0].requests, '4');
  assert.equal(sources[0].latency_samples, '3');
  assert.equal(sources[0].latency_total, '60');
  assert.equal(byModel.length, 1);
  assert.equal(byModel[0].model_name, 'Included model');
  assert.equal(byModel[0].requests, '4');
  assert.deepEqual(Array.from(bySourceModel, row => ({ ...row })), [{
    request_source: 'codex', model_id: 'included', model_name: 'Included model', requests: '4', tokens: '30', cost: '0.75',
  }]);
  assert.deepEqual(Array.from(byApiKey, row => ({ ...row })), [{
    key_id: 1, key_name: 'Visible key', key_prefix: 'test-key', requests: '3', tokens: '20', cached_tokens: '4', cost: '0.25',
  }]);
  assert.deepEqual(Array.from(dailyBySource, row => [row.date, row.request_source, row.requests]), [
    ['2025-08-01', 'codex', '3'], ['2025-08-02', 'codex', '1'],
  ]);
  const unfiltered = await fetchArchivedUserOverview(options, client);
  assert.equal(unfiltered.daily[0].requests, '15');
  assert.deepEqual(Array.from(unfiltered.bySourceModel, row => [row.request_source, row.model_id, row.model_name, row.requests]), [
    ['unknown', 'included', 'Included model', '8'], ['codex', 'included', 'Included model', '4'], ['codex', 'other', null, '4'],
  ]);
  const removedModel = await fetchArchivedUserOverview({ ...options, modelId: 'other' }, client);
  assert.equal(removedModel.daily[0].requests, '4');
  assert.equal(removedModel.byModel[0].model_name, null);
  assert.equal(removedModel.byApiKey.length, 0);
  assert.equal((await fetchArchivedUserOverview({ ...options, modelId: 'other', teamId: 9 }, client)).daily.length, 0);
  const mixed = await fetchArchivedUserOverview({ ...options, start: '2025-07-31' }, client);
  assert.deepEqual(mixed.daily.map(row => [row.date, row.requests]), [
    ['2025-07-31', '1'], ['2025-08-01', '15'], ['2025-08-02', '1'],
  ]);
  const purged = await fetchArchivedUserOverview({ ...options, legacy: null }, client);
  assert.equal(purged.daily[0].requests, '2');

  await client.query(`INSERT INTO usage_purged_daily_agg (agg_date, user_id, model_id, api_key_id, request_source,
    request_count, tokens_used, prompt_tokens, completion_tokens, cached_tokens, cost, latency_sum, latency_count, weighted_tokens)
    VALUES ('2025-08-01', 41, 'included', 1, 'opencode', 1, 7, 5, 2, 0, 0.25, 30, 1, 7)`);
  const withLateUsage = await fetchArchivedUserOverview(options, client);
  assert.equal(withLateUsage.daily[0].requests, '16');
  assert.equal(withLateUsage.daily[0].latency_total, '90');
  const lateSource = await fetchArchivedUserOverview({ ...options, requestSource: 'opencode' }, client);
  assert.equal(lateSource.daily[0].requests, '1');

  await client.query(`CREATE TEMP TABLE usage_records (id bigint, created_at timestamp, user_id int,
    model_id text, api_key_id int, request_source text, tokens_used bigint, cached_tokens bigint,
    weighted_tokens bigint, cost numeric, latency_ms integer, prompt_tokens bigint, completion_tokens bigint);
    INSERT INTO usage_records VALUES
      (1, '2025-08-01 09:00', 41, 'included', 1, 'codex'),
      (2, '2025-08-01 10:00', 41, 'included', 1, 'hermes'),
      (3, '2025-08-01 11:00', 41, 'included', 4, 'codex'),
      (4, '2025-08-01 12:00', 41, 'included', 1, ''),
      (5, '2025-08-03 09:00', 41, 'included', 1, 'codex')`);
  const detailParams = [41];
  const detailFilter = usageDetailDateFilter(detailParams, { ...options, legacy: withLateUsage.legacy });
  const { rows: detail } = await client.query(`SELECT id FROM usage_records u WHERE u.user_id = $1 AND ${detailFilter}
    ORDER BY id`, detailParams);
  assert.deepEqual(detail.map(row => row.id), ['2', '3']);

  await client.query(`UPDATE usage_daily_agg SET tracks_requests = TRUE
    WHERE agg_date = '2025-08-01' AND user_id = 41 AND model_id = 'included' AND api_key_id = 1 AND request_source = 'codex';
    INSERT INTO usage_daily_snapshot_records VALUES (1);
    INSERT INTO usage_purged_snapshot_overlap SELECT * FROM usage_purged_daily_agg
    WHERE agg_date = '2025-08-01' AND request_source = 'codex';
    INSERT INTO usage_records (id, created_at, user_id, model_id, api_key_id, request_source, tokens_used, latency_ms)
    VALUES (6, '2025-08-01 13:00', 41, 'included', 1, 'codex', 13, 70)`);
  const readDetail = () => client.query(`SELECT id FROM usage_records u WHERE u.user_id = $1 AND ${detailFilter}
    ORDER BY id`, detailParams);
  assert.deepEqual((await readDetail()).rows.map(row => row.id), ['2', '3', '6']);
  const beforePurge = await fetchArchivedUserOverview(options, client);
  assert.equal(beforePurge.daily[0].requests, '16');

  await archivePurgedUsage(client, [1, 6]);
  await client.query('DELETE FROM usage_records WHERE id IN (1, 6)');
  assert.deepEqual((await readDetail()).rows.map(row => row.id), ['2', '3']);
  const afterPurge = await fetchArchivedUserOverview(options, client);
  assert.equal(afterPurge.daily[0].requests, '17');
  assert.equal(Number(afterPurge.daily[0].tokens) - Number(beforePurge.daily[0].tokens), 13);
  assert.equal(Number(afterPurge.daily[0].latency_total) - Number(beforePurge.daily[0].latency_total), 70);
  await client.query(`INSERT INTO usage_purged_snapshot_overlap
    SELECT agg_date, unrelated_user, model_id, api_key_id, request_source, request_count, tokens_used,
      cached_tokens, weighted_tokens, cost, latency_sum, latency_count, prompt_tokens, completion_tokens
    FROM usage_purged_snapshot_overlap CROSS JOIN generate_series(1000, 5999) AS unrelated_user;
    ANALYZE usage_purged_snapshot_overlap`);
  const { rows: [indexedPlan] } = await client.query(`EXPLAIN (ANALYZE, COSTS OFF, FORMAT JSON) ${sql}`, params);
  function usesOverlapIndex(node) {
    return node['Index Name'] === 'idx_usage_purged_overlap_user_date' || (node.Plans ?? []).some(usesOverlapIndex);
  }
  assert.ok(usesOverlapIndex(indexedPlan['QUERY PLAN'][0].Plan));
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
    if (!sql.startsWith('SELECT to_regclass')) queries.push({ sql, params });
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

test('回填在同一切片重试健康检查，两次失败不访问归档库', async () => {
  const calls = [];
  const statuses = [503, 200, 503, 503, 503, 503];
  const { backfillDailyAgg } = loadUsageAgg({ async query(sql, params) {
    if (sql.startsWith('SELECT to_regclass')) return { rows: [{ available: false }] };
    assert.match(sql, /AS groups/);
    calls.push([...params]);
    return { rows: [{ groups: 1, rows: '2' }] };
  } }, () => {
    const status = statuses.shift();
    calls.push(status);
    return status;
  });
  const range = { startDate: '2025-01-31', endDate: '2025-02-01', batchIntervalMs: 0 };
  assert.deepEqual({ ...await backfillDailyAgg({ ...range, dryRun: true }) }, {
    aggregated: 2, months: 2, dryRun: true, aborted: true,
  });
  assert.deepEqual(calls.splice(0), [503, 200, ['2025-01-31', '2025-01-31'], 503, 503]);

  assert.deepEqual({ ...await backfillDailyAgg(range) }, {
    aggregated: 0, months: 2, dryRun: false, aborted: true,
  });
  assert.deepEqual(calls, [503, 503]);
});

test('每日补跑自动初始化空归档，跳过空档和今天，健康检查失败时不写入聚合', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'usage-catchup-gaps');
  const client = cluster.track(new Pool({ ...cluster.connection, max: 1, connectionTimeoutMillis: 2000 }));
  await cluster.assertIsolation(client);
  await client.query(`SET DateStyle TO 'German, DMY';
    CREATE TABLE usage_records (
      id bigint PRIMARY KEY, created_at timestamp, user_id integer, provider_id text, model_id text,
      api_key_id integer, request_source text, tokens_used bigint, cached_tokens bigint, weighted_tokens bigint,
      cost numeric, latency_ms integer, prompt_tokens bigint, completion_tokens bigint
    );
    CREATE INDEX ON usage_records (created_at);
    CREATE TABLE usage_message_analysis (usage_id bigint UNIQUE, workspace_path text);
    INSERT INTO usage_records (id, created_at) VALUES (1, '2023-06-01'), (2, '2025-12-30'), (3, '2026-01-01');`);
  await ensureProviderUsageHistory(client);
  await ensurePurgedUsageHistory(client);
  await client.query(`INSERT INTO usage_records (id, created_at, user_id) VALUES
    (4, '2022-01-01', 5), (5, '2022-01-01', 5), (6, '2025-12-31', 5), (7, '2025-12-31', 5)`);
  await withTransaction(client, async transaction => {
    await archivePurgedUsage(transaction, [4, 6]);
    await transaction.query('DELETE FROM usage_records WHERE id IN (4, 6)');
  });
  const statuses = [503, 503, 503, 200, 200];
  const probes = [];
  const { runDailyAggCatchup, backfillDailyAgg } = loadUsageAgg({ async query(sql, params) {
    if (sql.includes('GROUP BY created_at::date ORDER BY created_at::date')) probes.push([...params]);
    return client.query(sql, params);
  }, connect: client.connect.bind(client) }, () => statuses.shift());
  const dates = async () => (await client.query("SELECT to_char(agg_date, 'YYYY-MM-DD') AS date FROM usage_daily_agg ORDER BY agg_date")).rows.map(row => row.date);

  assert.equal((await client.query("SELECT to_regclass('usage_daily_agg') AS table_name")).rows[0].table_name, null);
  assert.deepEqual({ ...await runDailyAggCatchup() }, { aggregated: 0, aborted: true });
  assert.deepEqual(await dates(), []);
  assert.equal((await client.query('SELECT COUNT(*)::int AS total FROM provider_usage_archived')).rows[0].total, 0);
  assert.deepEqual(probes.splice(0), [['2026-01-01']]);

  assert.deepEqual({ ...await runDailyAggCatchup() }, { aggregated: 2, aborted: false });
  assert.deepEqual(await dates(), ['2023-06-01', '2025-12-30']);
  assert.deepEqual(probes.splice(0), [['2026-01-01']]);
  assert.deepEqual({ ...await runDailyAggCatchup() }, { aggregated: 0, aborted: false });
  assert.deepEqual(probes.splice(0), [['2026-01-01']]);
  assert.deepEqual(statuses, []);

  await client.query(`INSERT INTO usage_records (id, created_at, user_id) VALUES
    (8, '2025-12-28 23:59:59.999999', 1), (9, '2025-12-31', 1),
    (10, '2025-12-30', 0), (11, '2025-12-27', 0);
    INSERT INTO usage_daily_agg (agg_date, request_count) VALUES ('2025-12-27', 1);`);
  statuses.push(200, 200, 200);
  assert.equal((await backfillDailyAgg({ startDate: '2025-12-31', endDate: '2025-12-31' })).aggregated, 1);
  assert.deepEqual({ ...await runDailyAggCatchup() }, { aggregated: 2, aborted: false });
  assert.deepEqual(await dates(), ['2023-06-01', '2025-12-27', '2025-12-28', '2025-12-30', '2025-12-31']);
  assert.deepEqual((await client.query(`SELECT to_char(agg_date, 'YYYY-MM-DD') AS date,
      request_count::int, tracks_requests FROM usage_daily_agg WHERE agg_date >= '2025-12-27' ORDER BY agg_date`)).rows, [
    { date: '2025-12-27', request_count: 1, tracks_requests: false },
    { date: '2025-12-28', request_count: 1, tracks_requests: true },
    { date: '2025-12-30', request_count: 2, tracks_requests: true },
    { date: '2025-12-31', request_count: 1, tracks_requests: true },
  ]);
  assert.deepEqual({ ...await runDailyAggCatchup() }, { aggregated: 0, aborted: false });
  assert.deepEqual(statuses, []);
});
