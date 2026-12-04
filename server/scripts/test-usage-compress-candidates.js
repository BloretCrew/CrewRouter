'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { Client, Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { ensureUsageCompressionIndex } = require('../utils/usage-log-indexes');
const { expandSessionMessages } = require('../utils/usage-compress-codec');
const { PURGE_ELIGIBILITY } = require('../utils/usage-retention-sql');

function loadCompression(pool, getRetentionConfig) {
  const filename = require.resolve('../utils/usage-compress');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const stubs = { '../models/database': { pool }, '../logger': { error() {} }, './retention-log': { logRetention() {} }, './retention-config': { getRetentionConfig } };
  runInNewContext(readFileSync(filename, 'utf8'), { module, Buffer, setTimeout: queueMicrotask, require: name => stubs[name] ?? localRequire(name) }, { filename });
  return module.exports;
}

function poolOnClient(query) {
  return { query, async connect() { return { query, release() {} }; } };
}

test('压缩候选只扫描一次，按年龄归档允许单条会话', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-candidates');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TEMP TABLE usage_records (id serial, created_at timestamp, plugin_meta jsonb, messages jsonb, user_id int);
    INSERT INTO usage_records (created_at, plugin_meta, messages)
    SELECT NOW() - make_interval(days => age), jsonb_build_object('attribution', jsonb_strip_nulls(
      jsonb_build_object('sessionId', session_id, 'archived', archived))), '[]'::jsonb
    FROM (VALUES ('old', 30, NULL::boolean), ('old', 1, false), ('tied', 30, false), ('tied', 10, NULL),
      ('pending', 2, false), ('pending', 1, NULL), ('archived', 40, true), ('archived', 1, true),
      ('single', 80, false), ('', 80, false), ('', 81, false),
      (NULL, 90, NULL), (NULL, 91, NULL), ('undated-a', NULL, false), ('undated-a', NULL, false),
      ('undated-b', NULL, false), ('undated-b', NULL, false)) input(session_id, age, archived);
    UPDATE usage_records SET created_at = created_at + interval '1 microsecond'
    WHERE plugin_meta->'attribution'->>'sessionId' = 'tied'`);
  let plan;
  let skipOld = false;
  const pages = [];
  const pool = poolOnClient(async (sql, params) => {
    if (sql.includes('HAVING COUNT(*) >=')) {
      const { rows } = await db.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
      plan = rows[0]['QUERY PLAN'][0].Plan;
      const result = await db.query(sql, params);
      pages.push(result.rows.map(row => row.session_id));
      return result;
    }
    if (sql.includes('AS archived') && (params[0].startsWith('undated-') || params[0].startsWith('vanished-') || (skipOld && params[0] === 'old'))) return { rows: [] };
    return db.query(sql, params);
  });
  const { findCompressibleSessions, compressBatch } = loadCompression(pool);
  const collect = async (days, limit) => Array.from(await findCompressibleSessions(days, limit), row => [row.sessionId, row.recordCount]);
  assert.deepEqual(await collect(14, 20), [['single', 1], ['old', 2], ['tied', 2]]);
  assert.deepEqual(await collect(0, 20), [['old', 2], ['tied', 2], ['pending', 2], ['undated-a', 2], ['undated-b', 2]]);
  assert.deepEqual(await collect(14, 1), [['single', 1]]);
  const usageScans = node => Number(node['Relation Name'] === 'usage_records') +
    (node.Plans || []).reduce((sum, child) => sum + usageScans(child), 0);
  assert.equal(usageScans(plan), 1);
  pages.length = 0;
  const capped = await compressBatch(0, { dryRun: true, maxSessions: 2, maxTotalSessions: 3, checkHealth: false });
  assert.equal(capped.sessions, 3);
  assert.equal(capped.batches, 2);
  assert.deepEqual(pages, [['old', 'tied', 'pending']]);
  pages.length = 0;
  const uncapped = await compressBatch(0, { dryRun: true, maxSessions: 1, checkHealth: false });
  assert.equal(uncapped.sessions, 3);
  assert.equal(uncapped.batches, 5);
  assert.deepEqual(pages, [['old', 'tied', 'pending', 'undated-a', 'undated-b']]);
  pages.length = 0;
  skipOld = true;
  const refilled = await compressBatch(0, { dryRun: true, maxSessions: 2, maxTotalSessions: 2, checkHealth: false });
  assert.equal(refilled.sessions, 2);
  assert.deepEqual(pages, [['old', 'tied'], ['pending', 'undated-a', 'undated-b']]);
  await db.query(`INSERT INTO usage_records (created_at, plugin_meta, messages)
    SELECT timestamp '2000-01-01' + n * interval '1 day',
      jsonb_build_object('attribution', jsonb_build_object('sessionId', 'vanished-' || n)), '[]'::jsonb
    FROM generate_series(1, 40) n CROSS JOIN generate_series(1, 2);`);
  pages.length = 0;
  const sparse = await compressBatch(0, { dryRun: true, maxSessions: 2, maxTotalSessions: 2, checkHealth: false });
  assert.equal(sparse.sessions, 2);
  assert.deepEqual(pages.map(page => page.length), [2, 43]);
});

test('压缩时长与大小独立触发，双阈值关闭时仅允许手动执行', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-thresholds');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TEMP TABLE usage_records (id bigint PRIMARY KEY, created_at timestamp, plugin_meta jsonb, messages jsonb, user_id int);
    INSERT INTO usage_records
    SELECT id, NOW() - make_interval(days => age),
      jsonb_build_object('attribution', jsonb_build_object('sessionId', session_id)), '["message"]'
    FROM (VALUES (1, 30, 'old'), (2, 29, 'old'), (3, 2, 'new'), (4, 1, 'new')) input(id, age, session_id)`);

  const config = { compressDays: 14, compressSizeGb: 1 };
  const selected = [];
  const gibibyte = 1024 ** 3;
  let tableSizes = [];
  const { runCompressOnce } = loadCompression(poolOnClient(async (sql, params) => {
    if (sql.includes('pg_total_relation_size')) {
      assert.notEqual(tableSizes.length, 0);
      return { rows: [{ bytes: tableSizes.shift() }] };
    }
    if (sql.includes('AS archived')) selected.push(params[0]);
    return db.query(sql, params);
  }), async () => config);
  const options = { scheduled: true, dryRun: true, checkHealth: false, maxSessions: 1 };

  tableSizes = [gibibyte];
  assert.equal((await runCompressOnce(options)).sessions, 1);
  assert.deepEqual(selected.splice(0), ['old']);

  tableSizes = [gibibyte + 1, gibibyte, Math.floor(gibibyte * 0.9)];
  assert.equal((await runCompressOnce(options)).sessions, 2);
  assert.deepEqual(selected.splice(0), ['old', 'new']);
  assert.deepEqual(tableSizes, []);

  config.compressDays = 0;
  tableSizes = [gibibyte + 1, Math.floor(gibibyte * 0.9)];
  assert.equal((await runCompressOnce(options)).sessions, 1);
  assert.deepEqual(selected.splice(0), ['old']);
  assert.deepEqual(tableSizes, []);
  tableSizes = [gibibyte];
  assert.equal((await runCompressOnce(options)).skipped, 'size-under-threshold');
  config.compressSizeGb = 0;
  assert.equal((await runCompressOnce(options)).skipped, 'disabled');
  assert.deepEqual(selected, []);

  assert.equal((await runCompressOnce({ ...options, scheduled: false })).sessions, 2);
  assert.deepEqual(selected, ['old', 'new']);
});

