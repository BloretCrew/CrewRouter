'use strict';

const { PURGE_ELIGIBILITY, SESSION_ID } = require('./usage-retention-sql');
const { sessionKeySql, sessionOrderColumns } = require('./usage-session-sql');
const { withSchemaLock, ensureOnlineIndexes } = require('./postgres-online-indexes');

const INDEXES = [
  ['idx_usage_records_user_created_id', '(user_id, created_at DESC, id DESC)'],
  ['idx_usage_records_created_id', '(created_at DESC, id DESC)'],
];
const LEGACY_INDEXES = ['idx_usage_records_user_created', 'idx_usage_records_created'];
const LOCK = 'usage_records_pagination_indexes';

async function ensureUsageLogIndexes(client) {
  await ensureIndexes(client, INDEXES, LEGACY_INDEXES);
}

async function ensureUsagePurgeIndex(client) {
  await ensureIndexes(client, [['idx_usage_records_purge_v2_created_id', `(created_at, id) WHERE ${PURGE_ELIGIBILITY}`]],
    ['idx_usage_records_purge_created_id']);
}

async function ensureUsageSessionIndex(client) {
  const columns = `user_id, md5(${sessionKeySql()}), ${sessionOrderColumns()}`;
  await ensureIndexes(client, [['idx_usage_records_session_order', `(${columns})`]]);
}

async function ensureUsageCompressionIndex(client) {
  await ensureIndexes(client, [['idx_usage_records_compression_session_v2',
    `(md5(${SESSION_ID}), created_at, id) WHERE ${SESSION_ID} IS NOT NULL`]],
  ['idx_usage_records_compression_session']);
}

async function ensureIndexes(client, indexes, legacyIndexes) {
  await withSchemaLock(client, LOCK, () => ensureOnlineIndexes(client, 'usage_records', indexes, legacyIndexes));
}

module.exports = { ensureUsageLogIndexes, ensureUsagePurgeIndex, ensureUsageSessionIndex, ensureUsageCompressionIndex };
