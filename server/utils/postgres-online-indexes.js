'use strict';

const { setTimeout: delay } = require('node:timers/promises');

async function withSchemaLock(client, lock, operation) {
  for (;;) {
    const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [lock]);
    if (rows[0].locked) break;
    await delay(50);
  }
  try {
    return await operation();
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lock]);
  }
}

async function ensureOnlineIndexes(client, table, indexes, legacyNames = []) {
  const { rows } = await client.query(`
    SELECT index_class.relname, index_state.indisvalid,
           format('%I.%I', index_schema.nspname, index_class.relname) AS qualified_name
    FROM pg_index index_state JOIN pg_class index_class ON index_class.oid = index_state.indexrelid
    JOIN pg_namespace index_schema ON index_schema.oid = index_class.relnamespace
    WHERE index_state.indrelid = $1::regclass AND index_class.relname = ANY($2::text[])
  `, [table, [...indexes.map(([name]) => name), ...legacyNames]]);
  const existing = new Map(rows.map(row => [row.relname, row]));
  for (const [name, definition] of indexes) {
    const index = existing.get(name);
    if (index?.indisvalid) continue;
    if (index) await client.query(`DROP INDEX CONCURRENTLY ${index.qualified_name}`);
    await client.query(`CREATE INDEX CONCURRENTLY ${name} ON ${table} ${definition}`);
  }
  for (const name of legacyNames) {
    const index = existing.get(name);
    if (index) await client.query(`DROP INDEX CONCURRENTLY ${index.qualified_name}`);
  }
}

module.exports = { withSchemaLock, ensureOnlineIndexes };
