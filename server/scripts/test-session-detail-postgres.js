'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { Client } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { buildCompressionPlan, decodeSessionMessages } = require('../utils/usage-compress-codec');
const detailQueries = require('../routes/sessions-view/detail-queries');
const { ensureUsageSessionIndex } = require('../utils/usage-log-indexes');
const pagination = require('../routes/sessions-view-data');

test('压缩会话详情只取当前页和最近锚点所需的消息', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'session-details');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE usage_records (
    id int PRIMARY KEY, user_id int, created_at timestamp, plugin_meta jsonb, messages jsonb,
    storage_mode text, delta_seq int, delta_base int, response text, reasoning_content text,
    model_id text, requested_model text, resolved_model text, response_model text, tokens_used int,
    cached_tokens int, latency_ms int, request_source text, request_type text, history_hidden boolean,
    orig_ctx_msgs int, orig_ctx_bytes bigint
  );
  INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages, storage_mode, delta_seq, delta_base, response, reasoning_content)
  SELECT id, user_id, date_trunc('day', NOW()) - make_interval(days => age),
      jsonb_build_object('session_identity', jsonb_build_object('logicalSessionKey', session_key)),
      messages::jsonb, storage_mode, id, delta_base, 'response-' || id, 'reasoning-' || id
  FROM (VALUES
    (1, 42, 95, 'shared', '["old"]', 'full', NULL),
    (2, 42,  4, 'shared', '["old tail"]', 'delta', 1),
    (3, 42,  3, 'shared', '["new"]', 'full', NULL),
    (4, 42,  2, 'shared', '["first tail"]', 'delta', 1),
    (5, 42,  1, 'shared', '["replacement"]', 'delta', 1),
    (6, 42,  1, 'shared', '[]', 'delta', 1),
    (7, 99,  1, 'shared', '["other user"]', 'full', NULL),
    (8, 42,  1, 'other',  '["other session"]', 'full', NULL)
  ) input(id, user_id, age, session_key, messages, storage_mode, delta_base)`);

  await db.query(`INSERT INTO usage_records (id, user_id, created_at, plugin_meta)
    SELECT id, 42, NOW(), jsonb_build_object('attribution', jsonb_build_object('sessionId', 'unrelated-' || id))
    FROM generate_series(1000, 11000) AS input(id);
    INSERT INTO usage_records (id, user_id, created_at, plugin_meta)
    SELECT 11001, 42, NOW(), jsonb_build_object('attribution', jsonb_build_object('sessionId', string_agg(md5(random()::text), '')))
    FROM generate_series(1, 200);
    CREATE TABLE client_events (
      id bigserial PRIMARY KEY, user_id int, logical_session_id text, harness text, event text,
      session_id text, tool_name text, cwd text, ts timestamptz NOT NULL, payload jsonb
    );
    INSERT INTO client_events (user_id, logical_session_id, event, ts)
    SELECT user_id, session_key, 'session_start', date_trunc('day', NOW()) - make_interval(days => age)
    FROM (VALUES (42, 'other', 1), (42, 'other', 2), (42, 'other', 91),
      (99, 'other', 1), (42, 'unrelated', 1), (42, 'events-only', 1), (42, 'empty-events-page', 2))
      input(user_id, session_key, age);
    INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages)
    SELECT 9, 42, created_at, '{"attribution":{"sessionId":"empty-events-page"}}', messages
    FROM usage_records WHERE id = 8`);
  await ensureUsageSessionIndex(db);
  await ensureUsageSessionIndex(db);
  await db.query('ANALYZE usage_records');
  const queries = [];
  const queryLog = [];
  let compressedPlan;
  let plainCursorPlan;
  let clientCursorPlan;
  let afterUsageQuery;
  let releases = 0;
  let currentRequestReleaseCount = 0;
  let decodeCalls = 0;
  let buildingDetailRecords = false;
  const shared = {
    ...pagination,
    pool: { async connect() { return { release(error) { assert.equal(error, undefined); releases++; }, async query(sql, params) {
      if (params) queryLog.push(sql);
      const result = await db.query(sql, params);
      if (typeof result.rows[0]?.has_delta === 'boolean' && afterUsageQuery) await afterUsageQuery();
      if (!clientCursorPlan && sql.includes('FROM page_ids JOIN client_events') && params[4] === '83') {
        clientCursorPlan = (await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params)).rows[0]['QUERY PLAN'][0].Plan;
        assert.equal(result.rows.length, 1);
        assert.equal(result.rows[0].has_more, true);
      }
      if (result.rows[0]?.has_delta) {
        queries.push(result.rows);
        if (!compressedPlan) compressedPlan = (await db.query(`EXPLAIN (FORMAT JSON) ${sql}`, params)).rows[0]['QUERY PLAN'][0].Plan;
      }
      if (params?.[1] === 'plain-index' && params[2] != null && sql.includes('WITH session_mode')) {
        plainCursorPlan = (await db.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, params)).rows[0]['QUERY PLAN'][0].Plan;
      }
      return result;
    } }; } },
    ensureClientEventsTable: async () => {},
    buildDetailRecords(rows) {
      buildingDetailRecords = true;
      try {
        return Array.from(rows, row => ({
          id: row.id, ts: row.created_at, messages: row.messages, response: row.response, reasoning: row.reasoning_content,
        }));
      } finally {
        buildingDetailRecords = false;
      }
    },
    Logger: { error(_message, error) { throw error; } },
  };
  let handler;
  const module = { exports: {} };
  const router = { get(_path, _auth, callback) { handler = callback; } };
  const dependencies = {
    express: { Router: () => router }, './shared': shared, './detail-queries': detailQueries,
    './timeline-order': require('../routes/sessions-view/timeline-order'),
    '../../utils/postgres-read-snapshot': require('../utils/postgres-read-snapshot'),
    '../../utils/usage-compress-codec': { decodeSessionMessages(...args) {
      assert.equal(releases, currentRequestReleaseCount + 1);
      assert.ok(buildingDetailRecords);
      decodeCalls++;
      return decodeSessionMessages(...args);
    } },
  };
  runInNewContext(readFileSync(require.resolve('../routes/sessions-view/details'), 'utf8'), {
    module, require: name => dependencies[name],
  });

  async function request(query, sessionKey = 'shared') {
    currentRequestReleaseCount = releases;
    let result;
    await handler({ authUser: { id: 42 }, params: { sessionKey }, query }, { json(body) { result = body; } });
    assert.equal(releases, currentRequestReleaseCount + 1);
    return result;
  }

  const latest = await request({ pageSize: 2 });
  assert.equal(decodeCalls, 1);
  assert.equal(queryLog.length, 2);
  function nodeTypes(plan) {
    return [plan['Node Type'], ...(plan.Plans || []).flatMap(nodeTypes)];
  }
  assert.ok(nodeTypes(compressedPlan).includes('Limit'));
  assert.ok(!nodeTypes(compressedPlan).includes('WindowAgg'));
  function hasOrderedSessionScan(plan) {
    return (plan['Index Name'] === 'idx_usage_records_session_order' && plan['Scan Direction'] === 'Backward') ||
      (plan.Plans || []).some(hasOrderedSessionScan);
  }
  assert.ok(hasOrderedSessionScan(compressedPlan));
  assert.equal(latest.total, 6);
  assert.deepEqual(queries[0].map(row => row.id), [3, 4, 5, 6]);
  assert.deepEqual(queries[0].map(row => row.response), [null, null, 'response-5', 'response-6']);
  assert.deepEqual(latest.records.map(row => row.messages), [['new', 'replacement'], ['new']]);
  assert.deepEqual(latest.records.map(row => row.reasoning), ['reasoning-5', 'reasoning-6']);
  assert.equal(latest.nextCursor.beforeId, 5);

  const middle = await request({ pageSize: 2, ...latest.nextCursor });
  assert.deepEqual(queries[1].map(row => row.id), [3, 4]);
  assert.deepEqual(middle.records.map(row => row.messages), [['new'], ['new', 'first tail']]);
  assert.equal(middle.nextCursor.beforeId, 3);

  const oldest = await request({ pageSize: 2, ...middle.nextCursor });
  assert.deepEqual(queries[2].map(row => row.id), [1, 2]);
  assert.deepEqual(oldest.records.map(row => row.messages), [['old'], ['old', 'old tail']]);
  assert.equal(oldest.nextCursor, null);

  const missing = await request({ pageSize: 2, beforeCreatedAt: latest.nextCursor.beforeCreatedAt, beforeId: 7 });
  assert.equal(missing.total, 6);
  assert.equal(missing.records.length, 0);
  assert.equal(missing.nextCursor, null);

  const queryStart = queryLog.length;
  const plain = await request({ pageSize: 2 }, 'other');
  assert.equal(queryLog.length - queryStart, 2);
  assert.equal(plain.total, 3);
  assert.deepEqual(plain.records.map(row => row.id), ['client-2', 8, 'client-1']);
  assert.deepEqual(plain.records[1].messages, ['other session']);
  assert.equal(plain.nextCursor, null);
  const plainCursor = await request({ pageSize: 2, beforeId: 8 }, 'other');
  assert.equal(plainCursor.total, 3);
  assert.deepEqual(plainCursor.records, []);
  assert.equal(plainCursor.nextCursor, null);
  const emptyEventsPage = await request({ pageSize: 2 }, 'empty-events-page');
  assert.equal(emptyEventsPage.total, 2);
  assert.deepEqual(emptyEventsPage.records.map(row => row.id), ['client-7', 9]);
  const beyondEnd = await request({ page: 3, pageSize: 2 }, 'other');
  assert.equal(beyondEnd.total, 3);
  assert.deepEqual(beyondEnd.records, []);
  assert.equal(beyondEnd.nextCursor, null);
  const noUsage = await request({ pageSize: 2 }, 'events-only');
  assert.equal(noUsage.total, 1);
  assert.deepEqual(noUsage.records.map(row => row.id), ['client-6']);
  assert.equal(noUsage.nextCursor, null);
  await db.query(`INSERT INTO client_events (id, user_id, logical_session_id, event, ts)
    SELECT added.id, added.user_id, 'events-only', 'session_start', original.ts + micros * INTERVAL '1 microsecond'
    FROM client_events original CROSS JOIN (VALUES (81, 42, 1), (82, 42, 2), (83, 42, 2), (84, 99, 2))
      AS added(id, user_id, micros) WHERE original.id = 6`);
  const eventsHead = await request({ pageSize: 1 }, 'events-only');
  assert.equal(eventsHead.total, 4);
  assert.deepEqual(eventsHead.records.map(row => row.id), ['client-83']);
  assert.equal(eventsHead.nextCursor.beforeId, 'client-83');
  const eventsMiddle = await request({ pageSize: 1, ...eventsHead.nextCursor }, 'events-only');
  assert.deepEqual(eventsMiddle.records.map(row => row.id), ['client-82']);
  function findPlanNode(plan, predicate) {
    if (predicate(plan)) return plan;
    for (const child of plan.Plans || []) {
      const match = findPlanNode(child, predicate);
      if (match) return match;
    }
    return null;
  }
  const clientCandidates = findPlanNode(clientCursorPlan, node => node['Subplan Name'] === 'CTE candidates');
  assert.equal(clientCandidates['Actual Rows'], 2);
  const eventsTail = await request({ pageSize: 2, ...eventsMiddle.nextCursor }, 'events-only');
  assert.deepEqual(eventsTail.records.map(row => row.id), ['client-6', 'client-81']);
  assert.equal(eventsTail.nextCursor, null);
  assert.deepEqual((await request({ pageSize: 2, page: 2 }, 'events-only')).records, eventsTail.records);
  assert.deepEqual((await request({ pageSize: 2, beforeId: 'client-84' }, 'events-only')).records, []);
  assert.equal(queries.length, 4);

  const middleByPage = await request({ page: 2, pageSize: 2 });
  assert.deepEqual(middleByPage.records, middle.records);
  const oldestByPage = await request({ page: 3, pageSize: 2 });
  assert.deepEqual(oldestByPage.records, oldest.records);
  assert.equal(oldestByPage.nextCursor, null);
  queries.length = 4;

  await db.query(`INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages)
    SELECT id, 42, date_trunc('day', NOW()) + id * INTERVAL '1 microsecond',
      '{"attribution":{"sessionId":"microseconds"}}', jsonb_build_array(id)
    FROM generate_series(11, 13) id`);
  await db.query(`INSERT INTO client_events (id, user_id, logical_session_id, event, ts)
    SELECT id, 42, 'microseconds', 'session_start', date_trunc('day', NOW()) + micros * INTERVAL '1 microsecond'
    FROM (VALUES (101, 10), (102, 12), (103, 13), (104, 13), (105, 14)) input(id, micros)`);
  const microsecondHead = await request({ pageSize: 1 }, 'microseconds');
  assert.equal(microsecondHead.nextCursor.beforeId, 13);
  const microsecondNext = await request({ pageSize: 1, ...JSON.parse(JSON.stringify(microsecondHead.nextCursor)) }, 'microseconds');
  assert.deepEqual(microsecondHead.records.map(row => row.id), [13, 'client-103', 'client-104', 'client-105']);
  assert.deepEqual(microsecondNext.records.map(row => row.id), [12, 'client-102']);
  assert.deepEqual((await request({ page: 2, pageSize: 1 }, 'microseconds')).records, microsecondNext.records);
  const microsecondLast = await request({ pageSize: 1, beforeId: microsecondNext.nextCursor.beforeId }, 'microseconds');
  assert.deepEqual(microsecondLast.records.map(row => row.id), ['client-101', 11]);
  assert.equal(microsecondLast.nextCursor, null);
  await db.query(`UPDATE client_events SET id = 99 WHERE id = 104;
    UPDATE client_events SET ts = ts + INTERVAL '4 microseconds' WHERE id = 102`);
  const mixedMicroseconds = await request({ pageSize: 3 }, 'microseconds');
  assert.deepEqual(mixedMicroseconds.records.map(row => row.id),
    ['client-101', 11, 12, 13, 'client-99', 'client-103', 'client-105', 'client-102']);
  const foreignCursor = await request({ pageSize: 1, beforeId: 7 }, 'microseconds');
  assert.equal(foreignCursor.records.length, 0);

  const writer = cluster.track(new Client(cluster.connection));
  await writer.connect();
  afterUsageQuery = async () => {
    afterUsageQuery = undefined;
    // 同一写入事务提交一条请求和一个事件，详情不可只观察到其中一半。
    await writer.query(`INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages)
      SELECT 14, 42, created_at + INTERVAL '1 second', plugin_meta, '[14]' FROM usage_records WHERE id = 13;
      INSERT INTO client_events (id, user_id, logical_session_id, event, ts)
      VALUES (106, 42, 'microseconds', 'session_start', NOW())`);
  };
  const beforeCommit = await request({ pageSize: 10 }, 'microseconds');
  assert.equal(beforeCommit.total, 8);
  assert.ok(!beforeCommit.records.some(row => row.id === 14 || row.id === 'client-106'));
  const afterCommit = await request({ pageSize: 10 }, 'microseconds');
  assert.equal(afterCommit.total, 10);
  assert.ok(afterCommit.records.some(row => row.id === 14));
  assert.ok(afterCommit.records.some(row => row.id === 'client-106'));

  const longSession = Array.from({ length: 68 }, (_, index) => ({
    id: 100 + index,
    messages: [{ role: 'user', content: 'shared prefix' }, { role: 'user', content: `message-${index}` }],
  }));
  const plan = buildCompressionPlan(longSession);
  await db.query(`
    INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages, storage_mode, delta_seq, delta_base)
    SELECT id, 42, NOW(), '{"session_identity":{"logicalSessionKey":"long"}}', messages, storage_mode, delta_seq, delta_base
    FROM jsonb_to_recordset($1::jsonb) AS batch(id int, messages jsonb, storage_mode text, delta_seq int, delta_base int)
  `, [JSON.stringify(plan)]);
  const summaryModule = { exports: {} };
  const summaryDependencies = {
    'node:util': require('node:util'),
    '../sessions-view-data': pagination,
    '../../utils/usage-session-sql': require('../utils/usage-session-sql'),
    '../../utils/usage-compress-codec': require('../utils/usage-compress-codec'),
    '../../utils/postgres-read-snapshot': require('../utils/postgres-read-snapshot'),
  };
  runInNewContext(readFileSync(require.resolve('../routes/sessions-view/summary-records'), 'utf8'), {
    module: summaryModule, require: name => summaryDependencies[name],
  });
  await db.query(`ALTER TABLE usage_records ADD COLUMN api_key_id int;
    UPDATE usage_records SET response = 'summary-' || id, api_key_id = id WHERE id BETWEEN 100 AND 166`);
  const fetchSizes = [];
  let released = false;
  const summary = await summaryModule.exports.readSummaryRecords({ async connect() {
    return { release(error) { assert.equal(error, undefined); released = true; }, async query(sql, params) {
      const result = await db.query(sql, params);
      if (sql.startsWith('FETCH')) fetchSizes.push(result.rows.length);
      return result;
    } };
  } }, 42, 'long');
  assert.ok(released);
  assert.deepEqual(fetchSizes, [32, 32, 4]);
  assert.equal(summary.recordCount, 68);
  assert.equal(summary.keyRecords[0].api_key_id, 166);
  assert.match(summary.digest, /summary-100[\s\S]*summary-166/);
  assert.equal(summary.digest.match(/\[用户\] shared prefix/g)?.length, 1);
  assert.equal(summary.digest.match(/\[用户\] message-\d+/g)?.length, longSession.length);
  let cursor = {};
  for (let end = longSession.length; end > 0; end -= 2) {
    const page = await request({ pageSize: 2, ...cursor }, 'long');
    assert.equal(page.total, longSession.length);
    assert.ok(queries.at(-1).length <= 33);
    assert.deepEqual(page.records.map(({ id, messages }) => ({ id, messages })), longSession.slice(end - 2, end));
    assert.equal(Boolean(page.nextCursor), end > 2);
    cursor = page.nextCursor;
  }
  assert.deepEqual(queries[4].map(row => row.id), [164, 165, 166, 167]);
  assert.equal(Math.max(...queries.slice(4).map(rows => rows.length)), 32);

  await db.query(`INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages)
    SELECT late.id, usage.user_id, usage.created_at + late.shift, usage.plugin_meta, late.messages::jsonb
    FROM (VALUES
      (168, 164, INTERVAL '0 seconds', '[{"role":"user","content":"late after delta"}]'),
      (169, 164, INTERVAL '-1 second', '[{"role":"user","content":"late before anchor"}]')
    ) late(id, predecessor, shift, messages) JOIN usage_records usage ON usage.id = late.predecessor;
    UPDATE usage_records SET created_at = created_at + INTERVAL '1 second' WHERE id BETWEEN 165 AND 167`);
  const afterLateWrite = await request({ pageSize: 4 }, 'long');
  assert.deepEqual(afterLateWrite.records.map(row => row.id), [168, 165, 166, 167]);
  assert.deepEqual(afterLateWrite.records.map(row => row.messages), [
    [{ role: 'user', content: 'late after delta' }], ...longSession.slice(-3).map(row => row.messages),
  ]);
  const deltaPage = await request({ pageSize: 3 }, 'long');
  assert.deepEqual(queries.at(-1).map(row => row.id), [164, 165, 166, 167]);
  assert.deepEqual(deltaPage.records.map(({ id, messages }) => ({ id, messages })), longSession.slice(-3));
  await db.query(`DELETE FROM usage_records WHERE id IN (168, 169);
    UPDATE usage_records SET created_at = created_at - INTERVAL '1 second' WHERE id BETWEEN 165 AND 167`);

  await db.query('UPDATE usage_records SET created_at = NULL WHERE id IN (166, 167)');
  const nullHead = await request({ pageSize: 1 }, 'long');
  assert.equal(nullHead.total, longSession.length);
  assert.deepEqual(nullHead.nextCursor, { beforeCreatedAt: null, beforeId: 167 });
  const nullCursor = await request({ pageSize: 2, ...nullHead.nextCursor }, 'long');
  assert.deepEqual(queries.at(-1).filter(row => row.is_page_row).map(row => row.id), [165, 166]);
  assert.deepEqual(nullCursor.records.map(({ id, messages }) => ({ id, messages })).sort((left, right) => left.id - right.id), longSession.slice(-3, -1));

  // 缺失全量锚点的增量记录只能展示各自保存的消息，旧增量无法恢复它们的上下文。
  await db.query(`
    INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages, storage_mode, delta_seq, delta_base)
    SELECT id, 42, NOW(), '{"session_identity":{"logicalSessionKey":"missing-anchor"}}',
      jsonb_build_array(id), 'delta', id, 1
    FROM generate_series(200, 299) id
  `);
  const missingAnchor = await request({ pageSize: 2 }, 'missing-anchor');
  assert.equal(missingAnchor.total, 100);
  assert.equal(missingAnchor.nextCursor.beforeId, 298);
  assert.deepEqual(missingAnchor.records.map(({ id, messages }) => ({ id, messages })), [
    { id: 298, messages: [298] }, { id: 299, messages: [299] },
  ]);
  assert.deepEqual(queries.at(-1).map(row => row.id), [298, 299]);

  await db.query(`INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages)
    SELECT id, 42, CASE WHEN id = 11998 THEN NULL WHEN id = 11999 THEN NOW() - INTERVAL '91 days'
      ELSE date_trunc('day', NOW()) END,
      '{"attribution":{"sessionId":"plain-index"}}', jsonb_build_array(id)
    FROM generate_series(11998, 17000) id`);
  await db.query('ANALYZE usage_records');
  const indexedPage = await request({ pageSize: 2, beforeId: 15000 }, 'plain-index');
  assert.equal(indexedPage.total, 5001);
  assert.deepEqual(indexedPage.records.map(row => row.id), [14998, 14999]);
  assert.equal(indexedPage.nextCursor.beforeId, 14998);
  const windowScan = findPlanNode(plainCursorPlan, node => node['Index Name'] === 'idx_usage_records_session_order'
    && node['Scan Direction'] === 'Backward');
  assert.equal(windowScan?.['Actual Rows'], 3);
  assert.match(windowScan['Index Cond'], /ROW\(.*\) < ROW\(/);
  const sessionMode = findPlanNode(plainCursorPlan, node => node['Subplan Name'] === 'CTE session_mode');
  assert.match(sessionMode?.['Node Type'] ?? '', /Aggregate/);
  assert.equal(sessionMode.Plans[0]['Actual Rows'], 5001);
  assert.equal(plainCursorPlan.Plans.filter(node => node['Parent Relationship'] === 'InitPlan'
    && node['Node Type'] === 'Aggregate' && node.Plans?.[0]['Actual Rows'] === 5001).length, 1);
  const nullPlainCursor = await request({ pageSize: 2, beforeId: 11998 }, 'plain-index');
  assert.deepEqual(nullPlainCursor.records, []);

  await db.query("UPDATE usage_records SET storage_mode = 'delta' WHERE id = 17000");
  const indexedCompressedPage = await request({ pageSize: 2, beforeId: 15000 }, 'plain-index');
  assert.equal(indexedCompressedPage.total, 5003);
  assert.deepEqual(indexedCompressedPage.records, indexedPage.records);
  const metadataScans = plainCursorPlan.Plans.filter(node => node['Parent Relationship'] === 'InitPlan'
    && node['Node Type'] === 'Aggregate' && node.Plans?.[0]['Index Name'] === 'idx_usage_records_session_order');
  assert.deepEqual(metadataScans.map(node => node.Plans[0]['Actual Rows']).sort((a, b) => a - b), [1, 1, 5001]);

  await db.query(`ALTER TABLE usage_records ALTER COLUMN id TYPE bigint;
    INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages)
    VALUES (9223372036854775806, 42, NOW(), '{"attribution":{"sessionId":"bigint-cursor"}}', '["older"]'),
           (9223372036854775807, 42, NOW(), '{"attribution":{"sessionId":"bigint-cursor"}}', '["newer"]')`);
  const bigintHead = await request({ pageSize: 1 }, 'bigint-cursor');
  assert.equal(bigintHead.nextCursor.beforeId, '9223372036854775807');
  const bigintNext = await request({ pageSize: 1, ...bigintHead.nextCursor }, 'bigint-cursor');
  assert.deepEqual(bigintNext.records.map(row => row.id), ['9223372036854775806']);
  assert.equal(bigintNext.nextCursor, null);
});
