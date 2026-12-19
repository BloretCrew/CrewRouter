'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { Client } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

function loadConfig(pool) {
  const filename = require.resolve('../utils/retention-config');
  const module = { exports: {} };
  runInNewContext(readFileSync(filename, 'utf8'), {
    module,
    require(name) { assert.equal(name, '../models/database'); return { pool }; },
  }, { filename });
  return module.exports;
}

test('保留配置批量读取和原子保存，旧客户端保留额度明细配置', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'retention-config');
  const client = cluster.track(new Client(cluster.connection));
  await client.connect();
  await cluster.assertIsolation(client);
  await client.query(`CREATE TEMP TABLE settings (key varchar(100) PRIMARY KEY, value jsonb NOT NULL,
    CHECK (key <> 'retention.purge_days' OR value <> '91'::jsonb));
    INSERT INTO settings VALUES ('retention.provider_quota_days', '0'),
      ('retention.agg_enabled', '"false"'), ('retention.compress_days', '"14"'),
      ('retention.compress_size_gb', '1025')`);

  const calls = [];
  const { getRetentionConfig, saveRetentionConfig } = loadConfig({ async query(sql, params) {
    calls.push(sql);
    return client.query(sql, params);
  } });
  const initial = await getRetentionConfig();
  assert.deepEqual({ ...initial }, {
    compressDays: 14, purgeDays: 90, compressSizeGb: 0, purgeSizeGb: 0, aggEnabled: false, providerQuotaDays: 0,
  });
  assert.equal(await getRetentionConfig(), initial);
  assert.equal(calls.length, 1);

  await assert.rejects(saveRetentionConfig({ aggEnabled: true, purgeDays: 91 }), { code: '23514' });
  assert.equal(calls.length, 2);
  assert.equal((await getRetentionConfig({ fresh: true })).aggEnabled, false);
  await saveRetentionConfig({ aggEnabled: true, purgeDays: 90, compressSizeGb: 0 });
  assert.equal(calls.length, 4);
  assert.deepEqual({ ...await getRetentionConfig() }, { ...initial, aggEnabled: true, purgeDays: 90 });
  assert.equal(calls.length, 5);
});

test('并发缓存未命中共享查询，保存后旧读取不能覆盖新缓存', async () => {
  let finishOldRead;
  let reads = 0;
  const { getRetentionConfig, saveRetentionConfig } = loadConfig({ async query(sql) {
    if (!sql.startsWith('SELECT')) return;
    if (++reads === 1) return new Promise(resolve => { finishOldRead = resolve; });
    return { rows: [{ key: 'retention.purge_days', value: 90 }] };
  } });
  const previous = getRetentionConfig();
  const concurrent = getRetentionConfig();
  assert.equal(reads, 1);
  await saveRetentionConfig({ purgeDays: 90 });
  assert.equal((await getRetentionConfig()).purgeDays, 90);
  finishOldRead({ rows: [] });
  assert.equal((await previous).purgeDays, 90);
  assert.equal((await concurrent).purgeDays, 90);
  assert.equal((await getRetentionConfig()).purgeDays, 90);
  assert.equal(reads, 2);
});

test('读取失败明确报错，恢复后重新查询配置', async () => {
  const error = new Error('连接中断');
  let reads = 0;
  const { getRetentionConfig } = loadConfig({ async query() {
    if (++reads === 1) throw error;
    return { rows: [{ key: 'retention.purge_days', value: 120 }] };
  } });
  await assert.rejects(getRetentionConfig(), error);
  assert.equal((await getRetentionConfig()).purgeDays, 120);
  assert.equal(reads, 2);
});

test('未保存的保留配置使用默认值，显式保存 0 会关闭对应阈值', async () => {
  let stored = [];
  const { getRetentionConfig, saveRetentionConfig } = loadConfig({ async query(sql, params) {
    if (sql.startsWith('SELECT')) return { rows: stored };
    stored = Object.entries(JSON.parse(params[0])).map(([key, value]) => ({ key, value }));
    return { rows: [] };
  } });

  assert.deepEqual({ ...await getRetentionConfig() }, {
    compressDays: 14, purgeDays: 90, compressSizeGb: 0, purgeSizeGb: 0,
    aggEnabled: true, providerQuotaDays: 90,
  });

  await saveRetentionConfig({ compressDays: 0, purgeDays: 0 });
  assert.deepEqual({ ...await getRetentionConfig() }, {
    compressDays: 0, purgeDays: 0, compressSizeGb: 0, purgeSizeGb: 0,
    aggEnabled: true, providerQuotaDays: 90,
  });
});
