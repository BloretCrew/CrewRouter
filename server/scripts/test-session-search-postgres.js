'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { Client } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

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
    FROM generate_series(1, 25) AS sessions(session_no), generate_series(1, 30);
    INSERT INTO usage_records (user_id, created_at, plugin_meta, response, request_source) VALUES
      (42, NOW(), '{"attribution":{"sessionId":"session-1"}}', 'latest %_ response', 'latest'),
      (99, NOW(), '{"attribution":{"sessionId":"private"}}', 'private %_ response', 'private'),
      (42, NOW() - INTERVAL '8 days', '{"attribution":{"sessionId":"expired"}}', 'expired %_ response', 'old'),
      (42, NOW(), '{"attribution":{"sessionId":"wildcard"}}', 'not a literal match', 'other');`);

  let fetched;
  let previewRows;
  const searchLimits = require('../routes/sessions-view/search-limits');
  const sharedModule = { exports: {} };
  const dependencies = {
    '../../models/database': { pool: { async query(sql, params) {
      const result = await db.query(sql, params);
      fetched = result.rows.length;
      previewRows = result.rows;
      return result;
    } } },
    '../../logger': { error(_message, error) { throw error; } },
    '../../utils/usage-session-sql': require('../utils/usage-session-sql'),
    './search-limits': searchLimits,
  };
  runInNewContext(readFileSync(require.resolve('../routes/sessions-view/shared'), 'utf8'), {
    module: sharedModule, require: name => dependencies[name] ?? {},
  });
  let handler;
  const routeDependencies = {
    express: { Router: () => ({ get(_path, _auth, callback) { handler = callback; } }) },
    './shared': sharedModule.exports,
    './search-limits': searchLimits,
  };
  runInNewContext(readFileSync(require.resolve('../routes/sessions-view/search'), 'utf8'), {
    module: { exports: {} }, require: name => routeDependencies[name],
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
  const [latest] = result.results;
  assert.equal(latest.sessionKey, 'session-1');
  assert.equal(latest.harness, 'latest');
  assert.equal(latest.matchCount, 31);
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

  const empty = await search('no such match');
  assert.equal(empty.totalSessions, 0);
  assert.equal(empty.results.length, 0);
  assert.equal(fetched, 0);
});
