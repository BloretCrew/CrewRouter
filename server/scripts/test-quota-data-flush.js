'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

function loadQuotaData(pool) {
  const module = { exports: {} };
  let now = new Date(2026, 0, 1, 10, 30).getTime();
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/quota-data'), 'utf8'), {
    module, process: { env: { CR_EMBEDDED: '1' } }, setInterval: () => ({}), clearInterval() {},
    Date: class extends Date { constructor(...parts) { super(...(parts.length ? parts : [now])); } },
    require(name) {
      if (name === '../models/database') return { pool };
      if (name === '../logger') return { info() {}, error() {} };
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  return { ...module.exports, nextHour() { now += 3600000; } };
}

test('quota flush preserves hours, counts and zero weights across connection and batch failures', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'quota-flush');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE quota_data (user_id INTEGER, model_name TEXT, created_at TIMESTAMP,
    token_used INTEGER, weighted_tokens BIGINT, count INTEGER, quota NUMERIC(10,4),
    PRIMARY KEY (user_id, model_name, created_at))`);

  const writes = [];
  let rejectConnection = true;
  let rejectTail = false;
  const quota = loadQuotaData({ async connect() {
    if (rejectConnection) throw new Error('connection unavailable');
    const client = await db.connect();
    return {
      async query(sql, values) {
        if (values) {
          writes.push(values.length / 7);
          if (rejectTail && values.length < 3500) {
            quota.recordQuotaData(1, 'other', 4, 0, 0.25);
            throw new Error('later batch failed');
          }
        }
        return client.query(sql, values);
      },
      release() { client.release(); },
    };
  } });
  quota.recordQuotaData(1, 'same', 5, 0, 0.25);
  quota.recordQuotaData(1, 'same', 7, 0, 0.5);
  await assert.rejects(quota.flushQuotaData(), /connection unavailable/);
  quota.nextHour();
  quota.recordQuotaData(1, 'same', 6, 3, 1);
  for (let index = 0; index < 499; index++) quota.recordQuotaData(1, `model-${index}`, 1, 1, 0);

  rejectConnection = false;
  rejectTail = true;
  await assert.rejects(quota.flushQuotaData(), /later batch failed/);
  assert.deepEqual(writes, [500, 1]);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM quota_data')).rows[0].count, 0);

  rejectTail = false;
  assert.equal((await quota.flushQuotaData()).flushed, 502);
  const rows = (await db.query(`SELECT model_name, EXTRACT(HOUR FROM created_at)::int AS hour, token_used, weighted_tokens, count, quota
    FROM quota_data WHERE model_name IN ('same', 'other') ORDER BY created_at, model_name`)).rows;
  assert.deepEqual(rows, [
    { model_name: 'same', hour: 10, token_used: 12, weighted_tokens: '0', count: 2, quota: '0.7500' },
    { model_name: 'other', hour: 11, token_used: 4, weighted_tokens: '0', count: 1, quota: '0.2500' },
    { model_name: 'same', hour: 11, token_used: 6, weighted_tokens: '3', count: 1, quota: '1.0000' },
  ]);
  quota.recordQuotaData(1, 'same', 2, 0, 0.5);
  await quota.flushQuotaData();
  assert.equal((await db.query("SELECT SUM(count)::int AS total FROM quota_data WHERE model_name = 'same'")).rows[0].total, 4);
});

test('stopping quota reporting drains entries that arrived during an in-flight flush', async () => {
  const writes = [];
  let finishFirstWrite;
  const pause = new Promise(resolve => { finishFirstWrite = resolve; });
  const quota = loadQuotaData({ async connect() { return {
    async query(_sql, values) {
      if (!values) return;
      writes.push(values[1]);
      if (writes.length === 1) await pause;
    },
    release() {},
  }; } });
  quota.recordQuotaData(1, 'first', 1, 0, 0);
  const pending = quota.flushQuotaData();
  quota.recordQuotaData(1, 'second', 1, 0, 0);
  const stopped = quota.stopQuotaData();
  finishFirstWrite();
  await Promise.all([pending, stopped]);
  assert.deepEqual(writes, ['first', 'second']);
  assert.equal((await quota.flushQuotaData()).flushed, 0);
});
