'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Pool } = require('pg');
const { ensureClientEventsSchema } = require('../utils/client-events-schema');
const { insertClientEvent } = require('../utils/client-events-write');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

test('客户端事件读写共享初始化，补齐旧表并允许失败重试', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'client-events-schema');
  const pool = cluster.track(new Pool({ ...cluster.connection, max: 1 }));
  const peer = cluster.track(new Pool({ ...cluster.connection, max: 1 }));
  await cluster.assertIsolation(pool);
  await pool.query(`CREATE TABLE client_events (
    id bigserial PRIMARY KEY, user_id integer, harness text NOT NULL, event text NOT NULL,
    session_id text, tool_name text, cwd text, ts timestamptz DEFAULT now(), payload jsonb
  );
  INSERT INTO client_events (user_id, harness, event) VALUES (42, 'test', 'session_start');
  ALTER TABLE client_events RENAME COLUMN ts TO legacy_ts`);
  const failed = ensureClientEventsSchema(pool);
  assert.equal(ensureClientEventsSchema(pool), failed);
  await assert.rejects(failed, /column "ts" does not exist/);
  const columns = await pool.query(`SELECT column_name FROM information_schema.columns
    WHERE table_name = 'client_events' AND column_name = 'api_key_id'`);
  assert.equal(columns.rowCount, 1);
  await pool.query('ALTER TABLE client_events RENAME COLUMN legacy_ts TO ts');
  await pool.query("INSERT INTO client_events (user_id, harness, event) VALUES (42, 'test', 'session_start')");
  await assert.rejects(pool.query('CREATE UNIQUE INDEX CONCURRENTLY idx_client_events_event_id ON client_events (user_id)'), { code: '23505' });

  const ready = ensureClientEventsSchema(pool);
  assert.notEqual(ready, failed);
  await Promise.all([ready, ensureClientEventsSchema(peer)]);
  assert.equal(ensureClientEventsSchema(pool), ready);
  const { rows } = await pool.query(`UPDATE client_events SET api_key_id = 7, logical_session_id = 'shared'
    WHERE id = 1 RETURNING api_key_id, logical_session_id, event`);
  assert.deepEqual(rows, [{ api_key_id: 7, logical_session_id: 'shared', event: 'session_start' }]);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS total FROM pg_indexes WHERE tablename = 'client_events'")).rows[0].total, 5);
  assert.equal((await pool.query("SELECT indisvalid FROM pg_index WHERE indexrelid = 'idx_client_events_event_id'::regclass")).rows[0].indisvalid, true);

  const values = (userId, harness) => [7, userId, harness, 'session_start', null, null, null, null,
    JSON.stringify({ event_id: 'repeat' }), 'shared', null, null, null];
  const results = await Promise.all([pool, peer].map(database => insertClientEvent(database, values(42, 'test'), 'repeat')));
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(await insertClientEvent(pool, values(99, 'test'), 'repeat'), true);
  assert.equal(await insertClientEvent(pool, values(42, 'other'), 'repeat'), true);
  assert.equal(await insertClientEvent(pool, values(null, 'test'), 'repeat'), true);
  assert.equal(await insertClientEvent(peer, values(null, 'test'), 'repeat'), false);
  assert.equal(await insertClientEvent(pool, values(42, 'test'), null), true);
});
