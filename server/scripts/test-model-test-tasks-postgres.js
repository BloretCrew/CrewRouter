'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { createTestTaskStore } = require('../utils/model-test-tasks');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('PostgreSQL model-test task store', { concurrency: false }, async context => {
  const cluster = createIsolatedPostgresFixture(context, 'model-test-tasks');
  const pool = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(pool);

  await pool.query(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    INSERT INTO users (id) VALUES (1), (2);
    CREATE TABLE model_test_results (
      model_id VARCHAR(255) PRIMARY KEY CHECK (model_id <> 'reject-save'),
      ok BOOLEAN NOT NULL,
      latency_ms INTEGER,
      tokens_per_second DECIMAL(10,2),
      total_tokens INTEGER,
      error TEXT,
      tested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE model_test_tasks (
      id UUID PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      request_id VARCHAR(100) NOT NULL,
      model_ids JSONB NOT NULL,
      total INTEGER NOT NULL CHECK (total > 0),
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','running','completed','failed','canceled','interrupted')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMPTZ,
      UNIQUE(user_id, request_id)
    )
  `);

  const store = createTestTaskStore(pool);

  await context.test('ready upgrades legacy tables and tolerates repeated/concurrent calls', async () => {
    const other = createTestTaskStore(pool);
    await Promise.all([store.ready(), store.ready(), other.ready(), other.ready()]);
    await store.ready();
    const columns = (await pool.query(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'model_test_tasks'`)).rows.map(row => row.column_name);
    for (const column of ['completed', 'results', 'error', 'lease_until', 'lease_token']) {
      assert.ok(columns.includes(column), `missing upgraded column ${column}`);
    }
  });

  await context.test('create is idempotent per user and request id', async () => {
    const first = await store.create(1, ['model-a', 'model-a', 'model-b'], 'same-request');
    assert.equal(first.created, true);
    assert.deepEqual(first.job.model_ids, ['model-a', 'model-b']);
    assert.equal(first.job.total, 2);
    const second = await store.create(1, ['model-c'], 'same-request');
    assert.equal(second.created, false);
    assert.equal(second.job.id, first.job.id);
    assert.deepEqual(second.job.model_ids, ['model-a', 'model-b']);
    const otherUser = await store.create(2, ['model-c'], 'same-request');
    assert.equal(otherUser.created, true);
    assert.notEqual(otherUser.job.id, first.job.id);
  });

  await context.test('claim is exclusive and expired leases can be reclaimed', async () => {
    const created = await store.create(1, ['model-a'], 'claim-request');
    const id = created.job.id;
    const results = await Promise.all([store.claim(id), store.claim(id)]);
    const claimed = results.filter(Boolean);
    assert.equal(claimed.length, 1);
    assert.match(claimed[0].leaseToken, /^[0-9a-f-]{36}$/i);
    assert.equal(claimed[0].status, 'running');

    const before = (await store.activeTasks()).find(task => task.id === id).lease_until;
    await sleep(15);
    assert.equal(await store.renew(id, claimed[0].leaseToken), true);
    const renewed = (await store.activeTasks()).find(task => task.id === id).lease_until;
    assert.ok(new Date(renewed) > new Date(before));

    await pool.query(`UPDATE model_test_tasks SET lease_until = CURRENT_TIMESTAMP - INTERVAL '1 second'
      WHERE id = $1`, [id]);
    const reclaimed = await store.claim(id);
    assert.ok(reclaimed);
    assert.notEqual(reclaimed.leaseToken, claimed[0].leaseToken);
    assert.equal(await store.renew(id, claimed[0].leaseToken), false);
    assert.equal(await store.renew(id, reclaimed.leaseToken), true);
  });

  await context.test('finishResult writes task and model result atomically and idempotently', async () => {
    const created = await store.create(1, ['atomic-a', 'atomic-b'], 'atomic-request');
    const claimed = await store.claim(created.job.id);
    const result = {
      ok: true, model: 'Atomic A', latency_ms: 42, tokens_per_second: 12.5, total_tokens: 20,
    };
    assert.equal(await store.finishResult(created.job.id, 'atomic-a', result, claimed.leaseToken), true);
    const once = await store.get(1, created.job.id);
    assert.equal(once.completed, 1);
    assert.equal(once.results.length, 1);
    assert.equal(once.results[0].modelId, 'atomic-a');
    assert.ok(once.results[0].tested_at);
    const saved = (await pool.query('SELECT * FROM model_test_results WHERE model_id = $1', ['atomic-a'])).rows[0];
    assert.equal(saved.ok, true);
    assert.equal(saved.latency_ms, 42);
    assert.equal(Number(saved.tokens_per_second), 12.5);
    assert.equal(saved.total_tokens, 20);

    assert.equal(await store.finishResult(created.job.id, 'atomic-a', { ok: false, error: 'late' }, claimed.leaseToken), true);
    const duplicate = await store.get(1, created.job.id);
    assert.equal(duplicate.results.length, 1);
    assert.equal(duplicate.results[0].ok, true);
    const afterDuplicate = (await pool.query('SELECT ok FROM model_test_results WHERE model_id = $1', ['atomic-a'])).rows[0];
    assert.equal(afterDuplicate.ok, true);

    const failedCreate = await store.create(1, ['reject-save'], 'rollback-request');
    const failedClaim = await store.claim(failedCreate.job.id);
    await assert.rejects(store.finishResult(failedCreate.job.id, 'reject-save', { ok: true }, failedClaim.leaseToken));
    const rolledBack = await store.get(1, failedCreate.job.id);
    assert.equal(rolledBack.completed, 0);
    assert.deepEqual(rolledBack.results, []);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM model_test_results WHERE model_id = $1', ['reject-save'])).rows[0].count, 0);

    assert.equal(await store.finishResult(created.job.id, 'atomic-b', { ok: false, error: 'down' }, claimed.leaseToken), false);
    const completed = await store.get(1, created.job.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.completed, 2);
    assert.ok(completed.finished_at);
  });

  await context.test('cancel rejects results from the old lease', async () => {
    const created = await store.create(1, ['cancel-model'], 'cancel-request');
    const claimed = await store.claim(created.job.id);
    const canceled = await store.cancel(1, created.job.id);
    assert.equal(canceled.status, 'canceled');
    assert.equal(await store.finishResult(created.job.id, 'cancel-model', { ok: true }, claimed.leaseToken), false);
    const final = await store.get(1, created.job.id);
    assert.equal(final.status, 'canceled');
    assert.equal(final.results.length, 0);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM model_test_results WHERE model_id = $1', ['cancel-model'])).rows[0].count, 0);
  });

  await context.test('boot resumes partial work and completes finished work', async () => {
    const partial = await store.create(1, ['partial-a', 'partial-b'], 'boot-partial');
    const done = await store.create(1, ['done-a'], 'boot-done');
    await store.claim(partial.job.id);
    await store.claim(done.job.id);
    await pool.query(`UPDATE model_test_tasks
      SET results = $2::jsonb, completed = 1, status = 'running',
          lease_token = $3, lease_until = CURRENT_TIMESTAMP + INTERVAL '90 seconds'
      WHERE id = $1`, [partial.job.id, JSON.stringify([{ modelId: 'partial-a', ok: true }]), randomUUID()]);
    await pool.query(`UPDATE model_test_tasks
      SET results = $2::jsonb, completed = 1, status = 'running',
          lease_token = $3, lease_until = CURRENT_TIMESTAMP + INTERVAL '90 seconds'
      WHERE id = $1`, [done.job.id, JSON.stringify([{ modelId: 'done-a', ok: true }]), randomUUID()]);

    await store.boot();
    const resumed = await store.get(1, partial.job.id);
    assert.equal(resumed.status, 'pending');
    assert.equal(resumed.completed, 1);
    assert.equal(resumed.results.length, 1);
    const finished = await store.get(1, done.job.id);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.completed, 1);
    assert.ok(finished.finished_at);
    const active = await store.listActive();
    assert.ok(active.some(task => task.id === partial.job.id));
    assert.ok(!active.some(task => task.id === done.job.id));
    const leases = (await pool.query(`SELECT lease_token, lease_until FROM model_test_tasks
      WHERE id = ANY($1::uuid[])`, [[partial.job.id, done.job.id]])).rows;
    assert.ok(leases.every(row => row.lease_token === null && row.lease_until === null));

    const claimed = await store.claim(partial.job.id);
    assert.ok(claimed);
    assert.deepEqual(claimed.results.map(entry => entry.modelId), ['partial-a']);
    assert.equal(await store.finishResult(partial.job.id, 'partial-b', { ok: true }, claimed.leaseToken), false);
    assert.equal((await store.get(1, partial.job.id)).status, 'completed');
  });
});
