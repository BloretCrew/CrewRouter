'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const { test } = require('node:test');
const { Client, Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { ensureProviderUsageHistory, archiveProviderUsage, makeProviderUsageSourceSql } = require('../utils/provider-usage-history');
const { ensurePurgedUsageHistory, removeHistoricalSnapshotOrphans, removeHistoricalProviderArchiveOrphans } = require('../utils/purged-usage-history');
const { ensureUsagePurgeIndex } = require('../utils/usage-log-indexes');
const { buildCompressionPlan, expandSessionMessages } = require('../utils/usage-compress-codec');

test('历史用量归档归属回收与迁移标记原子提交，并发启动只执行一次', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'usage-snapshot-orphans');
  const db = cluster.track(new Pool({ ...cluster.connection, max: 2 }));
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL);
    CREATE TABLE usage_records (id bigint PRIMARY KEY);
    INSERT INTO usage_records VALUES (1)`);
  await ensurePurgedUsageHistory(db);
  await ensureProviderUsageHistory(db);
  await db.query(`INSERT INTO usage_daily_snapshot_records VALUES (1), (2);
    ALTER TABLE usage_records RENAME TO unavailable_usage_records`);
  await assert.rejects(removeHistoricalSnapshotOrphans(db), { code: '42P01' });
  assert.equal((await db.query('SELECT key FROM settings')).rowCount, 0);
  assert.equal((await db.query('SELECT usage_id FROM usage_daily_snapshot_records')).rowCount, 2);
  await db.query('ALTER TABLE unavailable_usage_records RENAME TO usage_records');

  const removed = await Promise.all([removeHistoricalSnapshotOrphans(db), removeHistoricalSnapshotOrphans(db)]);
  assert.deepEqual(removed.sort(), [0, 1]);
  assert.deepEqual((await db.query('SELECT usage_id FROM usage_daily_snapshot_records')).rows, [{ usage_id: '1' }]);
  assert.equal((await db.query('SELECT key FROM settings')).rowCount, 1);
  assert.equal(await removeHistoricalSnapshotOrphans(db), 0);

  await db.query(`INSERT INTO provider_usage_archived (usage_id) VALUES (1), (2);
    INSERT INTO provider_usage_daily_agg (agg_date, user_id, provider_id, model_id, api_key_id,
      request_source, workspace_path, request_count, tokens_used)
    VALUES ('2025-01-01', 1, 'p', 'm', 1, 'codex', '/project', 2, 30);`);
  await db.query('ALTER TABLE usage_records RENAME TO unavailable_usage_records');
  await assert.rejects(removeHistoricalProviderArchiveOrphans(db), { code: '42P01' });
  assert.equal((await db.query('SELECT key FROM settings')).rowCount, 1);
  assert.equal((await db.query('SELECT usage_id FROM provider_usage_archived')).rowCount, 2);
  await db.query('ALTER TABLE unavailable_usage_records RENAME TO usage_records');

  const removedProvider = await Promise.all([
    removeHistoricalProviderArchiveOrphans(db), removeHistoricalProviderArchiveOrphans(db),
  ]);
  assert.deepEqual(removedProvider.sort(), [0, 1]);
  assert.deepEqual((await db.query('SELECT usage_id FROM provider_usage_archived')).rows, [{ usage_id: '1' }]);
  assert.deepEqual((await db.query('SELECT request_count, tokens_used FROM provider_usage_daily_agg')).rows,
    [{ request_count: '2', tokens_used: '30' }]);
  assert.equal((await db.query('SELECT key FROM settings')).rowCount, 2);
  assert.equal(await removeHistoricalProviderArchiveOrphans(db), 0);
});

function loadUsagePurge(client, onCandidates, query = client.query.bind(client), release = () => {}, clock = Date) {
  const filename = require.resolve('../utils/usage-purge');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const dependencies = {
    '../models/database': { pool: { query, async connect() {
      return { async query(sql, params) {
        const result = await client.query(sql, params);
        if (onCandidates && sql.includes('ORDER BY u.created_at ASC, u.id ASC')) await onCandidates(result.rows, sql, params);
        return result;
      }, release };
    } } },
    './retention-log': { logRetention() {} },
    './retention-config': { async getRetentionConfig() { return { purgeDays: 1, purgeSizeGb: 0 }; } },
    './retention-health': { async confirmRetentionHealth() { return true; } },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, Date: clock, setTimeout, require: name => dependencies[name] ?? localRequire(name),
  }, { filename });
  return module.exports;
}

test('用量清理回滚失败时丢弃连接，并返回原始删除错误', async () => {
  const deleteError = new Error('delete failed');
  const rollbackError = new Error('rollback failed');
  const calls = [];
  const client = { async query(sql) {
    if (sql === 'BEGIN') { calls.push('begin'); return; }
    if (sql.includes('pg_advisory_xact_lock')) { calls.push('history-lock'); return; }
    if (sql.includes('FOR UPDATE OF u')) { calls.push('lock'); return { rows: [{ id: 1 }] }; }
    if (sql.includes('INSERT INTO provider_usage_archived')) { calls.push('archive'); return { rowCount: 1 }; }
    if (sql.includes('INSERT INTO usage_purged_daily_agg')) { calls.push('archive-metrics'); return { rowCount: 1 }; }
    if (sql.includes('DELETE FROM usage_records')) { calls.push('delete'); throw deleteError; }
    if (sql === 'ROLLBACK') { calls.push('rollback'); throw rollbackError; }
    assert.fail(`Unexpected query: ${sql}`);
  } };
  const { deleteBatch } = loadUsagePurge(client, null, undefined, error => calls.push(error));
  await assert.rejects(deleteBatch('2025-01-02T00:00:00Z', 10), error => error === deleteError);
  assert.deepEqual(calls, ['begin', 'history-lock', 'lock', 'archive', 'archive-metrics', 'delete', 'rollback', rollbackError]);
});

test('清理没有候选记录时不执行 VACUUM', async () => {
  const calls = [];
  const client = { async query(sql) {
    calls.push(sql);
    if (sql.includes('FOR UPDATE OF u')) return { rows: [] };
    assert.ok(sql === 'BEGIN' || sql === 'COMMIT' || sql.includes('pg_advisory_xact_lock'), `Unexpected query: ${sql}`);
  } };
  const { runPurgeOnce } = loadUsagePurge(client);
  assert.equal((await runPurgeOnce()).deleted, 0);
  assert.equal(calls.length, 4);
});

test('批量用量按工作区读取和归档保持计数，并允许数据库使用集合连接', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'provider-workspaces');
  const client = cluster.track(new Client(cluster.connection));
  await client.connect();
  await cluster.assertIsolation(client);
  await client.query(`CREATE TABLE usage_records(id integer PRIMARY KEY, created_at timestamp, user_id integer,
    provider_id text, model_id text, api_key_id integer, request_source text, tokens_used bigint, cost numeric);
    CREATE TABLE usage_message_analysis(usage_id integer UNIQUE REFERENCES usage_records(id), workspace_path text);
    INSERT INTO usage_records
      SELECT id, '2026-01-01', 1, 'provider', 'model', 1, 'codex', 2, 0.25 FROM generate_series(1, 10000) id;
    INSERT INTO usage_message_analysis
      SELECT id, CASE WHEN id % 4 = 0 THEN '  /project  ' WHEN id = 2 THEN '__unknown__' WHEN id <> 6 THEN ' ' END
      FROM generate_series(2, 10000, 2) id;
    ANALYZE usage_records;
    ANALYZE usage_message_analysis`);
  await ensureProviderUsageHistory(client);

  const dates = ['2026-01-01', '2026-01-01'];
  const source = makeProviderUsageSourceSql({ bounded: true });
  const readWorkspaces = `SELECT workspace_path, SUM(request_count)::int AS requests, SUM(tokens_used)::int AS tokens
    FROM ${source} usage GROUP BY workspace_path ORDER BY workspace_path`;
  async function explain(sql, params) {
    const { rows } = await client.query(`EXPLAIN (COSTS OFF, FORMAT JSON) ${sql}`, params);
    return rows[0]['QUERY PLAN'][0].Plan;
  }
  function planHas(plan, matches) {
    return matches(plan) || (plan.Plans ?? []).some(child => planHas(child, matches));
  }
  const workspaceHashJoin = plan => plan['Node Type'] === 'Hash Join' && plan['Hash Cond']?.includes('analysis.usage_id');

  assert.ok(planHas(await explain(readWorkspaces, dates), workspaceHashJoin), '宽范围查询不应逐行探测工作区');
  const expected = [{ workspace_path: '/project', requests: 2500, tokens: 5000 },
    { workspace_path: '__unknown__', requests: 7500, tokens: 15000 }];
  assert.deepEqual((await client.query(readWorkspaces, dates)).rows, expected);
  const filteredSource = makeProviderUsageSourceSql({ bounded: true, includeWorkspace: false, workspaceParam: 3 });
  const filteredTotals = `SELECT SUM(request_count)::int AS requests, SUM(tokens_used)::int AS tokens FROM ${filteredSource} usage`;
  const assertFilteredTotals = async () => {
    for (const { workspace_path, ...totals } of expected) {
      assert.deepEqual((await client.query(filteredTotals, [...dates, workspace_path])).rows, [totals]);
    }
    assert.deepEqual((await client.query(filteredTotals, [...dates, 'missing'])).rows, [{ requests: null, tokens: null }]);
  };
  const filteredPlan = await explain(filteredTotals, [...dates, '/project']);
  assert.ok(planHas(filteredPlan, plan => plan['Relation Name'] === 'usage_message_analysis' && plan.Filter?.includes('/project')),
    '具体工作区应在扫描分析表时筛选，而不是在连接后筛选');
  await assertFilteredTotals();
  const archiveClient = { async query(sql, params) {
    assert.ok(planHas(await explain(sql, params), workspaceHashJoin), '日期归档应能批量连接工作区');
    return client.query(sql, params);
  } };
  assert.deepEqual(await archiveProviderUsage(archiveClient, { start: dates[0], end: dates[1] }), { rows: 2 });
  assert.deepEqual((await client.query(readWorkspaces, dates)).rows, expected);
  await assertFilteredTotals();
});

test('供应商用量归档与清理索引', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'provider-usage-history');
  const client = cluster.track(new Client(cluster.connection));
  await client.connect();
  await cluster.assertIsolation(client);
  const schema = `provider_usage_test_${process.pid}`;
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query("SET timezone TO 'Asia/Shanghai'");
    await client.query(`CREATE TABLE usage_records(id BIGINT PRIMARY KEY,created_at TIMESTAMP,user_id INTEGER,
      provider_id VARCHAR(100),model_id VARCHAR(100),api_key_id INTEGER,request_source TEXT,tokens_used BIGINT,cost NUMERIC)`);
    await client.query('CREATE TABLE usage_message_analysis(usage_id BIGINT UNIQUE,workspace_path TEXT)');
    await ensureProviderUsageHistory(client);
    await ensureProviderUsageHistory(client);
    await client.query(`INSERT INTO usage_records VALUES
      (1,'2026-01-01 00:00',1,'p','m',1,'codex',10,0.25),
      (2,'2026-01-01 23:59',1,'p','m',1,'codex',20,0.5),
      (3,'2026-01-02 00:00',2,'q','n',2,NULL,30,0.75)`);
    await client.query("INSERT INTO usage_message_analysis VALUES(1,'/project'),(2,'/project')");
    const totals = async () => (await client.query(`SELECT SUM(request_count)::int AS requests,SUM(tokens_used)::int AS tokens,SUM(cost)::text AS cost FROM ${makeProviderUsageSourceSql()} s`)).rows[0];
    assert.deepEqual(await totals(), {requests:3,tokens:60,cost:'1.50'});
    await client.query(`CREATE TEMP TABLE archive_insert_attempts (usage_id bigint);
      CREATE FUNCTION count_archive_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO archive_insert_attempts VALUES (NEW.usage_id);
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER count_archive_insert BEFORE INSERT ON provider_usage_archived
      FOR EACH ROW EXECUTE FUNCTION count_archive_insert();`);
    await archiveProviderUsage(client, {start:'2026-01-01',end:'2026-01-01'});
    assert.deepEqual(await archiveProviderUsage(client, {start:'2026-01-01',end:'2026-01-01'}), { rows: 0 });
    const insertAttempts = async () => (await client.query('SELECT usage_id::int FROM archive_insert_attempts ORDER BY usage_id')).rows.map(row => row.usage_id);
    assert.deepEqual(await insertAttempts(), [1, 2], '日期重跑不再尝试插入已归档的请求');
    assert.deepEqual(await totals(), {requests:3,tokens:60,cost:'1.50'});
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM provider_usage_archived')).rows[0].n,2);
    await client.query('BEGIN');
    assert.deepEqual(await archiveProviderUsage(client, { ids: [1, 2, 3, 3, 999] }), { rows: 1 });
    assert.deepEqual(await insertAttempts(), [1, 2, 3], '混合批次仅尝试插入存在且未归档的请求');
    await client.query('ROLLBACK');
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM provider_usage_archived')).rows[0].n,2);
    await client.query('BEGIN');
    await archiveProviderUsage(client, {ids:[1,2,3]});
    await client.query('DELETE FROM usage_records');
    await client.query('COMMIT');
    assert.deepEqual(await totals(), {requests:3,tokens:60,cost:'1.50'});
    const isolated = (await client.query(`SELECT SUM(request_count)::int AS n FROM ${makeProviderUsageSourceSql()} s WHERE user_id=1 AND provider_id='p'`)).rows[0];
    assert.equal(isolated.n,2);
    await client.query("INSERT INTO usage_records VALUES(4,'2026-01-01 22:00',1,'p','m',1,'codex',40,1.0)");
    await client.query("INSERT INTO usage_message_analysis VALUES(4,'/project')");
    await archiveProviderUsage(client,{start:'2026-01-01',end:'2026-01-01'});
    assert.deepEqual(await totals(),{requests:4,tokens:100,cost:'2.50'});
    await client.query(`INSERT INTO usage_records VALUES
      (5,'2026-01-02 01:00',2,'q',NULL,NULL,NULL,1,0),
      (6,'2026-01-02 02:00',2,'q','',0,'',2,0),
      (7,'2026-01-02 03:00',2,'q','',0,'unknown',4,0),
      (8,'2026-01-02 04:00',2,'q','',0,'codex',8,0),
      (9,'2026-01-02 05:00',2,'q','',9,'unknown',16,0)`);
    const filteredSource = makeProviderUsageSourceSql({ bounded: true, modelParam: 3, apiKeyParam: 4, requestSourceParam: 5, includeWorkspace: false });
    const sumFiltered = async (model, key, source) => (await client.query(`SELECT SUM(tokens_used)::int AS total FROM ${filteredSource} usage`,
      ['2026-01-01', '2026-01-02', model, key, source])).rows[0].total;
    assert.equal(await sumFiltered('', 0, 'unknown'), 7);
    assert.equal(await sumFiltered('m', 1, 'codex'), 70);
    assert.equal(await sumFiltered('', 0, 'codex'), 8);
    await archiveProviderUsage(client, { ids: [5, 6] });
    assert.equal(await sumFiltered('', 0, 'unknown'), 7, '混合实时与归档时保持缺失值语义且不重复计数');
    await client.query('DELETE FROM usage_records WHERE id IN (5,6)');
    assert.equal(await sumFiltered('', 0, 'unknown'), 7);
    await client.query(`INSERT INTO usage_records VALUES (10,'2026-01-03 00:01',NULL,NULL,NULL,NULL,'',NULL,NULL);
      INSERT INTO usage_message_analysis VALUES (10,'  /trimmed  ');`);
    const readNormalized = async () => (await client.query(`SELECT agg_date::text AS date, user_id, provider_id, model_id,
      api_key_id, request_source, workspace_path, request_count::int, tokens_used::int, cost::int
      FROM ${makeProviderUsageSourceSql({ bounded: true })} usage`, ['2026-01-03', '2026-01-03'])).rows;
    const liveNormalized = await readNormalized();
    assert.deepEqual(liveNormalized, [{ date: '2026-01-03', user_id: 0, provider_id: '', model_id: '', api_key_id: 0,
      request_source: 'unknown', workspace_path: '/trimmed', request_count: 1, tokens_used: 0, cost: 0 }]);
    await archiveProviderUsage(client, { ids: [10] });
    assert.deepEqual(await readNormalized(), liveNormalized);
    await client.query(`DROP TRIGGER count_archive_insert ON provider_usage_archived;
      INSERT INTO usage_records VALUES (11,'2026-01-04 12:00',1,'p','m',1,'codex',5,0);`);
    const secondClient = new Client({ ...cluster.connection, options: `-c search_path=${schema} -c timezone=Asia/Shanghai` });
    try {
      await secondClient.connect();
      const date = { start: '2026-01-04', end: '2026-01-04' };
      const concurrent = await Promise.all([archiveProviderUsage(client, date), archiveProviderUsage(secondClient, date)]);
      assert.equal(concurrent.reduce((count, result) => count + result.rows, 0), 1);
      assert.equal((await client.query("SELECT request_count::int FROM provider_usage_daily_agg WHERE agg_date = '2026-01-04'")).rows[0].request_count, 1);
    } finally {
      await secondClient.end();
    }
    await client.query(`ALTER TABLE usage_records ADD COLUMN plugin_meta jsonb;
      DELETE FROM usage_message_analysis WHERE usage_id NOT IN (SELECT id FROM usage_records);
      ALTER TABLE usage_message_analysis ADD FOREIGN KEY (usage_id) REFERENCES usage_records(id) ON DELETE CASCADE;
      INSERT INTO usage_records VALUES
        (12,'2025-01-01 01:00',1,'p','m',1,'codex',9,1,NULL),
        (13,'2025-01-01 02:00',1,'p','m',1,'codex',7,2,NULL),
        (14,'2025-01-01 03:00',1,'p','m',1,'codex',8,1,'{"attribution":{"sessionId":"pending"}}');
      INSERT INTO usage_message_analysis VALUES (12,'/purge');
      CREATE FUNCTION reject_usage_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'test purge failure';
      END;
      $$;
      CREATE TRIGGER reject_usage_delete BEFORE DELETE ON usage_records
      FOR EACH ROW WHEN (OLD.id = 12) EXECUTE FUNCTION reject_usage_delete();`);
    const { deleteBatch } = loadUsagePurge(client);
    await client.query(`ALTER TABLE usage_records ADD COLUMN messages jsonb, ADD COLUMN storage_mode text,
      ADD COLUMN delta_seq int, ADD COLUMN delta_base int,
      ADD COLUMN cached_tokens bigint, ADD COLUMN weighted_tokens bigint,
      ADD COLUMN latency_ms integer, ADD COLUMN prompt_tokens bigint, ADD COLUMN completion_tokens bigint;
      UPDATE usage_records SET cached_tokens = 2, weighted_tokens = 11, latency_ms = 20, prompt_tokens = 6, completion_tokens = 3 WHERE id = 12;
      UPDATE usage_records SET cached_tokens = 1, weighted_tokens = 8, prompt_tokens = 4, completion_tokens = 3 WHERE id = 13`);
    await ensurePurgedUsageHistory(client);
    await client.query('INSERT INTO usage_daily_snapshot_records VALUES (12), (14)');
    const snapshotIds = async () => (await client.query('SELECT usage_id FROM usage_daily_snapshot_records ORDER BY usage_id'))
      .rows.map(row => row.usage_id);
    const purgedMetrics = async () => (await client.query(`SELECT request_count::int, tokens_used::int, cached_tokens::int,
      weighted_tokens::int, cost::int, latency_sum::int, latency_count::int, prompt_tokens::int, completion_tokens::int
      FROM usage_purged_daily_agg WHERE agg_date = '2025-01-01'`)).rows;
    await archiveProviderUsage(client, { ids: [13] });
    await assert.rejects(deleteBatch('2025-01-02T00:00:00Z', 10), /test purge failure/);
    assert.equal((await client.query('SELECT usage_id::int FROM usage_message_analysis WHERE usage_id = 12')).rows[0].usage_id, 12);
    assert.deepEqual((await client.query('SELECT usage_id::int FROM provider_usage_archived WHERE usage_id IN (12,13)')).rows, [{ usage_id: 13 }]);
    assert.deepEqual(await purgedMetrics(), []);
    assert.deepEqual(await snapshotIds(), ['12', '14']);
    await client.query('DROP TRIGGER reject_usage_delete ON usage_records');
    await client.query(`CREATE TRIGGER reject_provider_membership_delete BEFORE DELETE ON provider_usage_archived
      FOR EACH ROW WHEN (OLD.usage_id = 13) EXECUTE FUNCTION reject_usage_delete();`);
    await assert.rejects(deleteBatch('2025-01-02T00:00:00Z', 10), /test purge failure/);
    assert.equal((await client.query('SELECT id FROM usage_records WHERE id IN (12,13)')).rowCount, 2);
    assert.equal((await client.query('SELECT usage_id FROM usage_message_analysis WHERE usage_id = 12')).rowCount, 1);
    assert.deepEqual((await client.query('SELECT usage_id FROM provider_usage_archived WHERE usage_id IN (12,13)')).rows, [{ usage_id: '13' }]);
    assert.deepEqual(await purgedMetrics(), []);
    assert.deepEqual(await snapshotIds(), ['12', '14']);
    await client.query('DROP TRIGGER reject_provider_membership_delete ON provider_usage_archived');
    assert.deepEqual(await deleteBatch('2025-01-02T00:00:00Z', 10), { deleted: 2, analysisDeleted: 1 });
    assert.deepEqual(await snapshotIds(), ['14']);
    assert.equal((await client.query('SELECT usage_id FROM provider_usage_archived WHERE usage_id IN (12,13)')).rowCount, 0);
    const purged = (await client.query("SELECT workspace_path, tokens_used::int FROM provider_usage_daily_agg WHERE agg_date = '2025-01-01' ORDER BY tokens_used")).rows;
    assert.deepEqual(purged, [{ workspace_path: '__unknown__', tokens_used: 7 }, { workspace_path: '/purge', tokens_used: 9 }]);
    assert.deepEqual(await purgedMetrics(), [{ request_count: 2, tokens_used: 16, cached_tokens: 3, weighted_tokens: 19,
      cost: 3, latency_sum: 20, latency_count: 1, prompt_tokens: 10, completion_tokens: 6 }]);
    await client.query(`INSERT INTO usage_records (id, created_at, user_id, provider_id, model_id, api_key_id, request_source, tokens_used, latency_ms)
      VALUES (15, '2025-01-01 05:00', 1, 'p', 'm', 1, 'codex', 5, 40)`);
    assert.deepEqual(await deleteBatch('2025-01-02T00:00:00Z', 10), { deleted: 1, analysisDeleted: 0 });
    assert.deepEqual({ ...await deleteBatch('2025-01-02T00:00:00Z', 10) }, { deleted: 0, analysisDeleted: 0 });
    assert.deepEqual(await purgedMetrics(), [{ request_count: 3, tokens_used: 21, cached_tokens: 3, weighted_tokens: 19,
      cost: 3, latency_sum: 60, latency_count: 2, prompt_tokens: 10, completion_tokens: 6 }]);
    assert.equal((await client.query('SELECT id FROM usage_records WHERE id = 14')).rowCount, 1);
    await client.query(`INSERT INTO usage_records (id, created_at, user_id, provider_id, model_id, api_key_id, request_source, tokens_used, cost, plugin_meta) VALUES
      (2147483648,'2025-01-02 01:00',1,'p','m',1,'codex',4,1,NULL),
      (2147483649,'2025-01-02 02:00',1,'p','m',1,'codex',6,1,NULL);
      INSERT INTO usage_message_analysis VALUES (2147483648,'/bigint'),(2147483649,'/bigint');
      CREATE FUNCTION skip_usage_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RETURN NULL;
      END;
      $$;
      CREATE TRIGGER skip_usage_delete BEFORE DELETE ON usage_records
      FOR EACH ROW WHEN (OLD.id = 2147483649) EXECUTE FUNCTION skip_usage_delete()`);
    const bigintCutoff = '2025-01-03T00:00:00Z';
    await assert.rejects(deleteBatch(bigintCutoff, 10), /用量清理删除数量与锁定数量不一致/);
    assert.equal((await client.query('SELECT id FROM usage_records WHERE id >= 2147483648')).rowCount, 2);
    assert.equal((await client.query('SELECT usage_id FROM usage_message_analysis WHERE usage_id >= 2147483648')).rowCount, 2);
    assert.equal((await client.query('SELECT usage_id FROM provider_usage_archived WHERE usage_id >= 2147483648')).rowCount, 0);
    await client.query('DROP TRIGGER skip_usage_delete ON usage_records');
    assert.deepEqual(await deleteBatch(bigintCutoff, 10), { deleted: 2, analysisDeleted: 2 });
    assert.equal((await client.query('SELECT usage_id FROM provider_usage_archived WHERE usage_id >= 2147483648')).rowCount, 0);
    assert.equal((await client.query("SELECT tokens_used::int FROM provider_usage_daily_agg WHERE agg_date = '2025-01-02' AND workspace_path = '/bigint'")).rows[0].tokens_used, 10);
    await client.query(`INSERT INTO usage_records (id, created_at, user_id, provider_id, model_id, api_key_id, request_source, tokens_used, cost, plugin_meta)
      SELECT id, '2024-01-01'::timestamp + id * interval '1 minute', 1, 'p', 'm', 1, 'codex', 1, 0, NULL
      FROM generate_series(21, 24) id;
      UPDATE usage_records SET plugin_meta = '{"attribution":{"sessionId":"finished","archived":true}}' WHERE id IN (21,22);
      INSERT INTO usage_message_analysis VALUES (21,'/included'),(24,'/outside-limit');`);
    await client.query(`INSERT INTO usage_records (id, created_at, plugin_meta)
      SELECT id, '2023-01-01'::timestamp, '{"attribution":{"sessionId":"pending"}}'::jsonb
      FROM generate_series(100, 4100) id`);
    await ensureUsagePurgeIndex(client);
    await ensureUsagePurgeIndex(client);
    await client.query('ANALYZE usage_records');
    const previewPlans = [];
    const { runPurgeOnce: previewPurge } = loadUsagePurge(client, null, async (sql, params) => {
      const { rows } = await client.query(`EXPLAIN (COSTS OFF) ${sql}`, params);
      previewPlans.push(rows.map(row => row['QUERY PLAN']).join('\n'));
      return client.query(sql, params);
    });
    const preview = await previewPurge({ dryRun: true, batchSize: 2, maxTotalRecords: 3 });
    assert.equal(preview.deleted, 3);
    assert.equal(preview.analysisDeleted, 1);
    assert.equal(preview.candidateSessions, 1);
    assert.equal(preview.estimatedDeletionResult.batches, 2);
    assert.equal(preview.estimatedDeletionResult.stopReason, 'record-limit');
    assert.match(previewPlans[0], /Limit\s*\n\s*->\s*Index Scan using idx_usage_records_purge_v2_created_id/);
    const fullPreview = await previewPurge({ dryRun: true });
    assert.equal(fullPreview.deleted, 10);
    assert.equal(fullPreview.analysisDeleted, 4);
    assert.equal(fullPreview.sessions, 1);
    assert.ok(previewPlans.every(plan => !plan.includes('CTE Scan')));
    assert.equal((await client.query('SELECT id FROM usage_records WHERE id BETWEEN 21 AND 24')).rowCount, 4);
    const lockProbe = new Client({ ...cluster.connection, options: `-c search_path=${schema}` });
    try {
      await lockProbe.connect();
      const batches = [];
      const { runPurgeOnce } = loadUsagePurge(client, async (candidates, sql, params) => {
        const ids = candidates.map(row => Number(row.id));
        batches.push(ids);
        const { rows } = await client.query(`EXPLAIN (COSTS OFF) ${sql}`, params);
        const plan = rows.map(row => row['QUERY PLAN']).join('\n');
        assert.match(plan, /Index Scan using idx_usage_records_purge_v2_created_id/);
        assert.match(plan, /Index Cond: .*created_at </);
        assert.doesNotMatch(plan, /\bSort\b/);
        await assert.rejects(lockProbe.query('SELECT id FROM usage_records WHERE id = ANY($1::bigint[]) FOR UPDATE NOWAIT', [ids]), { code: '55P03' });
      });
      const capped = await runPurgeOnce({ batchSize: 2, maxTotalRecords: 3, batchIntervalMs: 0 });
      assert.equal(capped.deleted, 3);
      assert.equal(capped.analysisDeleted, preview.analysisDeleted);
      assert.deepEqual(batches, [[21, 22], [23]]);
      assert.equal((await client.query('SELECT id FROM usage_records WHERE id = 24')).rowCount, 1);
    } finally {
      await lockProbe.end();
    }

    await client.query(`SET TIME ZONE 'UTC';
      INSERT INTO usage_records (id, created_at, user_id, provider_id, model_id, request_source) VALUES
        (31, '2022-01-01 07:59:59.999999', 1, 'p', 'm', 'codex'),
        (32, '2022-01-01 08:00:00', 1, 'p', 'm', 'codex'),
        (33, '2022-01-01 08:00:00.000001', 1, 'p', 'm', 'codex');`);
    class FixedClock extends Date {
      static now() { return Date.parse('2022-01-02T00:00:00Z'); }
    }
    const { runPurgeOnce } = loadUsagePurge(client, null, undefined, undefined, FixedClock);
    const atBoundary = await runPurgeOnce({ dryRun: true });
    assert.equal(atBoundary.cutoff, '2022-01-01T00:00:00.000Z');
    assert.equal(atBoundary.deleted, 1);
    assert.equal((await runPurgeOnce()).deleted, 1);
    assert.deepEqual((await client.query('SELECT id FROM usage_records WHERE id BETWEEN 31 AND 33 ORDER BY id')).rows,
      [{ id: '32' }, { id: '33' }]);

    const compressed = Array.from({ length: 21 }, (_, index) => ({ id: 41 + index, messages: ['prefix', 'shared', index] }));
    await client.query(`INSERT INTO usage_records (id, created_at, user_id, provider_id, model_id, api_key_id,
      request_source, tokens_used, plugin_meta, messages, storage_mode, delta_seq, delta_base)
      SELECT id, '2021-01-01'::timestamp + id * interval '1 minute', 1, 'p', 'm', 1, 'codex', id,
        '{"attribution":{"sessionId":"trimmed","archived":true}}', messages, storage_mode, delta_seq, delta_base
      FROM jsonb_to_recordset($1::jsonb) AS plan(id bigint, messages jsonb, storage_mode text, delta_seq int, delta_base int)
    `, [JSON.stringify(buildCompressionPlan(compressed))]);
    await client.query(`INSERT INTO usage_records (id, created_at, plugin_meta, messages)
      VALUES (62, '2021-01-01 00:58:30', '{"attribution":{"sessionId":"trimmed"}}', '["late write"]')`);
    const readCompressed = async () => (await client.query(`SELECT id, messages, storage_mode, delta_seq, delta_base
      FROM usage_records WHERE id BETWEEN 41 AND 61 ORDER BY id`)).rows;
    await client.query(`CREATE TRIGGER reject_anchor_delete BEFORE DELETE ON usage_records
      FOR EACH ROW WHEN (OLD.id = 41) EXECUTE FUNCTION reject_usage_delete()`);
    await assert.rejects(deleteBatch('2022-01-01T00:00:00Z', 1), /test purge failure/);
    assert.deepEqual((await readCompressed()).map(row => row.storage_mode), ['full', ...Array(20).fill('delta')]);
    await client.query('DROP TRIGGER reject_anchor_delete ON usage_records');
    assert.deepEqual(await deleteBatch('2020-12-31T16:59:00Z', 50), { deleted: 18, analysisDeleted: 0 });
    const survivors = await readCompressed();
    assert.deepEqual(survivors.map(row => [row.storage_mode, row.delta_seq, row.delta_base]),
      [['full', 19, null], ['delta', 20, 2], ['delta', 21, 2]]);
    assert.deepEqual(expandSessionMessages(survivors), compressed.slice(18).map(row => row.messages));
    assert.deepEqual(await deleteBatch('2022-01-01T00:00:00Z', 2), { deleted: 2, analysisDeleted: 0 });
    assert.deepEqual((await readCompressed()).map(row => row.messages), [compressed.at(-1).messages]);
    assert.deepEqual((await client.query('SELECT messages FROM usage_records WHERE id = 62')).rows, [{ messages: ['late write'] }]);
    console.log('PASS provider usage archive: idempotence, rollback, Shanghai dates, isolation, purge continuity, late arrivals');
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  }
});

test('旧归档索引迁移后完整保留超长工作区并可重复聚合', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'provider-long-path');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE usage_records(id bigint PRIMARY KEY, created_at timestamp, user_id integer,
      provider_id text, model_id text, api_key_id integer, request_source text, tokens_used bigint, cost numeric);
    CREATE TABLE usage_message_analysis(usage_id bigint UNIQUE, workspace_path text);
    CREATE TABLE provider_usage_daily_agg (
      agg_date date NOT NULL, user_id integer NOT NULL, provider_id varchar(100) NOT NULL,
      model_id varchar(100) NOT NULL, api_key_id integer NOT NULL, request_source text NOT NULL,
      workspace_path text NOT NULL, request_count bigint NOT NULL DEFAULT 0, tokens_used bigint NOT NULL DEFAULT 0,
      cost numeric NOT NULL DEFAULT 0,
      PRIMARY KEY (agg_date,user_id,provider_id,model_id,api_key_id,request_source,workspace_path));
    INSERT INTO provider_usage_daily_agg VALUES ('2026-01-01',1,'p','m',1,'codex','/legacy',2,8,0.5);
    INSERT INTO usage_records VALUES
      (1,'2026-01-02',1,'p','m',1,'codex',3,0.25),
      (2,'2026-01-02',1,'p','m',1,'codex',4,0.5),
      (3,'2026-01-03',1,'p','m',1,'codex',5,0.75)`);
  const prefix = require('node:crypto').randomBytes(9000).toString('hex') + '中文';
  const paths = [prefix + 'a', prefix + 'b'];
  await db.query('INSERT INTO usage_message_analysis VALUES (1,$1),(2,$2),(3,$1)', paths);
  await assert.rejects(db.query(`INSERT INTO provider_usage_daily_agg VALUES
    ('2026-01-02',1,'p','m',1,'codex',$1,1,3,0.25)`, [paths[0]]), { code: '54000' });
  await ensureProviderUsageHistory(db);
  await ensureProviderUsageHistory(db);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='provider_usage_daily_agg'::regclass AND contype='p'")).rows[0].n, 0);
  assert.deepEqual(await archiveProviderUsage(db, { start: '2026-01-02', end: '2026-01-02' }), { rows: 2 });
  assert.deepEqual(await archiveProviderUsage(db, { start: '2026-01-02', end: '2026-01-02' }), { rows: 0 });
  assert.deepEqual(await archiveProviderUsage(db, { ids: [3] }), { rows: 1 });
  const result = await db.query(`SELECT agg_date::text, workspace_path, request_count::int, tokens_used::int, cost::text
    FROM provider_usage_daily_agg ORDER BY agg_date, workspace_path`);
  assert.equal(result.rowCount, 4);
  assert.deepEqual(result.rows[0], { agg_date: '2026-01-01', workspace_path: '/legacy', request_count: 2, tokens_used: 8, cost: '0.5' });
  assert.deepEqual(result.rows.slice(1).map(row => [row.agg_date, row.workspace_path, row.tokens_used]), [
    ['2026-01-02', paths[0], 3], ['2026-01-02', paths[1], 4], ['2026-01-03', paths[0], 5],
  ]);
  const filtered = makeProviderUsageSourceSql({ bounded: true, workspaceParam: 3 });
  const totals = await db.query(`SELECT sum(request_count)::int AS requests, sum(tokens_used)::int AS tokens,
    sum(cost)::text AS cost FROM ${filtered} usage`, ['2026-01-02', '2026-01-03', paths[0]]);
  assert.deepEqual(totals.rows[0], { requests: 2, tokens: 8, cost: '1.00' });
});

