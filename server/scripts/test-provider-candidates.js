'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const { Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

test('provider root and enabled peers are read in one snapshot', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'provider-candidates');
  const pool = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(pool);
  await pool.query(`CREATE TABLE providers(id TEXT PRIMARY KEY, grp TEXT, enabled BOOLEAN, api_key TEXT);
    INSERT INTO providers VALUES
      ('root','shared',TRUE,'root-key'), ('peer','shared',TRUE,'peer-key'), ('disabled','shared',FALSE,'unused'),
      ('other','other',TRUE,'unused'), ('blank','',TRUE,'blank-key'), ('another-blank','',TRUE,'unused'),
      ('ungrouped',NULL,TRUE,'null-key'), ('another-null',NULL,TRUE,'unused')`);

  const decrypted = [];
  const providerModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/provider-candidates'), 'utf8'), {
    module: providerModule,
    require(name) {
      assert.equal(name, './secret-crypto');
      return { decryptSecret(value) { decrypted.push(value); return `decoded:${value}`; } };
    },
  });
  const queries = [];
  const db = { query(sql, values) { queries.push(values); return pool.query(sql, values); } };
  const { readProviderCandidates } = providerModule.exports;
  async function read(id, options) {
    queries.length = 0;
    decrypted.length = 0;
    const result = await readProviderCandidates(db, id, options);
    assert.equal(queries.length, 1);
    return result;
  }

  const grouped = await read('root');
  assert.deepEqual(Array.from(grouped.candidates, row => row.id), ['peer', 'root']);
  assert.equal(grouped.provider.id, 'root');
  assert.equal(grouped.provider.api_key, 'decoded:root-key');
  assert.deepEqual(decrypted, ['peer-key', 'root-key']);
  const raw = await read('root', { decryptApiKey: false });
  assert.deepEqual(Array.from(raw.candidates, row => row.api_key), ['peer-key', 'root-key']);
  assert.equal(decrypted.length, 0);
  for (const id of ['root', 'blank', 'ungrouped']) {
    const snapshot = await read(id, id === 'root' ? { selectGroup: false } : undefined);
    assert.equal(snapshot.provider.id, id);
    assert.equal(snapshot.candidates.length, 1);
    assert.equal(decrypted.length, 1);
  }
  for (const id of ['disabled', 'missing']) {
    assert.equal(await read(id), null);
    assert.equal(decrypted.length, 0);
  }
});
