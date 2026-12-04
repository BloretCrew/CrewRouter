'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { Client } = require('pg');
const { createRequire } = require('node:module');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { ensureUsageSessionIndex } = require('../utils/usage-log-indexes');
const { buildExcerpt } = require('../routes/sessions-view-data');

test('搜索片段在长度上限内保留成对标记和完整 Unicode 字符', () => {
  const repeated = buildExcerpt('a'.repeat(300), 'a');
  assert.ok(repeated.length <= 300);
  assert.ok(repeated.startsWith('<<<MARK>>>a<<<END>>>'));
  assert.equal(repeated.match(/<<<MARK>>>/g).length, repeated.match(/<<<END>>>/g).length);
  assert.equal(repeated.replaceAll('<<<MARK>>>', '').replaceAll('<<<END>>>', ''), 'a'.repeat(81) + '…');

  const unicode = buildExcerpt('İ' + '😀'.repeat(50) + 'NeEdLe' + '😀'.repeat(50), 'needle');
  assert.equal(unicode, `…${'😀'.repeat(40)}<<<MARK>>>NeEdLe<<<END>>>${'😀'.repeat(40)}…`);
  assert.equal(buildExcerpt('İNeedle', 'needle'), 'İ<<<MARK>>>Needle<<<END>>>');
  assert.equal(buildExcerpt('a[b]c', '[b]'), 'a<<<MARK>>>[b]<<<END>>>c');
  const keyword = 'x'.repeat(100);
  const maxKeyword = buildExcerpt('前'.repeat(90) + keyword + '后'.repeat(90), keyword);
  assert.ok(maxKeyword.length <= 300);
  assert.ok(maxKeyword.includes('<<<MARK>>>' + keyword + '<<<END>>>'));
});