test('压缩候选按上海时间比较微秒边界，不受数据库会话时区影响', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-age-boundary');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`BEGIN;
    CREATE TEMP TABLE usage_records (id serial, created_at timestamp, plugin_meta jsonb, user_id int);
    INSERT INTO usage_records (created_at, plugin_meta)
    SELECT (NOW() AT TIME ZONE 'Asia/Shanghai') - interval '14 days' + offset_us * interval '1 microsecond',
      jsonb_build_object('attribution', jsonb_build_object('sessionId', session_id))
    FROM (VALUES ('before', -1), ('at', 0), ('after', 1)) boundaries(session_id, offset_us)
    CROSS JOIN generate_series(1, 2);`);
  const { findCompressibleSessions } = loadCompression(db);
  for (const timezone of ['UTC', 'Asia/Shanghai', 'America/New_York']) {
    await db.query("SELECT set_config('TimeZone', $1, true)", [timezone]);
    const sessions = await findCompressibleSessions(14);
    assert.deepEqual(Array.from(sessions, session => [session.sessionId, session.recordCount]), [['before', 2]], timezone);
  }
  await db.query('ROLLBACK');
});

test('同一次压缩的后续候选页沿用起始年龄阈值', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-fixed-cutoff');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TEMP TABLE usage_records (id serial, created_at timestamp, plugin_meta jsonb, user_id int);
    INSERT INTO usage_records (created_at, plugin_meta)
    SELECT (NOW() AT TIME ZONE 'Asia/Shanghai') - interval '14 days' + relative_age,
      jsonb_build_object('attribution', jsonb_build_object('sessionId', session_id))
    FROM (VALUES ('old', interval '-1 hour'), ('newly-old', interval '1 hour')) sessions(session_id, relative_age)
    CROSS JOIN generate_series(1, 2);`);

  const pages = [];
  const pool = poolOnClient(async (sql, params) => {
    if (sql.includes('HAVING COUNT(*) >= 1')) {
      const candidateSql = pages.length ? sql.replace('NOW()', "(NOW() + interval '2 hours')") : sql;
      const result = await db.query(candidateSql, params);
      pages.push(result.rows.map(row => row.session_id));
      return result;
    }
    if (sql.includes('AS archived')) return { rows: [] };
    return db.query(sql, params);
  });
  const { compressBatch } = loadCompression(pool);
  await compressBatch(14, { dryRun: true, maxTotalSessions: 1, checkHealth: false });
  assert.deepEqual(pages, [['old'], []]);
});