test('摘要碰撞使归档原子失败并保留原路径和归属', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'provider-collision');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE SCHEMA collision_test;
    SET search_path TO collision_test,pg_catalog;
    CREATE FUNCTION md5(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'forced-collision'::text $$;
    CREATE TABLE usage_records(id bigint PRIMARY KEY, created_at timestamp, user_id integer,
      provider_id text, model_id text, api_key_id integer, request_source text, tokens_used bigint, cost numeric);
    CREATE TABLE usage_message_analysis(usage_id bigint UNIQUE, workspace_path text);
    INSERT INTO usage_records VALUES (1,'2026-01-01',1,'p','m',1,'codex',2,0.25),
      (2,'2026-01-01',1,'p','m',1,'codex',3,0.5);
    INSERT INTO usage_message_analysis VALUES (1,'/first'),(2,'/second')`);
  await ensureProviderUsageHistory(db);
  await archiveProviderUsage(db, { ids: [1] });
  await assert.rejects(archiveProviderUsage(db, { ids: [2] }), { code: '23502' });
  assert.deepEqual((await db.query('SELECT usage_id::int FROM provider_usage_archived ORDER BY usage_id')).rows, [{ usage_id: 1 }]);
  assert.deepEqual((await db.query('SELECT workspace_path, request_count::int, tokens_used::int FROM provider_usage_daily_agg')).rows,
    [{ workspace_path: '/first', request_count: 1, tokens_used: 2 }]);
});

test('迁移遭遇已有路径摘要碰撞时保留旧索引与全部历史数据', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'provider-migrate-fail');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE SCHEMA migration_failure;
    SET search_path TO migration_failure,pg_catalog;
    CREATE FUNCTION md5(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'forced-collision'::text $$;
    CREATE TABLE provider_usage_daily_agg (
      agg_date date NOT NULL, user_id integer NOT NULL, provider_id varchar(100) NOT NULL,
      model_id varchar(100) NOT NULL, api_key_id integer NOT NULL, request_source text NOT NULL,
      workspace_path text NOT NULL, request_count bigint NOT NULL DEFAULT 0, tokens_used bigint NOT NULL DEFAULT 0,
      cost numeric NOT NULL DEFAULT 0,
      PRIMARY KEY (agg_date,user_id,provider_id,model_id,api_key_id,request_source,workspace_path));
    INSERT INTO provider_usage_daily_agg VALUES
      ('2026-01-01',1,'p','m',1,'codex','/first',1,2,0.25),
      ('2026-01-01',1,'p','m',1,'codex','/second',1,3,0.5)`);
  await assert.rejects(ensureProviderUsageHistory(db), { code: '23505' });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='provider_usage_daily_agg'::regclass AND contype='p'")).rows[0].n, 1);
  assert.equal((await db.query("SELECT to_regclass('provider_usage_daily_agg_workspace_key') AS name")).rows[0].name, null);
  assert.deepEqual((await db.query('SELECT workspace_path, tokens_used::int FROM provider_usage_daily_agg ORDER BY workspace_path')).rows,
    [{ workspace_path: '/first', tokens_used: 2 }, { workspace_path: '/second', tokens_used: 3 }]);
});
