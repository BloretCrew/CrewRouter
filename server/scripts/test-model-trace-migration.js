'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Client } = require('pg');
const { ensureModelTraceTables, ensureModelTraceUsageIndex } = require('../utils/model-trace-migration');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

test('清理用量时通过部分索引定位模型溯源探针', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'model-trace-index');
  const client = cluster.track(new Client(cluster.connection));
  await client.connect();
  await cluster.assertIsolation(client);
  await client.query(`CREATE TABLE users (id integer PRIMARY KEY);
    CREATE TABLE usage_records (id integer PRIMARY KEY);
    INSERT INTO users VALUES (1);
    INSERT INTO usage_records VALUES (1), (2)`);
  await ensureModelTraceTables(client);
  await client.query(`INSERT INTO model_trace_jobs
      (id, user_id, model_id, provider_id, idempotency_key, target, version)
    SELECT md5(job::text)::uuid, 1, 'model', 'provider', job::text, '{}', '{}'
    FROM generate_series(1, 10000) job;
    INSERT INTO model_trace_probes (job_id, ordinal, usage_record_id)
    SELECT id, 1, CASE idempotency_key WHEN '1' THEN 1 WHEN '2' THEN 2 END FROM model_trace_jobs;
    ANALYZE model_trace_probes`);

  const explainForeignKeyUpdate = async () => {
    const { rows } = await client.query(`EXPLAIN (COSTS OFF)
      UPDATE ONLY model_trace_probes SET usage_record_id = NULL WHERE $1 = usage_record_id`, [1]);
    return rows.map(row => row['QUERY PLAN']).join('\n');
  };
  assert.match(await explainForeignKeyUpdate(), /Seq Scan/);
  await ensureModelTraceUsageIndex(client);
  await ensureModelTraceUsageIndex(client);
  assert.match(await explainForeignKeyUpdate(), /Index Scan using model_trace_probes_usage_record/);

  await client.query('DELETE FROM usage_records WHERE id = 1');
  const { rows } = await client.query(`SELECT usage_record_id FROM model_trace_probes
    JOIN model_trace_jobs ON model_trace_jobs.id = model_trace_probes.job_id
    WHERE idempotency_key IN ('1', '2') ORDER BY idempotency_key`);
  assert.deepEqual(rows, [{ usage_record_id: null }, { usage_record_id: 2 }]);
});