test('压缩分页游标跨数据库日期格式保持顺序和微秒精度', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-cursor-format');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TEMP TABLE usage_records (id serial, created_at timestamp, plugin_meta jsonb, user_id int);
    INSERT INTO usage_records (created_at, plugin_meta)
    SELECT started_at::timestamp, jsonb_build_object('attribution', jsonb_build_object('sessionId', session_id))
    FROM (VALUES ('earliest', '0001-02-01 10:00:00 BC'),
      ('b', '2025-02-01 10:00:00.000001'), ('a', '2025-02-01 10:00:00.000002'),
      ('last', 'infinity'), ('undated', NULL)) sessions(session_id, started_at)
    CROSS JOIN generate_series(1, 2);`);
  const pages = [];
  const pool = poolOnClient(async (sql, params) => {
    if (sql.includes('HAVING COUNT(*) >= 2')) {
      await db.query("SELECT set_config('DateStyle', $1, false)", [pages.length === 0 ? 'SQL, DMY' : 'ISO, MDY']);
      const result = await db.query(sql, params);
      pages.push(result.rows.map(row => row.session_id));
      return result;
    }
    if (sql.includes('AS archived')) return { rows: [] };
    return db.query(sql, params);
  });
  const { compressBatch } = loadCompression(pool);
  await compressBatch(0, { dryRun: true, maxTotalSessions: 2, checkHealth: false });
  assert.deepEqual(pages, [['earliest', 'b'], ['a', 'last', 'undated']]);
});

test('单连接可完成压缩，并发任务只会压缩同一会话一次', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-transaction');
  const options = { ...cluster.connection, max: 1, connectionTimeoutMillis: 2000, statement_timeout: 2000 };
  const pool = cluster.track(new Pool(options));
  const competitor = cluster.track(new Pool(options));
  await cluster.assertIsolation(pool);
  await pool.query(`CREATE TABLE usage_records (id integer PRIMARY KEY, created_at timestamp, plugin_meta jsonb, messages jsonb, user_id int);
    INSERT INTO usage_records VALUES
      (1, '2026-01-01', '{"attribution":{"sessionId":"shared"}}', '[{"role":"user"}]'),
      (2, '2026-01-01', '{"attribution":{"sessionId":"shared","archived":false}}', '[{"role":"user"},{"role":"assistant"}]'),
      (3, '2026-01-01', '{"attribution":{"sessionId":"legacy","archived":"true"}}', '[{"role":"user"}]'),
      (4, '2026-01-01', '{"attribution":{"sessionId":"legacy"}}', '[{"role":"assistant"}]')`);
  const primary = loadCompression(pool);
  const secondary = loadCompression(competitor);
  await primary.ensureUsageCompressColumns();
  await secondary.ensureUsageCompressColumns();
  const legacyPreview = await primary.compressSession('legacy', { dryRun: true });
  assert.equal(legacyPreview.recordCount, 1);
  assert.equal(legacyPreview.compressedCount, 0);
  assert.deepEqual({ ...await primary.compressSession('legacy') }, { ...legacyPreview });
  assert.equal((await primary.compressSession('legacy')).skipped, 'already-archived');
  const outcomes = await Promise.all([primary.compressSession('shared'), secondary.compressSession('shared')]);
  assert.equal(outcomes.filter(result => result.skipped === 'already-archived').length, 1);
  assert.equal(outcomes.reduce((count, result) => count + result.compressedCount, 0), 1);
  const { rows } = await pool.query('SELECT messages, storage_mode, delta_seq, delta_base FROM usage_records WHERE id <= 2 ORDER BY id');
  assert.deepEqual(rows.map(row => row.messages), [[{ role: 'user' }], [{ role: 'assistant' }]]);
});

test('归档迟到记录采用自己的年龄阈值，并保留交错的原增量链', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-late-records');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TEMP TABLE usage_records (id int PRIMARY KEY, created_at timestamp, plugin_meta jsonb,
    messages jsonb, user_id int);
    INSERT INTO usage_records
    SELECT id, (NOW() AT TIME ZONE 'Asia/Shanghai') - make_interval(days => age),
      '{"attribution":{"sessionId":"late"}}', jsonb_build_array('common', id), 10
    FROM (VALUES (1, 41), (2, 39)) input(id, age)`);
  const { compressBatch, findCompressibleSessions } = loadCompression(poolOnClient(db.query.bind(db)));
  const run = (days, dryRun = false) => compressBatch(days, { checkHealth: false, dryRun });
  assert.equal((await run(14)).records, 1);
  const readRows = async () => (await db.query(`SELECT id, messages, storage_mode, delta_seq, delta_base, plugin_meta
    FROM usage_records ORDER BY created_at, id`)).rows;
  const originalChain = await readRows();
  await db.query(`INSERT INTO usage_records (id, created_at, plugin_meta, messages, user_id)
    SELECT 3, (NOW() AT TIME ZONE 'Asia/Shanghai') - INTERVAL '1 day',
      '{"attribution":{"sessionId":"late"}}', '["new request"]', 10`);
  assert.equal((await findCompressibleSessions(14)).length, 0);
  assert.equal((await run(14)).sessions, 0);
  assert.equal((await findCompressibleSessions(0))[0].recordCount, 1);

  const racing = loadCompression(poolOnClient(async (sql, params) => {
    const result = await db.query(sql, params);
    if (sql.includes('HAVING COUNT(*) >= 1') && result.rowCount) {
      await db.query(`UPDATE usage_records SET created_at = NOW() AT TIME ZONE 'Asia/Shanghai' WHERE id = 3`);
    }
    return result;
  }));

  await db.query(`UPDATE usage_records SET created_at = (NOW() AT TIME ZONE 'Asia/Shanghai') - INTERVAL '40 days'
    WHERE id = 3`);
  assert.equal((await racing.compressBatch(14, { checkHealth: false })).sessions, 0);

  await db.query(`UPDATE usage_records SET created_at = (NOW() AT TIME ZONE 'Asia/Shanghai') - INTERVAL '40 days'
    WHERE id = 3`);
  const preview = await run(14, true);
  assert.equal(preview.sessions, 1);
  assert.equal(preview.records, 0);
  assert.equal((await readRows())[1].plugin_meta.attribution.archived, undefined);
  const isPurgeEligible = async () => (await db.query(`SELECT id FROM usage_records WHERE id = 3 AND ${PURGE_ELIGIBILITY}`)).rowCount === 1;
  assert.equal(await isPurgeEligible(), false);
  assert.deepEqual({ ...await run(14), dryRun: true }, { ...preview });
  const rows = await readRows();
  assert.deepEqual([rows[0], rows[2]], originalChain);
  assert.equal(rows[1].plugin_meta.attribution.archived, true);
  assert.equal(rows[1].delta_seq, null);
  assert.equal(rows[1].storage_mode, 'full');
  assert.equal(await isPurgeEligible(), true);
  assert.deepEqual(expandSessionMessages(rows), [['common', 1], ['new request'], ['common', 2]]);
  assert.equal((await run(14)).sessions, 0);

  await db.query(`INSERT INTO usage_records (id, created_at, plugin_meta, messages, user_id)
    SELECT 4, created_at, '{"attribution":{"sessionId":"late"}}', '["last request"]', 10
    FROM usage_records WHERE id = 3;
    DELETE FROM usage_records WHERE id IN (1, 2, 3) AND ${PURGE_ELIGIBILITY}`);
  assert.equal((await run(0)).sessions, 0);
  assert.equal((await run(14)).sessions, 1);
  const [last] = await readRows();
  assert.equal(last.id, 4);
  assert.equal(last.plugin_meta.attribution.archived, true);
  assert.deepEqual(last.messages, ['last request']);
});

