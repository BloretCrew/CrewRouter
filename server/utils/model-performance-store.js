'use strict';

const { pool: defaultPool } = require('../models/database');
const Logger = require('../logger');
const {
  PERFORMANCE_SOURCE,
  PERFORMANCE_POLICY_VERSION,
  PERFORMANCE_WINDOW_HOURS,
  PERFORMANCE_MIN_SAMPLES,
  PERFORMANCE_MIN_OUTPUT_TOKENS,
  PERFORMANCE_COLUMN_TYPES,
} = require('./model-performance');

const SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;
const MIN_SAMPLES = PERFORMANCE_MIN_SAMPLES;
let snapshotTimer = null;
let snapshotRunning = false;

function round(value, digits = 0) {
  if (value == null) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

async function ensureModelPerformanceSchema(db = defaultPool) {
  const columnSql = PERFORMANCE_COLUMN_TYPES
    .map(([name, type]) => `ADD COLUMN IF NOT EXISTS ${name} ${type}`)
    .join(', ');
  await db.query(`ALTER TABLE usage_records ${columnSql}`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS model_performance_snapshots (
      model_id VARCHAR(255) NOT NULL,
      provider_id VARCHAR(100) NOT NULL,
      window_start TIMESTAMPTZ NOT NULL,
      window_end TIMESTAMPTZ NOT NULL,
      computed_at TIMESTAMPTZ NOT NULL,
      base_n INTEGER NOT NULL DEFAULT 0,
      ttft_p50_ms DOUBLE PRECISION,
      total_p50_ms DOUBLE PRECISION,
      tps_n INTEGER NOT NULL DEFAULT 0,
      tps_p50 DOUBLE PRECISION,
      state VARCHAR(16) NOT NULL,
      policy_version INTEGER NOT NULL,
      PRIMARY KEY (model_id, provider_id)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_usage_records_model_performance
    ON usage_records (created_at, model_id, provider_id)
    WHERE performance_eligible IS TRUE`);
  Logger.info('[迁移] 模型性能字段与快照表已就绪');
  await backfillModelPerformanceEligibility(db);
}

/**
 * Old rows can prove TTFT and total duration, but lack first-text/flow anchors
 * needed for throughput. Mark only the base cohort and leave decode empty.
 */
async function backfillModelPerformanceEligibility(db = defaultPool, now = new Date()) {
  const end = now instanceof Date ? now : new Date(now);
  const start = new Date(end.getTime() - PERFORMANCE_WINDOW_HOURS * 60 * 60 * 1000);
  const result = await db.query(`
    UPDATE usage_records
    SET performance_eligible = (
          is_stream IS TRUE
          AND error_message IS NULL
          AND completion_tokens >= $3
          AND ttft_ms > 0
          AND e2e_ms IS NOT NULL
          AND e2e_ms >= ttft_ms
          AND COALESCE(request_type, '') <> 'model_test'
        ),
        decode_eligible = FALSE,
        decode_exclusion = CASE WHEN (
          is_stream IS TRUE
          AND error_message IS NULL
          AND completion_tokens >= $3
          AND ttft_ms > 0
          AND e2e_ms IS NOT NULL
          AND e2e_ms >= ttft_ms
          AND COALESCE(request_type, '') <> 'model_test'
        ) THEN 'legacy_unverified' ELSE 'legacy_ineligible' END,
        metric_schema_version = COALESCE(metric_schema_version, $4)
    WHERE created_at >= $1 AND created_at < $2
      AND metric_schema_version IS NULL
  `, [start, end, PERFORMANCE_MIN_OUTPUT_TOKENS, PERFORMANCE_POLICY_VERSION]);
  return result.rowCount || 0;
}

/**
 * Rebuild all current snapshots atomically. Re-running with the same `now` is
 * idempotent; a failure rolls back and leaves the previous snapshots intact.
 */
async function refreshModelPerformanceSnapshots(db = defaultPool, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const windowHours = options.windowHours || PERFORMANCE_WINDOW_HOURS;
  const minSamples = options.minSamples || MIN_SAMPLES;
  const windowStart = new Date(now.getTime() - windowHours * 60 * 60 * 1000);
  const ownClient = options.acquireClient != null
    ? options.acquireClient
    : typeof db.connect === 'function' && typeof db.totalCount === 'number';
  const client = ownClient ? await db.connect() : db;
  try {
    if (ownClient) await client.query('BEGIN');
    await client.query('DELETE FROM model_performance_snapshots');
    await client.query(`
      WITH base AS (
        SELECT model_id, provider_id, ttft_ms, e2e_ms,
               CASE WHEN decode_eligible IS TRUE AND decode_ms > 0
                    THEN decode_tokens * 1000.0 / decode_ms END AS tps
        FROM usage_records
        WHERE performance_eligible IS TRUE
          AND created_at >= $1 AND created_at < $2
          AND model_id IS NOT NULL
          AND provider_id IS NOT NULL
      ), agg AS (
        SELECT model_id, provider_id, COUNT(*)::int AS base_n,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms) AS ttft,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY e2e_ms) AS total,
               COUNT(tps)::int AS tps_n,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY tps) FILTER (WHERE tps IS NOT NULL) AS tps
        FROM base
        GROUP BY model_id, provider_id
      )
      INSERT INTO model_performance_snapshots
        (model_id, provider_id, window_start, window_end, computed_at,
         base_n, ttft_p50_ms, total_p50_ms, tps_n, tps_p50, state, policy_version)
      SELECT model_id, provider_id, $1, $2, $3,
             base_n,
             CASE WHEN base_n >= $4 THEN ttft END,
             CASE WHEN base_n >= $4 THEN total END,
             tps_n,
             CASE WHEN base_n >= $4 AND tps_n >= $4 THEN tps END,
             CASE WHEN base_n >= $4 THEN 'ok' ELSE 'insufficient' END,
             $5
      FROM agg
    `, [windowStart, now, now, minSamples, PERFORMANCE_POLICY_VERSION]);
    if (ownClient) await client.query('COMMIT');
    return { windowStart, windowEnd: now, computedAt: now };
  } catch (error) {
    if (ownClient) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (ownClient) client.release();
  }
}

async function getModelCardMetricsV2Enabled(db = defaultPool, env = process.env) {
  if (env.MODEL_CARD_METRICS_V2 != null && env.MODEL_CARD_METRICS_V2 !== '') {
    return !['0', 'false', 'off', 'disabled'].includes(String(env.MODEL_CARD_METRICS_V2).toLowerCase());
  }
  try {
    const result = await db.query("SELECT value FROM settings WHERE key = 'model_card_metrics_v2' LIMIT 1");
    if (!result.rows.length) return true;
    const value = result.rows[0].value;
    return value !== false && value !== 'false';
  } catch (_) {
    return true;
  }
}

function buildPerformancePayload(row, now = new Date()) {
  const windowEnd = row?.window_end ? new Date(row.window_end) : new Date(now);
  const windowStart = row?.window_start
    ? new Date(row.window_start)
    : new Date(windowEnd.getTime() - PERFORMANCE_WINDOW_HOURS * 60 * 60 * 1000);
  if (!row) {
    return {
      source: PERFORMANCE_SOURCE,
      policy_version: PERFORMANCE_POLICY_VERSION,
      window_hours: PERFORMANCE_WINDOW_HOURS,
      window_start: windowStart.toISOString(),
      window_end: windowEnd.toISOString(),
      computed_at: null,
      state: 'no_data',
      min_samples: MIN_SAMPLES,
      ttft_ms: { p50: null, n: 0 },
      total_ms: { p50: null, n: 0 },
      output_tps: { p50: null, n: 0 },
    };
  }
  const baseN = Number(row.base_n) || 0;
  const state = baseN === 0 ? 'no_data' : (baseN >= MIN_SAMPLES ? 'ok' : 'insufficient');
  return {
    source: PERFORMANCE_SOURCE,
    policy_version: Number(row.policy_version) || PERFORMANCE_POLICY_VERSION,
    window_hours: PERFORMANCE_WINDOW_HOURS,
    window_start: windowStart.toISOString(),
    window_end: windowEnd.toISOString(),
    computed_at: row.computed_at ? new Date(row.computed_at).toISOString() : null,
    state,
    min_samples: MIN_SAMPLES,
    ttft_ms: {
      p50: state === 'ok' ? round(row.ttft_p50_ms, 0) : null,
      n: baseN,
    },
    total_ms: {
      p50: state === 'ok' ? round(row.total_p50_ms, 0) : null,
      n: baseN,
    },
    output_tps: {
      p50: state === 'ok' && Number(row.tps_n) >= MIN_SAMPLES ? round(row.tps_p50, 1) : null,
      n: Number(row.tps_n) || 0,
    },
  };
}

async function attachModelPerformance(models, db = defaultPool, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return models;
  const now = options.now instanceof Date ? options.now : new Date();
  let rows;
  try {
    rows = (await db.query(`SELECT model_id, provider_id, window_start, window_end, computed_at,
      base_n, ttft_p50_ms, total_p50_ms, tps_n, tps_p50, state, policy_version
      FROM model_performance_snapshots`)).rows;
  } catch (_) {
    rows = [];
  }
  const map = new Map(rows.map(row => [`${row.model_id}\u0000${row.provider_id}`, row]));
  for (const model of models) {
    const providerId = model.provider_id || model.provider || '';
    const row = map.get(`${model.model_id || model.id}\u0000${providerId}`);
    model.performance = buildPerformancePayload(row, now);
  }
  return models;
}

async function runModelPerformanceRefresh(db = defaultPool) {
  if (snapshotRunning) return null;
  snapshotRunning = true;
  try {
    return await refreshModelPerformanceSnapshots(db);
  } catch (error) {
    Logger.error(`[模型性能快照] 刷新失败: ${error.message}`);
    throw error;
  } finally {
    snapshotRunning = false;
  }
}

function startModelPerformanceScheduler() {
  if (snapshotTimer) return snapshotTimer;
  const delayed = setTimeout(() => {
    void runModelPerformanceRefresh().catch(() => {});
  }, 5000);
  delayed.unref?.();
  snapshotTimer = setInterval(() => {
    void runModelPerformanceRefresh().catch(() => {});
  }, SNAPSHOT_INTERVAL_MS);
  snapshotTimer.unref?.();
  return snapshotTimer;
}

function stopModelPerformanceScheduler() {
  if (snapshotTimer) clearInterval(snapshotTimer);
  snapshotTimer = null;
}

module.exports = {
  ensureModelPerformanceSchema,
  backfillModelPerformanceEligibility,
  refreshModelPerformanceSnapshots,
  getModelCardMetricsV2Enabled,
  buildPerformancePayload,
  attachModelPerformance,
  runModelPerformanceRefresh,
  startModelPerformanceScheduler,
  stopModelPerformanceScheduler,
  SNAPSHOT_INTERVAL_MS,
};
