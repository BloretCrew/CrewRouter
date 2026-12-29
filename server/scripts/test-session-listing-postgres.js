'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const { Client } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const viewData = require('../routes/sessions-view-data');
const { ensureUsageSessionIndex } = require('../utils/usage-log-indexes');

test('会话预览保留文本和工具顺序，并跳过旧文本和大字段', () => {
  const unread = () => assert.fail('预览无需读取此字段');
  const messages = [
    { role: 'system', get content() { return unread(); } },
    { role: 'user', get content() { return unread(); } },
    { role: 'assistant', content: [{ type: 'tool_use', name: 'embedded', get input() { return unread(); } }],
      tool_calls: [{ function: { name: 'last', get arguments() { return unread(); } } }] },
    { role: 'tool', get content() { return unread(); } },
    { role: 'user', content: [{ type: 'image', get source() { return unread(); } }] },
  ];
  assert.deepEqual(viewData.readMessagePreview(messages, { countTools: true, findLastTool: true }), {
    toolCallCount: 2, lastToolName: 'last', lastText: '',
  });
  assert.deepEqual(viewData.readMessagePreview([
    ...messages, { role: 'assistant', content: '&lt;note&gt;latest&lt;/note&gt;' },
  ], { countTools: false, findLastTool: false }), {
    toolCallCount: 0, lastToolName: null, lastText: 'latest',
  });
});