test('复用归属会话 ID 的用户和逻辑会话各自拥有完整的压缩基底', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-session-scope');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TEMP TABLE usage_records (id int PRIMARY KEY, created_at timestamp, plugin_meta jsonb,
    messages jsonb, user_id int);
    INSERT INTO usage_records
    SELECT id, '2026-01-01', jsonb_build_object('attribution', jsonb_build_object('sessionId', 'reused'),
      'session_identity', jsonb_build_object('logicalSessionKey', session_key)),
      jsonb_build_array('common', id), user_id
    FROM (VALUES (1, 10, 'alpha'), (2, 10, 'alpha'), (3, 20, 'alpha'), (4, 20, 'alpha'),
      (5, 20, 'beta'), (6, 20, 'beta'), (7, 10, 'alpha'), (8, 10, 'alpha')) input(id, user_id, session_key)`);
  const { compressBatch } = loadCompression(poolOnClient(db.query.bind(db)));
  assert.equal((await compressBatch(0, { checkHealth: false })).records, 4);
  for (const [userId, sessionKey, ids] of [[10, 'alpha', [1, 2, 7, 8]], [20, 'alpha', [3, 4]], [20, 'beta', [5, 6]]]) {
    const { rows } = await db.query(`SELECT id, messages, storage_mode, delta_seq, delta_base FROM usage_records
      WHERE user_id = $1 AND plugin_meta->'session_identity'->>'logicalSessionKey' = $2 ORDER BY created_at, id`,
    [userId, sessionKey]);
    assert.deepEqual(rows.map(row => row.storage_mode), ids.map((_, index) => index % 2 ? 'delta' : 'full'));
    assert.deepEqual(expandSessionMessages(rows), ids.map(id => ['common', id]));
  }
});

test('压缩批次跳过只剩一条记录的候选，并继续补足有效会话', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-shrunk');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TEMP TABLE usage_records (id serial PRIMARY KEY, created_at timestamp, plugin_meta jsonb, messages jsonb, user_id int);
    INSERT INTO usage_records (created_at, plugin_meta, messages)
    SELECT started_at::timestamp, jsonb_build_object('attribution', jsonb_build_object('sessionId', session_id)), '[]'::jsonb
    FROM (VALUES ('shrunk', '2025-01-01'), ('valid', '2025-01-02')) sessions(session_id, started_at)
    CROSS JOIN generate_series(1, 2);`);
  let shrunkId;
  const pool = poolOnClient(async (sql, params) => {
    const result = await db.query(sql, params);
    if (shrunkId === undefined && sql.includes('HAVING COUNT(*) >= 2')) {
      const { rows: [row] } = await db.query(`SELECT min(id) AS id FROM usage_records
        WHERE plugin_meta->'attribution'->>'sessionId' = 'shrunk'`);
      shrunkId = row.id;
      await db.query('DELETE FROM usage_records WHERE id = $1', [shrunkId]);
    }
    return result;
  });
  const { compressBatch, compressSession } = loadCompression(pool);
  const result = await compressBatch(0, { maxTotalSessions: 1, checkHealth: false });
  assert.equal(result.sessions, 1);
  const { rows } = await db.query(`SELECT plugin_meta->'attribution'->>'sessionId' AS session_id,
    count(*) FILTER (WHERE plugin_meta->'attribution'->>'archived' = 'true')::int AS archived
    FROM usage_records GROUP BY 1 ORDER BY 1`);
  assert.deepEqual(rows, [{ session_id: 'shrunk', archived: 0 }, { session_id: 'valid', archived: 2 }]);
  assert.equal((await compressSession('shrunk', { dryRun: true })).recordCount, 1);
});

