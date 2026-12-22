const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildCompressionPlan, createSessionEncoder, expandSessionMessages } = require('../utils/usage-compress-codec');

const sourcePath = path.resolve(__dirname, '../utils/usage-compress.js');
const originalLoad = Module._load;
const updates = [];
const updateBytes = [];
const records = [
  { id: 1, created_at: '2026-01-01 00:00:00', messages: [{ role: 'user', content: 'x'.repeat(1000) }], storage_mode: 'full', delta_seq: null, plugin_meta: {} },
  { id: 2, created_at: '2026-01-01 00:00:01', messages: [{ role: 'user', content: 'x'.repeat(1000) }, { role: 'assistant', content: 'ok' }], storage_mode: 'full', delta_seq: null, plugin_meta: {} },
  { id: 3, created_at: '2026-01-01 00:00:02', messages: [{ role: 'user', content: 'x'.repeat(1000) }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' }], storage_mode: 'full', delta_seq: null, plugin_meta: {} },
];
for (let id = 4; id <= 34; id++) records.push({ ...records[2], id });
let metadataReads = 0;
let migrations = 0;
const lockedMessageReads = [];
let readOnly = false;
function readRows(sql, args) {
  if (sql.includes('SELECT usage.id, usage.messages')) {
    const [ids] = args;
    return { rows: ids.map(id => records.find(row => row.id === id)) };
  }
  if (sql.includes('AS archived')) {
    assert.match(sql, /SELECT id, \(plugin_meta->'attribution'->>'archived' = 'true'\) IS TRUE AS archived/);
    metadataReads++;
    return { rows: records.map(({ id }) => ({ id, archived: false })) };
  }
  throw new Error(`Unexpected read: ${sql}`);
}
const client = {
  async query(sql, args) {
    if (sql.startsWith('BEGIN')) {
      readOnly = sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
      return { rows: [] };
    }
    if (sql.includes('AS archived')) {
      assert.equal(sql.includes('FOR UPDATE'), !readOnly);
      return readRows(sql, args);
    }
    if (sql.includes('SELECT usage.id, usage.messages')) {
      assert.equal(args.length, 1);
      assert.doesNotMatch(sql, /plugin_meta/);
      if (!readOnly) lockedMessageReads.push(args[0]);
      return readRows(sql, args);
    }
    if (sql.includes('UPDATE usage_records') && sql.includes('SET messages')) {
      assert.equal(readOnly, false);
      const batch = JSON.parse(args[0]);
      assert.equal(args[2], 'session-1');
      assert.match(sql, /COALESCE\(NULLIF\(\(plugin_meta->'session_identity'->>'logicalSessionKey'\), ''\), NULLIF\(\(plugin_meta->'attribution'->>'sessionId'\), ''\)\) = \$3/);
      updates.push(batch);
      updateBytes.push(Buffer.byteLength(args[0]));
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
    throw new Error(`Unexpected pool query: ${sql}`);
  },
  async connect() { return client; },
};

Module._load = function(request, parent, isMain) {
  if (request === '../models/database' && parent.filename === sourcePath) return { pool };
  if (request === '../logger' && parent.filename === sourcePath) return { error() {} };
  if (request === './retention-log' && parent.filename === sourcePath) return { logRetention() {} };
  if (request === './retention-config' && parent.filename === sourcePath) return { getRetentionConfig: async () => ({}) };
  if (request === './retention-health' && parent.filename === sourcePath) return { confirmRetentionHealth: async () => true };
  return originalLoad.call(this, request, parent, isMain);
};

(async () => {
  try {
    const first = { content: '你好 🌍\n"' };
    const second = { content: '第二条' };
    const third = { content: '第三条' };
    const contexts = [[first, second, third], [first, second, null], [first, second], ['new', third], [], null];
    const input = contexts.map((messages, index) => ({ id: index + 1, messages }));
    const encode = createSessionEncoder();
    const encoded = input.map(encode);
    const plan = buildCompressionPlan(input);
    assert.deepEqual(encoded.map(({ row }) => row), plan);
    assert.deepEqual(plan.map(row => row.delta_seq), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(plan.map(row => row.delta_base), [null, 2, 2, null, null, null]);
    assert.deepEqual(plan.map(row => row.messages), [contexts[0], [null], [], contexts[3], [], []]);
    assert.deepEqual(expandSessionMessages(plan), contexts.map(messages => messages ?? []));
    for (const { row, storedBytes } of encoded) {
      assert.equal(row.orig_ctx_bytes, Buffer.byteLength(JSON.stringify(contexts[row.id - 1] ?? [])));
      assert.equal(storedBytes, Buffer.byteLength(JSON.stringify(row.messages)));
    }

    const longContexts = Array.from({ length: 75 }, (_, index) => ({
      id: index + 1,
      messages: [index < 8 ? first : third, second],
    }));
    const longPlan = buildCompressionPlan(longContexts);
    assert.deepEqual(longPlan.filter(row => row.storage_mode === 'full').map(row => row.delta_seq), [1, 9, 41, 73]);
    const finalAnchor = longPlan.findLastIndex(row => row.storage_mode === 'full');
    assert.deepEqual(expandSessionMessages(longPlan.slice(finalAnchor), 1), longContexts.slice(finalAnchor + 1).map(row => row.messages));
    const afterGap = [longPlan[0], ...longPlan.slice(2, 10)];
    assert.deepEqual(expandSessionMessages(afterGap), [
      longContexts[0].messages, ...longPlan.slice(2, 8).map(row => row.messages),
      ...longContexts.slice(8, 10).map(row => row.messages),
    ]);

    const oversized = { content: '大'.repeat(100000) };
    const mixed = [[first, oversized, third], [first, oversized, second], [first, oversized, second, third], [first, second]];
    const mixedPlan = buildCompressionPlan(mixed.map((messages, index) => ({ id: index + 1, messages })));
    assert.deepEqual(mixedPlan.map(row => row.delta_base), [null, 2, 3, 1]);
    assert.deepEqual(expandSessionMessages(mixedPlan), mixed);

    const encodeForWrite = createSessionEncoder({ serializeForWrite: true });
    const writeRows = input.map(encodeForWrite);
    assert.deepEqual(writeRows.map(({ writeJson }) => JSON.parse(writeJson)), plan);
    for (const { writeJson, writeBytes } of writeRows) assert.equal(writeBytes, Buffer.byteLength(writeJson));
    let serializations = 0;
    const once = { toJSON() { serializations++; return { content: '引号 "、换行\n和反斜杠\\' }; } };
    const { writeJson } = encodeForWrite({ id: 99, messages: [once] });
    assert.equal(serializations, 1);
    assert.deepEqual(JSON.parse(writeJson).messages, [{ content: '引号 "、换行\n和反斜杠\\' }]);

    const { compressSession } = require(sourcePath);
    const dryRun = await compressSession('session-1', { dryRun: true });
    assert.equal(readOnly, true);
    assert.equal(dryRun.recordCount, 34);
    assert.equal(dryRun.compressedCount, 32);
    assert.ok(dryRun.savedBytes > 0);
    assert.equal(updates.length, 0, 'dry-run must not write');
    assert.equal(metadataReads, 1);

    const result = await compressSession('session-1');
    assert.deepEqual(result, dryRun);
    assert.deepEqual(updates.map(batch => batch.length), [16, 16, 2]);
    assert.equal(migrations, 5);
    assert.deepEqual(lockedMessageReads, [records.slice(0, 16).map(row => row.id), records.slice(16, 32).map(row => row.id), [33, 34]]);
    const written = updates.flat();
    assert.deepEqual(written, buildCompressionPlan(records));
    assert.deepEqual(written.filter(row => row.storage_mode === 'full').map(row => row.id), [1, 33]);
    const restored = expandSessionMessages(written);
    assert.deepEqual(restored, records.map((row) => row.messages));

    const writeLimit = 4 * 1024 * 1024;
    const largeContexts = [
      { content: '甲'.repeat(550000) },
      { content: '乙'.repeat(550000) },
      { content: '丙'.repeat(550000) },
      { content: '丁'.repeat(1500000) },
      { content: '尾' },
    ];
    records.splice(0, records.length, ...largeContexts.map((message, index) => ({ id: index + 1, messages: [message] })));
    updates.length = 0;
    updateBytes.length = 0;
    await compressSession('session-1');
    assert.deepEqual(updates.map(batch => batch.map(row => row.id)), [[1, 2], [3], [4], [5]]);
    assert.deepEqual(updateBytes.map(bytes => bytes <= writeLimit), [true, true, false, true]);
    assert.deepEqual(updates.flat(), buildCompressionPlan(records));
    console.log('usage-compress-bounded: bounded reads and round-trip passed');
  } finally {
    Module._load = originalLoad;
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