test('会话搜索计算完整命中数，仅拉取有限的预览候选', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'session-search');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE usage_records (
      id serial PRIMARY KEY, user_id int, created_at timestamp, plugin_meta jsonb,
      messages jsonb, response text, request_source text
    );
    INSERT INTO usage_records (user_id, created_at, plugin_meta, messages, response, request_source)
    SELECT 42, NOW() - make_interval(mins => session_no),
      jsonb_build_object('attribution', jsonb_build_object('sessionId', 'session-' || session_no)),
      '[{"role":"user","content":"locate %_ here"}]', NULL, 'older'
    FROM generate_series(1, 25) AS sessions(session_no), generate_series(1, 150);
    INSERT INTO usage_records (user_id, created_at, plugin_meta, response, request_source) VALUES
      (42, NOW(), '{"attribution":{"sessionId":"session-1"}}', 'latest %_ response', 'latest'),
      (99, NOW(), '{"attribution":{"sessionId":"private"}}', 'private %_ response', 'private'),
      (42, NOW() - INTERVAL '8 days', '{"attribution":{"sessionId":"expired"}}', 'expired %_ response', 'old'),
      (42, NOW(), '{"attribution":{"sessionId":"wildcard"}}', 'not a literal match', 'other');`);
  await ensureUsageSessionIndex(db);
  await db.query('ANALYZE usage_records');

  let fetched;
  let previewRows;
  let previewPlan;
  const searchLimits = require('../routes/sessions-view/search-limits');
  const shared = {
    ...require('../routes/sessions-view-data'),
    pool: { async query(sql, params) {
      const result = await db.query(sql, params);
      if (!previewPlan) {
        const { rows } = await db.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, params);
        previewPlan = rows[0]['QUERY PLAN'][0].Plan;
      }
      fetched = result.rows.length;
      previewRows = result.rows;
      return result;
    } },
    Logger: { error(_message, error) { throw error; } },
  };
  let handler;
  const routeDependencies = {
    express: { Router: () => ({ get(_path, _auth, callback) { handler = callback; } }) },
    './shared': shared,
    './search-limits': searchLimits,
  };
  const searchPath = require.resolve('../routes/sessions-view/search');
  const localRequire = createRequire(searchPath);
  runInNewContext(readFileSync(searchPath, 'utf8'), {
    module: { exports: {} }, require: name => routeDependencies[name] ?? localRequire(name),
  });

  async function search(q) {
    let result;
    await handler({ authUser: { id: 42 }, query: { q, days: 90 } }, { json(body) { result = body; } });
    return result;
  }

  const result = await search('%_');
  assert.equal(result.days, 7);
  assert.equal(result.totalSessions, 25);
  assert.equal(result.results.length, 20);
  assert.equal(fetched, 240);
  const planNodes = node => [node, ...(node.Plans || []).flatMap(planNodes)];
  const nodes = planNodes(previewPlan);
  assert.equal(nodes.filter(node => node['Node Type'] === 'WindowAgg').length, 1);
  const previewLimit = nodes.find(node => node['Node Type'] === 'Limit' && node['Actual Loops'] === 20);
  assert.equal(previewLimit?.['Actual Rows'], 12);
  const sessionIndex = planNodes(previewLimit).find(node => node['Index Name'] === 'idx_usage_records_session_order');
  assert.match(sessionIndex?.['Index Cond'] ?? '', /top_sessions\.session_key/);
  assert.match(sessionIndex?.['Index Cond'] ?? '', /top_sessions\.last_seen/);
  const [latest] = result.results;
  assert.equal(latest.sessionKey, 'session-1');
  assert.equal(latest.harness, 'latest');
  assert.equal(latest.matchCount, 151);
  assert.ok(latest.lastSeen > latest.firstSeen);
  assert.equal(latest.previews.length, 3);
  assert.equal(latest.previews[0].excerpt, 'latest <<<MARK>>>%_<<<END>>> response');
  assert.match(latest.previews[1].excerpt, /locate <<<MARK>>>%_<<<END>>> here/);
  assert.equal(result.results.at(-1).sessionKey, 'session-20');

  await db.query(`INSERT INTO usage_records (user_id, created_at, plugin_meta, messages, response) VALUES
    (42, NOW(), '{"attribution":{"sessionId":"large"}}', jsonb_build_array(repeat('payload', 10000)),
      repeat('a', 50000) || 'RaRe_100%' || repeat('b', 50000))`);
  const large = await search('rare_100%');
  assert.equal(large.totalSessions, 1);
  assert.equal(previewRows[0].messages, null);
  assert.equal(previewRows[0].message_excerpt_source, null);
  assert.equal(previewRows[0].response_window.length, 171);
  assert.equal(large.results[0].previews[0].excerpt,
    `…${'a'.repeat(80)}<<<MARK>>>RaRe_100%<<<END>>>${'b'.repeat(80)}…`);

  await db.query(`INSERT INTO usage_records (user_id, created_at, plugin_meta, messages) VALUES
    (42, NOW(), '{"attribution":{"sessionId":"large-message"}}',
      jsonb_build_array(jsonb_build_object('role', 'user', 'content', repeat('前', 5000) || 'MiXeD%_' || repeat('后', 5000))))`);
  const largeMessage = await search('mixed%_');
  assert.equal(largeMessage.totalSessions, 1);
  assert.equal(previewRows[0].messages, null);
  assert.equal(previewRows[0].response_window, null);
  assert.equal(previewRows[0].message_excerpt_source.length, 169);
  assert.equal(largeMessage.results[0].previews[0].excerpt,
    `…${'前'.repeat(80)}<<<MARK>>>MiXeD%_<<<END>>>${'后'.repeat(80)}…`);

  await db.query(`INSERT INTO usage_records (user_id, created_at, plugin_meta, messages) VALUES
    (42, NOW(), '{"attribution":{"sessionId":"structured"}}',
      '[{"role":"user","content":[{"type":"text","text":"阅读 nested-preview 后继续"}]}]'),
    (42, NOW(), '{"attribution":{"sessionId":"metadata"}}',
      jsonb_build_array(jsonb_build_object('role', 'assistant', 'content', 'ordinary text',
        'tool_calls', jsonb_build_array(jsonb_build_object('function',
          jsonb_build_object('arguments', repeat('x', 3000) || 'late-argument' || repeat('y', 3000)))))))`);
  const structured = await search('nested-preview');
  assert.equal(structured.results[0].previews[0].excerpt, '阅读 <<<MARK>>>nested-preview<<<END>>> 后继续');
  const metadata = await search('late-argument');
  assert.ok(previewRows[0].messages);
  assert.equal(metadata.results[0].previews[0].excerpt,
    `…${'x'.repeat(80)}<<<MARK>>>late-argument<<<END>>>${'y'.repeat(80)}…`);

  const empty = await search('no such match');
  assert.equal(empty.totalSessions, 0);
  assert.equal(empty.results.length, 0);
  assert.equal(fetched, 0);
  const emojiBoundary = await search('a'.repeat(99) + '😀');
  assert.equal(emojiBoundary.q, 'a'.repeat(99));
});
