'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withReadSnapshot, readCursorBatches } = require('../utils/postgres-read-snapshot');

test('批次处理失败时回滚，回滚失败时丢弃连接且保留原始错误', async () => {
  const readError = new Error('batch processing failed');
  const rollbackError = new Error('connection lost');
  for (const rollbackFailure of [undefined, rollbackError]) {
    const calls = [];
    const client = {
      async query(sql) {
        calls.push(sql);
        if (sql.startsWith('FETCH')) return { rows: [{ id: 1 }] };
        if (sql === 'ROLLBACK' && rollbackFailure) throw rollbackFailure;
      },
      release(error) { calls.push(error); },
    };
    await assert.rejects(withReadSnapshot({ async connect() { return client; } }, connection =>
      readCursorBatches(connection, 'SELECT 1 AS id', [], 2, () => { throw readError; })), error => error === readError);
    assert.deepEqual(calls, ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
      'DECLARE read_snapshot_rows NO SCROLL CURSOR FOR SELECT 1 AS id', 'FETCH FORWARD 2 FROM read_snapshot_rows',
      'ROLLBACK', rollbackFailure]);
  }
});