test('后续批次写入数量不一致时回滚整个会话', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-rollback');
  const pool = cluster.track(new Pool({ ...cluster.connection, max: 1 }));
  await cluster.assertIsolation(pool);
  await pool.query(`CREATE TABLE usage_records (id bigint PRIMARY KEY, created_at timestamp, plugin_meta jsonb, messages jsonb, user_id int);
    INSERT INTO usage_records
    SELECT id, '2026-01-01'::timestamp, '{"attribution":{"sessionId":"rollback","archived":false}}',
      jsonb_build_array(jsonb_build_object('role', 'user'), jsonb_build_object('role', 'assistant', 'content', id))
    FROM generate_series(1, 18) AS input(id);
    CREATE FUNCTION skip_compressed_row() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM usage_records WHERE id = 16 AND plugin_meta->'attribution'->>'archived' = 'true') THEN
        RAISE EXCEPTION '前一批次尚未写入';
      END IF;
      RETURN NULL;
    END;
    $$;
    CREATE TRIGGER skip_compressed_row BEFORE UPDATE ON usage_records
    FOR EACH ROW WHEN (OLD.id = 17) EXECUTE FUNCTION skip_compressed_row()`);
  const { ensureUsageCompressColumns, compressSession } = loadCompression(pool);
  await ensureUsageCompressColumns();
  const snapshotSql = 'SELECT * FROM usage_records ORDER BY id';
  const { rows: before } = await pool.query(snapshotSql);
  await assert.rejects(compressSession('rollback'), /会话压缩写入数量不一致/);
  const { rows: after } = await pool.query(snapshotSql);
  assert.deepEqual(after, before);

  await pool.query(`DROP TRIGGER skip_compressed_row ON usage_records;
    CREATE FUNCTION move_later_record() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE usage_records SET plugin_meta = jsonb_set(plugin_meta, '{attribution,sessionId}', '"other"') WHERE id = 17;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER move_later_record AFTER UPDATE ON usage_records
    FOR EACH ROW WHEN (OLD.id = 1) EXECUTE FUNCTION move_later_record()`);
  await assert.rejects(compressSession('rollback'), /会话压缩写入数量不一致/);
  assert.deepEqual((await pool.query(snapshotSql)).rows, before, '归属变化时不应写入其他会话，且前一批也必须回滚');
});

