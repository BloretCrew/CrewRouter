'use strict';

async function ensureUsageLogIndexes(db) {
  await db.query(`CREATE INDEX IF NOT EXISTS idx_usage_records_user_created_id
    ON usage_records (user_id, created_at DESC, id DESC)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_usage_records_created_id
    ON usage_records (created_at DESC, id DESC)`);
  await db.query('DROP INDEX IF EXISTS idx_usage_records_user_created, idx_usage_records_created');
}

module.exports = { ensureUsageLogIndexes };
