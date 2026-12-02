const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const sourcePath = path.resolve(__dirname, '../utils/usage-compress.js');
const originalLoad = Module._load;
const updates = [];
const records = [
  { id: 1, created_at: '2026-01-01 00:00:00', messages: [{ role: 'user', content: 'x'.repeat(1000) }], storage_mode: 'full', delta_seq: null, plugin_meta: {} },
  { id: 2, created_at: '2026-01-01 00:00:01', messages: [{ role: 'user', content: 'x'.repeat(1000) }, { role: 'assistant', content: 'ok' }], storage_mode: 'full', delta_seq: null, plugin_meta: {} },
  { id: 3, created_at: '2026-01-01 00:00:02', messages: [{ role: 'user', content: 'x'.repeat(1000) }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' }], storage_mode: 'full', delta_seq: null, plugin_meta: {} },
];
for (let id = 4; id <= 18; id++) records.push({ ...records[2], id });
let metadataReads = 0;
let migrations = 0;
const lockedMessageReads = [];
function readRows(sql, args) {
  if (sql.includes('SELECT usage.id, usage.messages')) {
    const [sessionId, ids] = args;
    assert.equal(sessionId, 'session-1');
    return { rows: ids.map(id => records.find(row => row.id === id)) };
  }
  if (sql.includes('SELECT id, plugin_meta')) {
    metadataReads++;
    return { rows: records.map(({ id, plugin_meta }) => ({ id, plugin_meta })) };
  }
  throw new Error(`Unexpected read: ${sql}`);
}
const client = {
  async query(sql, args) {
    if (sql.includes('SELECT id, plugin_meta')) {
      assert.match(sql, /FOR UPDATE/);
      return readRows(sql, args);
    }
    if (sql.includes('SELECT usage.id, usage.messages')) {
      lockedMessageReads.push(args[1]);
      return readRows(sql, args);
    }
    if (sql.includes('UPDATE usage_records') && sql.includes('SET messages')) {
      const batch = JSON.parse(args[0]);
      updates.push(batch);
      return { rowCount: batch.length };
    }
    return { rows: [], rowCount: 1 };
  },
  on() {},
  removeListener() {},
  release() {},
};
const pool = {
  async query(sql, args) {
    if (sql.includes('ALTER TABLE')) { migrations++; return { rows: [] }; }
    assert.equal(updates.length, 0);
    return readRows(sql, args);
  },
  async connect() { return client; },
};

Module._load = function(request, parent, isMain) {
  if (request === '../models/database' && parent.filename === sourcePath) return { pool };
  if (request === '../logger' && parent.filename === sourcePath) return { error() {} };
  if (request === './retention-log' && parent.filename === sourcePath) return { logRetention() {} };
  if (request === './usage-agg' && parent.filename === sourcePath) return { isHealthy: async () => true, getRetentionConfig: async () => ({}) };
  return originalLoad.call(this, request, parent, isMain);
};

(async () => {
  try {
    const { compressSession, expandSessionMessages } = require(sourcePath);
    const dryRun = await compressSession('session-1', { dryRun: true });
    assert.equal(dryRun.recordCount, 18);
    assert.equal(dryRun.compressedCount, 17);
    assert.ok(dryRun.savedBytes > 0);
    assert.equal(updates.length, 0, 'dry-run must not write');
    assert.equal(metadataReads, 1);

    const result = await compressSession('session-1');
    assert.equal(result.recordCount, 18);
    assert.equal(result.compressedCount, 17);
    assert.deepEqual(updates.map(batch => batch.length), [16, 2]);
    assert.equal(migrations, 5);
    assert.deepEqual(lockedMessageReads, [records.slice(0, 16).map(row => row.id), [17, 18]]);
    const written = updates.flat();
    assert.deepEqual(written.map(row => row.id), records.map(row => row.id));
    const restored = expandSessionMessages(written);
    assert.deepEqual(restored, records.map((row) => row.messages));
    console.log('usage-compress-bounded: bounded reads and round-trip passed');
  } finally {
    Module._load = originalLoad;
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
