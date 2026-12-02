'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');
const { Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

function loadStore(pool) {
  const filename = require.resolve('../utils/message-analysis-store');
  const localRequire = createRequire(filename);
  const localModule = { exports: {} };
  const dependencies = { '../models/database': { pool }, '../logger': { info() {}, warn() {} } };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: localModule, require: name => dependencies[name] ?? localRequire(name),
  }, { filename });
  return localModule.exports;
}

test('消息分析批量写入，跳过已删除或已分析的请求，并保留用量精度', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'message-analysis');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE users (id integer PRIMARY KEY);
    CREATE TABLE usage_records (id integer PRIMARY KEY, user_id integer REFERENCES users(id),
      created_at timestamp, request_source text, messages jsonb, tokens_used bigint, cost numeric);
    INSERT INTO users VALUES (1)`);
  await db.query(`INSERT INTO usage_records
    SELECT id, 1, TIMESTAMP '2024-01-01 00:00:00.123456', 'CODEX', $1::jsonb, 9007199254740993, 0.12345678
    FROM generate_series(1, 5) id`, [JSON.stringify([{ role: 'user', content: '<user_info>Workspace Path: /example</user_info>' }])]);

  let writes = 0;
  let pendingReads = 0;
  const store = loadStore({ async query(sql, params) {
    if (sql.includes('INSERT INTO usage_message_analysis')) writes += 1;
    const result = await db.query(sql, params);
    if (sql.includes('SELECT ur.id, ur.messages') && ++pendingReads === 1) {
      await db.query(`DELETE FROM usage_records WHERE id = 1;
        INSERT INTO usage_message_analysis(usage_id, created_at, workspace_path) VALUES (2, '2024-01-01', '/existing');
        UPDATE usage_records SET cost = -1 WHERE id = 3`);
    }
    return result;
  } });
  await store.ensureMessageAnalysisTable();
  const result = await store.scanPendingMessageAnalysis();
  assert.equal(result.error, undefined);
  assert.equal(result.scanned, 2);
  assert.equal(writes, 1);
  const { rows } = await db.query(`SELECT usage_id, workspace_path, tokens_used::text, cost::text, request_source,
      to_char(created_at, 'US') AS micros, "values"->>'workspace_path' AS analyzed_path
    FROM usage_message_analysis ORDER BY usage_id`);
  assert.deepEqual(rows.map(row => [row.usage_id, row.workspace_path]), [[2, '/existing'], [4, '/example'], [5, '/example']]);
  assert.deepEqual(rows[1], { usage_id: 4, workspace_path: '/example', tokens_used: '9007199254740993',
    cost: '0.12345678', request_source: 'codex', micros: '123456', analyzed_path: '/example' });
  assert.equal((await store.scanPendingMessageAnalysis()).scanned, 0);
  assert.equal(writes, 1);
});
