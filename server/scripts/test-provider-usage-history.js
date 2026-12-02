'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const { Client } = require('pg');
const { ensureProviderUsageHistory, archiveProviderUsage, makeProviderUsageSourceSql } = require('../utils/provider-usage-history');
const { ensureUsagePurgeIndex } = require('../utils/usage-log-indexes');

function loadUsagePurge(client, onCandidates, query = client.query.bind(client)) {
  const filename = require.resolve('../utils/usage-purge');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const dependencies = {
    '../models/database': { pool: { query, async connect() {
      return { async query(sql, params) {
        const result = await client.query(sql, params);
        if (onCandidates && sql.includes('ORDER BY u.created_at ASC, u.id ASC')) await onCandidates(result.rows, sql, params);
        return result;
      }, release() {} };
    } } },
    './retention-log': { logRetention() {} },
    './usage-agg': { async getRetentionConfig() { return { purgeDays: 1, purgeSizeGb: 0 }; }, async isHealthy() { return true; } },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, setTimeout, require: name => dependencies[name] ?? localRequire(name),
  }, { filename });
  return module.exports;
}

async function main() {
  const url = process.env.QUOTA_TEST_DATABASE_URL;
  if (!url) throw new Error('设置 QUOTA_TEST_DATABASE_URL 为隔离测试库');
  const parsed = new URL(url);
  assert(['127.0.0.1','localhost'].includes(parsed.hostname));
  assert(parsed.pathname.startsWith('/crewrouter_quota_test'));
  const client = new Client({ connectionString: url });
  await client.connect();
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
    const secondClient = new Client({ connectionString: url, options: `-c search_path=${schema} -c timezone=Asia/Shanghai` });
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
    await assert.rejects(deleteBatch('2025-01-02T00:00:00Z', 10), /test purge failure/);
    assert.equal((await client.query('SELECT usage_id::int FROM usage_message_analysis WHERE usage_id = 12')).rows[0].usage_id, 12);
    assert.equal((await client.query('SELECT usage_id FROM provider_usage_archived WHERE usage_id IN (12,13)')).rowCount, 0);
    await client.query('DROP TRIGGER reject_usage_delete ON usage_records');
    assert.deepEqual(await deleteBatch('2025-01-02T00:00:00Z', 10), { deleted: 2, analysisDeleted: 1 });
    const purged = (await client.query("SELECT workspace_path, tokens_used::int FROM provider_usage_daily_agg WHERE agg_date = '2025-01-01' ORDER BY tokens_used")).rows;
    assert.deepEqual(purged, [{ workspace_path: '__unknown__', tokens_used: 7 }, { workspace_path: '/purge', tokens_used: 9 }]);
    assert.equal((await client.query('SELECT id FROM usage_records WHERE id = 14')).rowCount, 1);
    await client.query(`INSERT INTO usage_records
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
    assert.match(previewPlans[0], /Limit\s*\n\s*->\s*Index Scan using idx_usage_records_purge_created_id/);
    const fullPreview = await previewPurge({ dryRun: true });
    assert.equal(fullPreview.deleted, 10);
    assert.equal(fullPreview.analysisDeleted, 4);
    assert.equal(fullPreview.sessions, 1);
    assert.ok(previewPlans.every(plan => !plan.includes('CTE Scan')));
    assert.equal((await client.query('SELECT id FROM usage_records WHERE id BETWEEN 21 AND 24')).rowCount, 4);
    const lockProbe = new Client({ connectionString: url, options: `-c search_path=${schema}` });
    try {
      await lockProbe.connect();
      const batches = [];
      const { runPurgeOnce } = loadUsagePurge(client, async (candidates, sql, params) => {
        const ids = candidates.map(row => Number(row.id));
        batches.push(ids);
        const { rows } = await client.query(`EXPLAIN (COSTS OFF) ${sql}`, params);
        const plan = rows.map(row => row['QUERY PLAN']).join('\n');
        assert.match(plan, /Index Scan using idx_usage_records_purge_created_id/);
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
    console.log('PASS provider usage archive: idempotence, rollback, Shanghai dates, isolation, purge continuity, late arrivals');
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  }
}
main().catch(error => { console.error(error); process.exitCode=1; });