test('压缩预演在并发归档提交后仍读取同一只读快照', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-snapshot');
  const options = { ...cluster.connection, max: 1, connectionTimeoutMillis: 2000, statement_timeout: 2000 };
  const writer = cluster.track(new Pool(options));
  const reader = cluster.track(new Client(options));
  await reader.connect();
  await cluster.assertIsolation(writer);
  await writer.query(`CREATE TABLE usage_records (id bigint PRIMARY KEY, created_at timestamp, plugin_meta jsonb, messages jsonb, user_id int);
    INSERT INTO usage_records
    SELECT id, '2026-01-01'::timestamp, '{"attribution":{"sessionId":"shared"}}',
      jsonb_build_array('prefix'::text, id::text)
    FROM generate_series(1, 18) AS input(id)`);
  const actual = loadCompression(writer);
  await actual.ensureUsageCompressColumns();
  let messageReads = 0;
  let archived;
  const preview = loadCompression(poolOnClient(async (sql, params) => {
    if (sql.includes('SELECT usage.id, usage.messages') && ++messageReads === 2) {
      const { rows: [settings] } = await reader.query(`SELECT current_setting('transaction_read_only') AS read_only,
        current_setting('transaction_isolation') AS isolation`);
      assert.deepEqual(settings, { read_only: 'on', isolation: 'repeatable read' });
      archived = await actual.compressSession('shared');
    }
    return reader.query(sql, params);
  }));
  const result = await preview.compressSession('shared', { dryRun: true });
  assert.equal(messageReads, 2);
  assert.equal(result.compressedCount, 17);
  assert.deepEqual({ ...result }, { ...archived });
  assert.equal((await preview.compressSession('shared', { dryRun: true })).skipped, 'already-archived');
});

