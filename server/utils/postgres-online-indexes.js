'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');

const SCHEMA_LOCK_WAIT_MS = 30_000;
const SCHEMA_LOCK_RETRY_MS = 50;

async function acquireSchemaLock(client, lock, waitTimeoutMs) {
  const deadline = performance.now() + waitTimeoutMs;
  do {
    const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [lock]);
    if (rows[0].locked) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(SCHEMA_LOCK_RETRY_MS, remaining));
  } while (performance.now() < deadline);
  const error = new Error(`Timed out after ${waitTimeoutMs} ms waiting for PostgreSQL schema lock: ${lock}`);
  error.code = 'ERR_SCHEMA_LOCK_TIMEOUT';
  throw error;
}

async function releaseSchemaLock(client, lock) {
  const { rows } = await client.query('SELECT pg_advisory_unlock(hashtext($1)) AS unlocked', [lock]);
  if (!rows[0].unlocked) throw new Error(`PostgreSQL schema lock was not held: ${lock}`);
}

async function withSchemaLock(client, lock, operation, { waitTimeoutMs = SCHEMA_LOCK_WAIT_MS } = {}) {
  await acquireSchemaLock(client, lock, waitTimeoutMs);
  let operationFailed = false;
  let operationError;
  try {
    return await operation();
  } catch (error) {
    operationFailed = true;
    operationError = error;
    throw error;
  } finally {
    try {
      await releaseSchemaLock(client, lock);
    } catch (unlockError) {
      if (!operationFailed) throw unlockError;
      throw new AggregateError([operationError, unlockError],
        `${operationError?.message ?? operationError}; failed to release PostgreSQL schema lock ${lock}: ${unlockError.message}`,
        { cause: operationError });
    }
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
