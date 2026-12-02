'use strict';

const schemaByPool = new WeakMap();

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
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('client_events_schema'))");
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
    )`);
    await client.query(`ALTER TABLE client_events
      ADD COLUMN IF NOT EXISTS api_key_id INTEGER,
      ADD COLUMN IF NOT EXISTS logical_session_id TEXT,
      ADD COLUMN IF NOT EXISTS parent_session_id TEXT,
      ADD COLUMN IF NOT EXISTS session_id_source TEXT,
      ADD COLUMN IF NOT EXISTS session_confidence TEXT`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_client_events_ts ON client_events (ts DESC);
      CREATE INDEX IF NOT EXISTS idx_client_events_session ON client_events (session_id);
      CREATE INDEX IF NOT EXISTS idx_client_events_logical_session ON client_events (user_id, logical_session_id, ts);
      CREATE INDEX IF NOT EXISTS idx_client_events_event_id ON client_events (user_id, harness, md5(payload->>'event_id'))
        WHERE (payload->>'event_id') IS NOT NULL`);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

module.exports = { ensureClientEventsSchema };
