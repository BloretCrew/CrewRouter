'use strict';

const { DAILY_USAGE_KEYS, DAILY_USAGE_GROUP, DAILY_USAGE_METRICS } = require('./usage-daily-metrics');

const METRIC_COLUMNS = Object.keys(DAILY_USAGE_METRICS);

async function lockUsageHistory(db) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('usage-daily-history', 0))");
}

async function ensurePurgedUsageHistory(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS usage_daily_snapshot_records (
    usage_id BIGINT PRIMARY KEY
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS usage_purged_daily_agg (
    agg_date DATE NOT NULL, user_id INTEGER NOT NULL, model_id VARCHAR(100) NOT NULL,
    api_key_id INTEGER NOT NULL, request_source TEXT NOT NULL,
    ${METRIC_COLUMNS.map(metric => `${metric} ${metric === 'cost' ? 'NUMERIC' : 'BIGINT'} NOT NULL`).join(',\n    ')},
    PRIMARY KEY (${DAILY_USAGE_KEYS})
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_usage_purged_user_date ON usage_purged_daily_agg (user_id, agg_date)`);
}

async function archivePurgedUsage(db, ids) {
  if (!ids.length) return;
  await db.query(`INSERT INTO usage_purged_daily_agg AS existing (${DAILY_USAGE_KEYS}, ${METRIC_COLUMNS.join(', ')})
    SELECT ${DAILY_USAGE_GROUP}, ${Object.values(DAILY_USAGE_METRICS).join(', ')}
    FROM usage_records WHERE id = ANY($1::bigint[])
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT (${DAILY_USAGE_KEYS}) DO UPDATE SET
      ${METRIC_COLUMNS.map(metric => `${metric} = existing.${metric} + EXCLUDED.${metric}`).join(', ')}`, [ids]);
}

module.exports = { ensurePurgedUsageHistory, archivePurgedUsage, lockUsageHistory };
