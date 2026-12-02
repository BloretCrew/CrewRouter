'use strict';

async function withTransaction(db, operation, { readSnapshot = false, allowExistingClient = false } = {}) {
  if (allowExistingClient && (typeof db.connect !== 'function' || typeof db.totalCount !== 'number')) return operation(db);
  const client = await db.connect();
  let releaseError;
  try {
    await client.query(readSnapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

module.exports = { withTransaction };
