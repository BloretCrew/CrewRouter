'use strict';

async function withReadSnapshot(pool, read) {
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await read(client);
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

async function readCursorBatches(client, sql, params, batchSize, consume) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('Invalid cursor batch size');
  await client.query(`DECLARE read_snapshot_rows NO SCROLL CURSOR FOR ${sql}`, params);
  for (;;) {
    const { rows } = await client.query(`FETCH FORWARD ${batchSize} FROM read_snapshot_rows`);
    if (rows.length) await consume(rows);
    if (rows.length < batchSize) break;
  }
  await client.query('CLOSE read_snapshot_rows');
}

module.exports = { withReadSnapshot, readCursorBatches };
