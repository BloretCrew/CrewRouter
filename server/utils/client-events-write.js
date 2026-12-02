'use strict';

const INSERT_EVENT = `INSERT INTO client_events (
  api_key_id, user_id, harness, event, session_id, tool_name, cwd, ts, payload,
  logical_session_id, parent_session_id, session_id_source, session_confidence
) SELECT $1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, now()), $9, $10, $11, $12, $13`;

async function insertClientEvent(pool, values, eventId) {
  if (!eventId) {
    await pool.query(INSERT_EVENT, values);
    return true;
  }

  const userId = values[1];
  const harness = values[2];
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`client-events:${userId ?? ''}:${harness}:${eventId}`]);
    const userFilter = userId == null ? 'user_id IS NULL' : 'user_id = $2';
    const { rowCount } = await client.query(`${INSERT_EVENT}
      WHERE NOT EXISTS (SELECT 1 FROM client_events
        WHERE ${userFilter} AND harness = $3 AND (payload->>'event_id') IS NOT NULL
          AND md5(payload->>'event_id') = md5($14) AND payload->>'event_id' = $14)`,
    [...values, eventId]);
    await client.query('COMMIT');
    return rowCount === 1;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

module.exports = { insertClientEvent };