test('会话列表仅为当前页查找最新记录和摘要', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'session-listing');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE usage_records (
      id int PRIMARY KEY, user_id int, created_at timestamp, plugin_meta jsonb, messages jsonb,
      response text, model_id text, request_source text, tokens_used int, cached_tokens int,
      request_type text, history_hidden boolean, prompt_tokens int,
      storage_mode text, delta_seq int, delta_base int
    );
    CREATE TABLE client_events (user_id int, logical_session_id text, ts timestamptz, harness text);
    CREATE TABLE session_summaries (user_id int, session_key text, summary text, created_at timestamp,
      PRIMARY KEY (user_id, session_key));
    INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages, response, model_id, request_source, tokens_used, cached_tokens)
    SELECT id, user_id, date_trunc('day', NOW()) - make_interval(days => age),
      jsonb_build_object('attribution', jsonb_build_object('sessionId', session_key)),
      '[{"role":"tool","name":"lookup"}]', 'preview-' || id, 'model', source, id, 0
    FROM (VALUES (1, 42, 1, 'shared', 'one'), (2, 42, 1, 'shared', 'one'),
      (3, 42, 1, 'shared', 'two'), (4, 99, 1, 'shared', 'one'), (5, 42, 2, 'older', 'one'))
      input(id, user_id, age, session_key, source);
    INSERT INTO client_events VALUES (42, 'client-only', NOW(), 'hook');
    INSERT INTO session_summaries VALUES (42, 'shared', 'mine', NOW()),
      (99, 'shared', 'private', NOW()), (42, 'client-only', 'hook summary', NOW());`);

  const calls = [];
  let previewRows;
  let listingPlan;
  let inspectLatest = false;
  let latestPlan;
  let afterAggregation;
  let releases = 0;
  const shared = {
    ...viewData,
    pool: { async connect() { return { release(error) { assert.equal(error, undefined); releases++; }, async query(sql, params) {
      if (params) calls.push(structuredClone(params));
      const result = await db.query(sql, params);
      if (sql.includes('AS raw_messages')) previewRows = result.rows;
      else if (sql.includes('WITH usage_agg') && inspectLatest) {
        const { rows } = await db.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, params);
        latestPlan = rows[0]['QUERY PLAN'][0].Plan;
      }
      else if (sql.includes('WITH usage_agg') && !listingPlan) {
        const { rows } = await db.query('EXPLAIN (COSTS OFF) ' + sql, params);
        listingPlan = rows.map(row => row['QUERY PLAN']).join('\n');
      }
      if (sql.includes('WITH usage_agg') && afterAggregation) await afterAggregation();
      return result;
    } }; } },
    ensureClientEventsTable: async () => {},
    Logger: { error(_message, error) { throw error; } },
  };
  let handler;
  const dependencies = { express: { Router: () => ({ get(path, _auth, callback) { if (path === '/sessions') handler = callback; }, put() {} }) }, './shared': shared };
  const listingPath = require.resolve('../routes/sessions-view/listing');
  const localRequire = createRequire(listingPath);
  runInNewContext(readFileSync(listingPath, 'utf8'), {
    module: { exports: {} }, require: name => dependencies[name] ?? localRequire(name),
  });

  async function request(query) {
    calls.length = 0;
    const previousReleases = releases;
    let result;
    await handler({ authUser: { id: 42 }, query }, { json(body) { result = body; } });
    assert.equal(releases, previousReleases + 1);
    return result;
  }

  const first = await request({ pageSize: 1 });
  assert.equal(first.total, 3);
  assert.equal(first.items[0].sessionKey, 'client-only');
  assert.equal(first.items[0].summary, 'hook summary');
  assert.equal(calls.length, 1);
  assert.match(listingPlan, /CTE agg/);
  assert.doesNotMatch(listingPlan, /WindowAgg/);

  const second = await request({ page: 2, pageSize: 1 });
  assert.equal(second.total, 3);
  assert.equal(second.items[0].requestCount, 3);
  assert.equal(second.items[0].summary, 'mine');
  assert.equal(second.items[0].lastMessagePreview, 'preview-3');
  assert.deepEqual(calls, [[42, 7, 1, 1], [[3]]]);
  assert.equal(previewRows[0].raw_messages, null);

  const filtered = await request({ page: 1, pageSize: 1, source: 'one' });
  assert.equal(filtered.total, 2);
  assert.equal(filtered.items[0].requestCount, 2);
  assert.equal(filtered.items[0].lastMessagePreview, 'preview-2');
  assert.deepEqual(calls, [[42, 7, 0, 1, 'one'], [[2]]]);
  assert.equal(filtered.items.some(item => item.sessionKey === 'client-only'), false);

  await db.query(`UPDATE usage_records SET messages = '[
    {"role":"system","content":"<cwd>/workspace/demo</cwd>"},
    {"role":"assistant","tool_calls":null},
    {"role":"assistant","tool_calls":[{"function":{"name":"first"}},{"function":{"name":"last"}}]},
    {"role":"user","content":"latest text"}
  ]' WHERE id = 2`);
  const parsed = await request({ page: 1, pageSize: 1, source: 'one' });
  assert.deepEqual(calls, [[42, 7, 0, 1, 'one'], [[2]]]);
  assert.equal(parsed.items[0].toolCallCount, 2);
  assert.equal(parsed.items[0].lastToolName, 'last');
  assert.equal(parsed.items[0].cwd, '/workspace/demo');
  assert.equal(parsed.items[0].lastMessagePreview, 'latest text');

  await db.query(`UPDATE usage_records SET messages = messages ||
    '[{"role":"user","content":[{"type":"image_url","image_url":"https://example.invalid/image"}]}]'::jsonb
    WHERE id = 2`);
  const imagePreview = await request({ page: 1, pageSize: 1, source: 'one' });
  assert.equal(imagePreview.items[0].lastMessagePreview, null);
  assert.equal(imagePreview.items[0].toolCallCount, 2);

  const beyond = await request({ page: 4, pageSize: 1 });
  assert.equal(beyond.total, 3);
  assert.deepEqual(Array.from(beyond.items), []);
  assert.deepEqual(calls, [[42, 7, 3, 1]]);
  const filteredBeyond = await request({ page: 2, pageSize: 2, source: 'two' });
  assert.equal(filteredBeyond.total, 1);
  assert.deepEqual(Array.from(filteredBeyond.items), []);
  assert.equal(calls.length, 1);
  const veryFar = await request({ page: '9'.repeat(400) });
  assert.equal(veryFar.total, 3);
  assert.equal(veryFar.items.length, 0);
  assert.equal(calls[0][2], Number.MAX_SAFE_INTEGER);

  await db.query(`ALTER TABLE usage_records ALTER COLUMN id TYPE bigint;
    UPDATE usage_records SET id = 9223372036854775807 WHERE id = 3`);
  const bigint = await request({ page: 2, pageSize: 1 });
  assert.equal(bigint.items[0].lastMessagePreview, 'preview-3');
  assert.deepEqual(calls[1], [['9223372036854775807']]);

  await db.query(`UPDATE usage_records SET storage_mode = 'full', delta_seq = 30,
    created_at = NOW() - INTERVAL '12 days', request_source = 'one', messages = '[
      {"role":"system","content":"<cwd>/workspace/archived</cwd>"},
      {"role":"assistant","tool_calls":[{"id":"call-1","function":{"name":"archived_tool"}}]},
      {"role":"user","content":"latest archived text"}
    ]' WHERE id = 1;
    UPDATE usage_records SET storage_mode = 'delta', delta_seq = 31, delta_base = 3,
      request_source = 'two', messages = '[]' WHERE id = 9223372036854775807;
    UPDATE usage_records SET storage_mode = 'full', delta_seq = 30,
      messages = '[{"role":"user","content":"other user"}]' WHERE id = 4`);
  const compressed = await request({ page: 1, pageSize: 1, source: 'two' });
  assert.deepEqual(calls[1], [['9223372036854775807']]);
  assert.equal(previewRows[0].compression_chain.length, 1);
  assert.equal(compressed.items[0].requestCount, 1);
  assert.equal(compressed.items[0].toolCallCount, 1);
  assert.equal(compressed.items[0].lastToolName, 'archived_tool');
  assert.equal(compressed.items[0].cwd, '/workspace/archived');
  assert.equal(compressed.items[0].lastMessagePreview, 'latest archived text');

  const writer = cluster.track(new Client(cluster.connection));
  await writer.connect();
  afterAggregation = async () => {
    afterAggregation = undefined;
    await writer.query('DELETE FROM usage_records WHERE id = 9223372036854775807');
  };
  const duringPurge = await request({ page: 1, pageSize: 1, source: 'two' });
  assert.equal(duringPurge.items[0].requestCount, 1);
  assert.equal(duringPurge.items[0].lastMessagePreview, 'latest archived text');
  const afterPurge = await request({ page: 1, pageSize: 1, source: 'two' });
  assert.equal(afterPurge.total, 0);
  assert.equal(afterPurge.items.length, 0);

  await db.query(`INSERT INTO usage_records (id, user_id, created_at, plugin_meta, messages, response, request_source)
    SELECT id, 42, NOW(),
      jsonb_build_object('attribution', jsonb_build_object('sessionId',
        CASE WHEN id <= 6000 THEN 'same-time' ELSE 'unrelated-' || id END)),
      '[{"role":"tool","name":"lookup"}]', 'preview-' || id,
      CASE WHEN id <= 5999 THEN 'pruned' ELSE 'other' END
    FROM generate_series(1000, 16000) id`);
  await ensureUsageSessionIndex(db);
  await db.query('ANALYZE usage_records');
  inspectLatest = true;
  const sameTime = await request({ pageSize: 1, source: 'pruned' });
  assert.equal(sameTime.items[0].sessionKey, 'same-time');
  assert.equal(sameTime.items[0].requestCount, 5000);
  assert.equal(sameTime.items[0].lastMessagePreview, 'preview-5999');
  function* planNodes(plan) {
    yield plan;
    for (const child of plan.Plans || []) yield* planNodes(child);
  }
  const latestScan = Array.from(planNodes(latestPlan)).find(node =>
    node['Index Name'] === 'idx_usage_records_session_order' && node['Scan Direction'] === 'Backward');
  assert.ok(latestScan);
  assert.equal(latestScan['Actual Rows'], 1);
  assert.equal(latestScan['Rows Removed by Filter'], 1);
});
