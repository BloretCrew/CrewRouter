'use strict';

const { withSchemaLock, ensureOnlineIndexes } = require('./postgres-online-indexes');
const schemaByPool = new WeakMap();
const SCHEMA_LOCK = 'client_events_schema';
const EXTRA_COLUMNS = ['api_key_id', 'logical_session_id', 'parent_session_id', 'session_id_source', 'session_confidence'];
const INDEXES = [
  ['idx_client_events_ts', '(ts DESC)'],
  ['idx_client_events_session', '(session_id)'],
  ['idx_client_events_session_order', '(user_id, logical_session_id, ts, id)'],
  ['idx_client_events_event_id', "(user_id, harness, md5(payload->>'event_id')) WHERE (payload->>'event_id') IS NOT NULL"],
];

function ensureClientEventsSchema(pool) {
  let pending = schemaByPool.get(pool);
  if (!pending) {
    pending = migrate(pool).catch(error => {
      schemaByPool.delete(pool);
      throw error;
    });
    schemaByPool.set(pool, pending);
  }
  return pending;
}

async function migrate(pool) {
  const client = await pool.connect();
  let releaseError;
  try {
    await withSchemaLock(client, SCHEMA_LOCK, async () => {
      await ensureColumns(client);
      await ensureOnlineIndexes(client, 'client_events', INDEXES, ['idx_client_events_logical_session']);
    });
  } catch (error) {
    releaseError = error;
    throw error;
  } finally {
    client.release(releaseError);
  }
}

async function ensureColumns(client) {
  const { rows } = await client.query(`SELECT attname FROM pg_attribute
    WHERE attrelid = to_regclass('client_events') AND attnum > 0 AND NOT attisdropped
      AND attname = ANY($1::text[])`, [EXTRA_COLUMNS]);
  if (rows.length === EXTRA_COLUMNS.length) return;
  await client.query(`CREATE TABLE IF NOT EXISTS client_events (
      id BIGSERIAL PRIMARY KEY,
      api_key_id INTEGER,
      user_id INTEGER,
      harness TEXT NOT NULL,
      event TEXT NOT NULL,
      session_id TEXT,
      tool_name TEXT,
      cwd TEXT,
      ts TIMESTAMPTZ NOT NULL DEFAULT now(),
      payload JSONB DEFAULT '{}'::jsonb,
      logical_session_id TEXT,
      parent_session_id TEXT,
      session_id_source TEXT,
      session_confidence TEXT
    );
    ALTER TABLE client_events
      ADD COLUMN IF NOT EXISTS api_key_id INTEGER,
      ADD COLUMN IF NOT EXISTS logical_session_id TEXT,
      ADD COLUMN IF NOT EXISTS parent_session_id TEXT,
      ADD COLUMN IF NOT EXISTS session_id_source TEXT,
      ADD COLUMN IF NOT EXISTS session_confidence TEXT`);
}

module.exports = { ensureClientEventsSchema };
