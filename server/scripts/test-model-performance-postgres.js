'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const {
  ensureModelPerformanceSchema,
  refreshModelPerformanceSnapshots,
  attachModelPerformance,
  buildPerformancePayload,
  getModelCardMetricsV2Enabled,
} = require('../utils/model-performance-store');

const NOW = new Date('2026-12-29T12:00:00.000Z');

test('隔离 PostgreSQL：模型性能迁移、幂等快照、独立重算与回退开关', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'model-performance');
  const db = cluster.track(new Pool({ ...cluster.connection, max: 2 }));
  await cluster.assertIsolation(db);
  const schema = `model_perf_${process.pid}`;
  await db.query(`CREATE SCHEMA ${schema}`);
  await db.query(`SET search_path TO ${schema}`);
  try {
    await db.query(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value JSONB);
      CREATE TABLE model_test_results (
        model_id TEXT PRIMARY KEY, ok BOOLEAN, latency_ms INTEGER,
        tokens_per_second NUMERIC(10,2), total_tokens INTEGER, error TEXT, tested_at TIMESTAMP
      );
      CREATE TABLE usage_records (
        id BIGSERIAL PRIMARY KEY,
        model_id TEXT,
        provider_id TEXT,
        request_type TEXT,
        is_stream BOOLEAN,
        completion_tokens INTEGER,
        ttft_ms INTEGER,
        generation_ms INTEGER,
        output_tps NUMERIC(12,3),
        e2e_ms INTEGER,
        reasoning_tokens INTEGER,
        error_message TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO model_test_results VALUES ('m1', true, 16, 999, 120, NULL, NOW());
      INSERT INTO usage_records
        (model_id, provider_id, request_type, is_stream, completion_tokens, ttft_ms, generation_ms, output_tps, e2e_ms, created_at)
      VALUES
        ('m1', 'p1', 'chat', true, 120, 500, 3000, 40, 3500, '2026-12-29T11:00:00Z'),
        ('m1', 'p1', 'model_test', true, 500, 100, 1000, 500, 1100, '2026-12-29T11:01:00Z'),
        ('m-old', 'p1', 'chat', true, 100, 100, 1000, 100, 1100, '2026-12-29T11:02:00Z'),
        ('m-old', 'p1', 'chat', true, 200, 200, 1000, 200, 1200, '2026-12-29T11:03:00Z'),
        ('m-old', 'p1', 'chat', true, 300, 300, 1000, 300, 1300, '2026-12-29T11:04:00Z'),
        ('m-old', 'p1', 'chat', true, 400, 400, 1000, 400, 1400, '2026-12-29T11:05:00Z'),
        ('m-old', 'p1', 'chat', true, 500, 500, 1000, 500, 1500, '2026-12-29T11:06:00Z');
    `);

    await ensureModelPerformanceSchema(db);

    const backfill = await db.query(`SELECT model_id, request_type, performance_eligible,
      decode_eligible, decode_exclusion, metric_schema_version FROM usage_records ORDER BY id`);
    assert.equal(backfill.rows[0].performance_eligible, true);
    assert.equal(backfill.rows[0].decode_eligible, false);
    assert.equal(backfill.rows[0].decode_exclusion, 'legacy_unverified');
    assert.equal(backfill.rows[1].performance_eligible, false);
    assert.equal(backfill.rows[1].decode_exclusion, 'legacy_ineligible');
    assert.equal(backfill.rows[2].performance_eligible, true);
    assert.equal(backfill.rows[2].decode_eligible, false);
    assert.equal(backfill.rows[2].decode_exclusion, 'legacy_unverified');

    const insert = db.query.bind(db);
    for (let i = 0; i < 5; i += 1) {
      await insert(`INSERT INTO usage_records
        (model_id, provider_id, request_type, is_stream, completion_tokens, ttft_ms, generation_ms, e2e_ms,
         performance_eligible, decode_ms, decode_tokens, decode_eligible, decode_exclusion,
         first_text_ms, first_reasoning_ms, flow_ms, metric_schema_version, created_at)
        VALUES ($1,$2,'chat',TRUE,$3,$4,1200,$5,TRUE,1000,$3,TRUE,NULL,$4,NULL,900,1,$6)`,
      ['m1', 'p1', 100 + i * 100, 100 + i * 100, 1100 + i * 100, new Date(NOW.getTime() - (i + 1) * 60000)]);
    }
    for (let i = 0; i < 3; i += 1) {
      await insert(`INSERT INTO usage_records
        (model_id, provider_id, request_type, is_stream, completion_tokens, ttft_ms, generation_ms, e2e_ms,
         performance_eligible, decode_ms, decode_tokens, decode_eligible, created_at)
        VALUES ($1,'p1','chat',TRUE,$2,$3,1000,$4,TRUE,1000,$2,TRUE,$5)`,
      ['m2', 200 + i * 50, 200 + i * 100, 1200 + i * 100, new Date(NOW.getTime() - (i + 1) * 60000)]);
    }
    for (let i = 0; i < 5; i += 1) {
      await insert(`INSERT INTO usage_records
        (model_id, provider_id, request_type, is_stream, completion_tokens, ttft_ms, generation_ms, e2e_ms,
         performance_eligible, decode_ms, decode_tokens, decode_eligible, decode_exclusion, created_at)
        VALUES ('m4','p1','chat',TRUE,300,$1,1000,$2,TRUE,$3,$4,$5,$6,$7)`,
      [200 + i * 100, 1200 + i * 100, i < 2 ? 1000 : 200, i < 2 ? 300 : 400,
        i < 2, i < 2 ? null : 'held_flow', new Date(NOW.getTime() - (i + 1) * 60000)]);
    }
    await insert(`INSERT INTO usage_records
      (model_id, provider_id, request_type, is_stream, completion_tokens, ttft_ms, generation_ms, e2e_ms,
       performance_eligible, decode_eligible, decode_exclusion, created_at)
      VALUES
       ('m3','p1','chat',FALSE,500,100,1000,1100,FALSE,FALSE,'non_stream',$1),
       ('m3','p1','chat',TRUE,50,100,1000,1100,FALSE,FALSE,'output_below_min',$1),
       ('m3','p1','chat',TRUE,500,NULL,1000,1100,FALSE,FALSE,'no_ttft',$1),
       ('m3','p1','model_test',TRUE,500,100,1000,1100,FALSE,FALSE,'legacy_ineligible',$1)`,
    [new Date(NOW.getTime() - 60000)]);

    await refreshModelPerformanceSnapshots(db, { now: NOW });
    const first = (await db.query('SELECT * FROM model_performance_snapshots ORDER BY model_id')).rows;
    await refreshModelPerformanceSnapshots(db, { now: NOW });
    const second = (await db.query('SELECT * FROM model_performance_snapshots ORDER BY model_id')).rows;
    assert.deepEqual(second, first, 'same window refresh is idempotent');

    const independent = (await db.query(`
      SELECT model_id, provider_id, COUNT(*)::int AS base_n,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms) AS ttft_p50,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY e2e_ms) AS total_p50
      FROM usage_records
      WHERE created_at >= $1 AND created_at < $2 AND performance_eligible IS TRUE
      GROUP BY model_id, provider_id ORDER BY model_id
    `, [new Date(NOW.getTime() - 24 * 3600_000), NOW])).rows;
    const byModel = new Map(second.map(row => [row.model_id, row]));
    assert.equal(independent.length, 4);
    for (const expected of independent) {
      const actual = byModel.get(expected.model_id);
      assert.equal(actual.base_n, expected.base_n);
      if (actual.state !== 'ok') continue;
      assert.equal(Math.round(actual.ttft_p50_ms), Math.round(Number(expected.ttft_p50)));
      assert.equal(Math.round(actual.total_p50_ms), Math.round(Number(expected.total_p50)));
    }
    assert.equal(byModel.get('m1').base_n, 6);
    assert.equal(byModel.get('m1').ttft_p50_ms, 350);
    assert.equal(byModel.get('m1').total_p50_ms, 1350);
    assert.equal(byModel.get('m1').tps_n, 5);
    assert.equal(byModel.get('m1').tps_p50, 300);
    assert.equal(byModel.get('m1').state, 'ok');
    assert.equal(byModel.get('m2').state, 'insufficient');
    assert.equal(byModel.get('m2').ttft_p50_ms, null);
    assert.equal(byModel.get('m2').total_p50_ms, null);
    assert.equal(byModel.get('m4').base_n, 5);
    assert.equal(byModel.get('m4').tps_n, 2);
    assert.equal(byModel.get('m4').tps_p50, null);
    assert.equal(byModel.has('m3'), false);
    assert.equal(byModel.get('m-old').state, 'ok');
    assert.equal(byModel.get('m-old').base_n, 5);
    assert.equal(byModel.get('m-old').ttft_p50_ms, 300);
    assert.equal(byModel.get('m-old').total_p50_ms, 1300);
    assert.equal(byModel.get('m-old').tps_n, 0);
    assert.equal(byModel.get('m-old').tps_p50, null);

    const models = [
      { model_id: 'm1', provider_id: 'p1' },
      { model_id: 'm2', provider_id: 'p1' },
      { model_id: 'm3', provider_id: 'p1' },
      { model_id: 'm4', provider_id: 'p1' },
      { model_id: 'missing', provider_id: 'p1' },
    ];
    await attachModelPerformance(models, db, { now: NOW });
    assert.deepEqual(models.map(model => model.performance.state), ['ok', 'insufficient', 'no_data', 'ok', 'no_data']);
    assert.deepEqual(models[0].performance.ttft_ms, { p50: 350, n: 6 });
    assert.deepEqual(models[0].performance.total_ms, { p50: 1350, n: 6 });
    assert.deepEqual(models[0].performance.output_tps, { p50: 300, n: 5 });
    assert.equal(models[1].performance.ttft_ms.p50, null);
    assert.equal(models[2].performance.ttft_ms.n, 0);
    assert.equal(models[3].performance.ttft_ms.p50, 400);
    assert.equal(models[3].performance.output_tps.p50, null);
    assert.equal(models[3].performance.output_tps.n, 2);
    assert.equal(models[0].performance.window_end, NOW.toISOString());
    assert.equal(models[0].performance.source, 'gateway_stream');

    const beforeFailure = first;
    await assert.rejects(
      () => refreshModelPerformanceSnapshots(db, { now: NOW, minSamples: 'bad' }),
      /invalid input syntax/
    );
    const afterFailure = (await db.query('SELECT * FROM model_performance_snapshots ORDER BY model_id')).rows;
    assert.deepEqual(afterFailure, beforeFailure, 'failed refresh preserves previous snapshots');
    await refreshModelPerformanceSnapshots(db, { now: NOW });
    const recovered = (await db.query('SELECT * FROM model_performance_snapshots ORDER BY model_id')).rows;
    assert.deepEqual(recovered, beforeFailure, 'the next refresh recovers the snapshot set');

    await db.query("INSERT INTO settings VALUES ('model_card_metrics_v2', 'false'::jsonb)");
    assert.equal(await getModelCardMetricsV2Enabled(db, {}), false);
    assert.equal(await getModelCardMetricsV2Enabled(db, { MODEL_CARD_METRICS_V2: '1' }), true);
    await db.query("UPDATE settings SET value='true'::jsonb WHERE key='model_card_metrics_v2'");
    assert.equal(await getModelCardMetricsV2Enabled(db, {}), true);

    const oldTestRow = await db.query("SELECT latency_ms, tokens_per_second FROM model_test_results WHERE model_id='m1'");
    assert.equal(oldTestRow.rows[0].latency_ms, 16);
    assert.equal(Number(oldTestRow.rows[0].tokens_per_second), 999);
    const empty = buildPerformancePayload(null, NOW);
    assert.equal(empty.state, 'no_data');
    assert.deepEqual(empty.ttft_ms, { p50: null, n: 0 });
  } finally {
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  }
});
