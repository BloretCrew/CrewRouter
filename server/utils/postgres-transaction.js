'use strict';

async function withTransaction(db, operation, { readSnapshot = false, allowExistingClient = false } = {}) {
  if (allowExistingClient && (typeof db.connect !== 'function' || typeof db.totalCount !== 'number')) return operation(db);
  const client = await db.connect();
  let releaseError;
  let connectionError;
  const onError = error => { connectionError ??= error; };
  try {
    client.on?.('error', onError);
    await client.query(readSnapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    const result = await operation(client);
    if (connectionError) throw connectionError;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    client.removeListener?.('error', onError);
    client.release(releaseError ?? connectionError);
  }
}

module.exports = { withTransaction };
