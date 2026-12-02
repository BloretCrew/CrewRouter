'use strict';

const { withTransaction } = require('./postgres-transaction');

function withReadSnapshot(db, read, { allowExistingClient = false } = {}) {
  return withTransaction(db, read, { readSnapshot: true, allowExistingClient });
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
