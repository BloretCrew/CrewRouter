'use strict';

const { DAILY_USAGE_KEYS, DAILY_USAGE_GROUP, DAILY_USAGE_METRICS } = require('./usage-daily-metrics');
const { withTransaction } = require('./postgres-transaction');

const METRIC_COLUMNS = Object.keys(DAILY_USAGE_METRICS);
const PURGED_TABLE = 'usage_purged_daily_agg';
const OVERLAP_TABLE = 'usage_purged_snapshot_overlap';

async function lockUsageHistory(db) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('usage-daily-history', 0))");
}

async function ensurePurgedUsageHistory(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS usage_daily_snapshot_records (
    usage_id BIGINT PRIMARY KEY
  )`);
  await db.query('ALTER TABLE IF EXISTS usage_daily_agg ADD COLUMN IF NOT EXISTS tracks_requests BOOLEAN NOT NULL DEFAULT FALSE');
  for (const table of [PURGED_TABLE, OVERLAP_TABLE]) {
    await db.query(`CREATE TABLE IF NOT EXISTS ${table} (
      agg_date DATE NOT NULL, user_id INTEGER NOT NULL, model_id VARCHAR(100) NOT NULL,
      api_key_id INTEGER NOT NULL, request_source TEXT NOT NULL,
      ${METRIC_COLUMNS.map(metric => `${metric} ${metric === 'cost' ? 'NUMERIC' : 'BIGINT'} NOT NULL`).join(',\n      ')},
      PRIMARY KEY (${DAILY_USAGE_KEYS})
    )`);
  }
  await db.query(`CREATE INDEX IF NOT EXISTS idx_usage_purged_user_date ON usage_purged_daily_agg (user_id, agg_date)`);
  await db.query('CREATE INDEX IF NOT EXISTS idx_usage_purged_overlap_user_date ON usage_purged_snapshot_overlap (user_id, agg_date)');
}

function removeHistoricalSnapshotOrphans(db) {
  return removeHistoricalOrphans(db, 'migration_usage_snapshot_orphans_v1', 'usage_daily_snapshot_records');
}

function removeHistoricalProviderArchiveOrphans(db) {
  return removeHistoricalOrphans(db, 'migration_provider_usage_archive_orphans_v1', 'provider_usage_archived');
}

async function removeHistoricalOrphans(db, markerKey, table) {
  return withTransaction(db, async client => {
    const marker = await client.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [markerKey, JSON.stringify({ completed: true })]
    );
    if (!marker.rowCount) return 0;
    await lockUsageHistory(client);
    const result = await client.query(`DELETE FROM ${table} membership
      WHERE NOT EXISTS (SELECT 1 FROM usage_records usage WHERE usage.id = membership.usage_id)`);
    return result.rowCount;
  });
}

async function archivePurgedUsage(db, ids) {
  if (!ids.length) return;
  const accumulate = (table, source) => `INSERT INTO ${table} AS existing (${DAILY_USAGE_KEYS}, ${METRIC_COLUMNS.join(', ')})
    SELECT ${DAILY_USAGE_GROUP}, ${Object.values(DAILY_USAGE_METRICS).join(', ')}
    FROM ${source}
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
    ON CONFLICT (${DAILY_USAGE_KEYS}) DO UPDATE SET
      ${METRIC_COLUMNS.map(metric => `${metric} = existing.${metric} + EXCLUDED.${metric}`).join(', ')}`;
  await db.query(`WITH removed_membership AS (
    DELETE FROM usage_daily_snapshot_records WHERE usage_id = ANY($1::bigint[])
    RETURNING usage_id
  ), candidates AS MATERIALIZED (
    SELECT usage.*, membership.usage_id IS NOT NULL AS in_snapshot
    FROM usage_records usage LEFT JOIN removed_membership membership ON membership.usage_id = usage.id
    WHERE usage.id = ANY($1::bigint[])
  ), archived_overlap AS (
    ${accumulate(OVERLAP_TABLE, 'candidates WHERE in_snapshot')}
  )
  ${accumulate(PURGED_TABLE, 'candidates')}`, [ids]);
}

module.exports = {
  ensurePurgedUsageHistory, removeHistoricalSnapshotOrphans, removeHistoricalProviderArchiveOrphans,
  archivePurgedUsage, lockUsageHistory,
};
