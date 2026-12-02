'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { withReadSnapshot, readCursorBatches } = require('../utils/postgres-read-snapshot');
const { withTransaction } = require('../utils/postgres-transaction');

test('事务期间连接在查询间隙报错时不提交，并移除监听器后丢弃连接', async () => {
  const disconnected = new Error('connection lost between queries');
  const client = new EventEmitter();
  const calls = [];
  client.query = async sql => { calls.push(sql); };
  client.release = error => {
    assert.equal(client.listenerCount('error'), 0);
    calls.push(error);
  };
  await assert.rejects(withTransaction({ async connect() { return client; } }, async connection => {
    connection.emit('error', disconnected);
  }), error => error === disconnected);
  assert.deepEqual(calls, ['BEGIN', 'ROLLBACK', disconnected]);
});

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

test('额度写事务保留业务错误，且不接管调用方已有的事务', async () => {
  const originalError = new Error('write failed');
  const rollbackError = new Error('rollback failed');
  const calls = [];
  const client = {
    async connect() { assert.fail('已有客户端不应重新连接'); },
    async query(sql) {
      calls.push(sql);
      if (sql === 'ROLLBACK') throw rollbackError;
    },
    release(error) { calls.push(error); },
  };
  const pooled = { totalCount: 1, async connect() { return client; } };
  const options = { allowExistingClient: true };
  await assert.rejects(withTransaction(pooled, connection => {
    assert.equal(connection, client);
    throw originalError;
  }, options), error => error === originalError);
  assert.deepEqual(calls, ['BEGIN', 'ROLLBACK', rollbackError]);

  calls.length = 0;
  assert.equal(await withTransaction(client, connection => connection, options), client);
  assert.equal(await withReadSnapshot(client, connection => connection, options), client);
  assert.deepEqual(calls, []);
});