test('压缩预检使用部分索引过滤长会话 ID，并保持记录顺序', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'compress-index');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE usage_records (id int PRIMARY KEY, created_at timestamp, plugin_meta jsonb, messages jsonb, user_id int);
    INSERT INTO usage_records SELECT id, '2026-01-01',
      CASE WHEN id % 2 = 0 THEN jsonb_build_object('attribution', jsonb_build_object('sessionId', 'other-' || id)) END,
      '[]' FROM generate_series(1, 10000) id`);
  const sessionId = 'long-'.repeat(1000);
  await db.query(`INSERT INTO usage_records VALUES
    (10001, '2026-01-03', jsonb_build_object('attribution', jsonb_build_object('sessionId', $1::text)), '["second"]'),
    (10002, '2026-01-02', jsonb_build_object('attribution', jsonb_build_object('sessionId', $1::text)), '["first"]')`, [sessionId]);
  await ensureUsageCompressionIndex(db);
  await ensureUsageCompressionIndex(db);
  await db.query('ANALYZE usage_records');
  const compression = loadCompression(poolOnClient(async (sql, params) => {
    const result = await db.query(sql, params);
    if (sql.includes('AS archived')) {
      const { rows } = await db.query(`EXPLAIN (COSTS OFF) ${sql}`, params);
      const plan = rows.map(row => row['QUERY PLAN']).join('\n');
      assert.match(plan, /Index Scan (?:using|on) idx_usage_records_compression_session/);
      assert.doesNotMatch(plan, /Seq Scan on usage_records/);
      assert.match(plan, /Filter:.*sessionId/);
      assert.deepEqual(result.rows.map(row => row.id), [10002, 10001]);
    }
    return result;
  }));
  assert.equal((await compression.compressSession(sessionId, { dryRun: true })).recordCount, 2);
});
