'use strict';

const { PURGE_ELIGIBILITY } = require('./usage-retention-sql');
const { sessionKeySql, sessionOrderColumns } = require('./usage-session-sql');

const INDEXES = [
  ['idx_usage_records_user_created_id', 'user_id, created_at DESC, id DESC'],
  ['idx_usage_records_created_id', 'created_at DESC, id DESC'],
];
const LEGACY_INDEXES = ['idx_usage_records_user_created', 'idx_usage_records_created'];
const LOCK = 'usage_records_pagination_indexes';

async function ensureUsageLogIndexes(client) {
  await ensureIndexes(client, INDEXES, LEGACY_INDEXES);
}

async function ensureUsagePurgeIndex(client) {
  await ensureIndexes(client, [['idx_usage_records_purge_created_id', 'created_at, id', PURGE_ELIGIBILITY]], []);
}

async function ensureUsageSessionIndex(client) {
  const columns = `user_id, md5(${sessionKeySql()}), ${sessionOrderColumns()}`;
  await ensureIndexes(client, [['idx_usage_records_session_order', columns]], []);
}

async function ensureIndexes(client, indexes, legacyIndexes) {
  await client.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK]);
  try {
    const { rows } = await client.query(`
      SELECT index_class.relname, index_state.indisvalid,
             format('%I.%I', index_schema.nspname, index_class.relname) AS qualified_name
      FROM pg_index index_state JOIN pg_class index_class ON index_class.oid = index_state.indexrelid
      JOIN pg_namespace index_schema ON index_schema.oid = index_class.relnamespace
      WHERE index_state.indrelid = 'usage_records'::regclass AND index_class.relname = ANY($1::text[])
    `, [[...indexes.map(([name]) => name), ...legacyIndexes]]);
    const existing = new Map(rows.map(row => [row.relname, row]));
    for (const [name, columns, predicate] of indexes) {
      const index = existing.get(name);
      if (index?.indisvalid) continue;
      if (index) await client.query(`DROP INDEX CONCURRENTLY ${index.qualified_name}`);
      await client.query(`CREATE INDEX CONCURRENTLY ${name} ON usage_records (${columns})${predicate ? ` WHERE ${predicate}` : ''}`);
    }
    for (const name of legacyIndexes) {
      const legacy = existing.get(name);
      if (legacy) await client.query(`DROP INDEX CONCURRENTLY ${legacy.qualified_name}`);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK]);
  }
}

module.exports = { ensureUsageLogIndexes, ensureUsagePurgeIndex, ensureUsageSessionIndex };
