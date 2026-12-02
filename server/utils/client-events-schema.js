'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const schemaByPool = new WeakMap();
const SCHEMA_LOCK = 'client_events_schema';
const EXTRA_COLUMNS = ['api_key_id', 'logical_session_id', 'parent_session_id', 'session_id_source', 'session_confidence'];
const INDEXES = [
  ['idx_client_events_ts', '(ts DESC)'],
  ['idx_client_events_session', '(session_id)'],
  ['idx_client_events_logical_session', '(user_id, logical_session_id, ts)'],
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
  let locked = false;
  try {
    while (!locked) {
      const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [SCHEMA_LOCK]);
      locked = rows[0].locked;
      if (!locked) await delay(50);
    }
    await ensureColumns(client);
    await ensureIndexes(client);
  } finally {
    try { if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [SCHEMA_LOCK]); }
    catch (error) { releaseError = error; }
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

async function ensureIndexes(client) {
  const { rows } = await client.query(`SELECT index_class.relname, index_state.indisvalid,
      format('%I.%I', index_schema.nspname, index_class.relname) AS qualified_name
    FROM pg_index index_state JOIN pg_class index_class ON index_class.oid = index_state.indexrelid
    JOIN pg_namespace index_schema ON index_schema.oid = index_class.relnamespace
    WHERE index_state.indrelid = 'client_events'::regclass AND index_class.relname = ANY($1::text[])`,
  [INDEXES.map(([name]) => name)]);
  const existing = new Map(rows.map(row => [row.relname, row]));
  for (const [name, definition] of INDEXES) {
    const index = existing.get(name);
    if (index?.indisvalid) continue;
    if (index) await client.query(`DROP INDEX CONCURRENTLY ${index.qualified_name}`);
    await client.query(`CREATE INDEX CONCURRENTLY ${name} ON client_events ${definition}`);
  }
}

module.exports = { ensureClientEventsSchema };
