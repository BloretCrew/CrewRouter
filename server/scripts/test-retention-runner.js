'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getTask, isRunning, runExclusive, startTask, waitForActiveTask } = require('../utils/retention-runner');

function deferred() {
  let resolve, reject;
  const promise = new Promise((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

test('等待已排队的手动任务结束并保留任务结果', async () => {
  const finished = deferred();
  const { taskId } = startTask('compress', options => {
    assert.deepEqual(options, { dryRun: true });
    return finished.promise;
  }, { dryRun: true });
  assert.equal(getTask(taskId).status, 'queued');
  assert.equal(isRunning(), true);
  let drained = false;
  const draining = waitForActiveTask().then(() => { drained = true; });
  assert.deepEqual(await runExclusive('scheduled', assert.fail), { skipped: 'busy', kind: 'scheduled' });
  assert.equal(getTask(taskId).status, 'running');
  assert.equal(drained, false);

  finished.resolve({ records: 7 });
  await draining;
  assert.equal(isRunning(), false);
  assert.equal(getTask(taskId).status, 'completed');
  assert.deepEqual(getTask(taskId).result, { records: 7 });
  assert.ok(getTask(taskId).finishedAt);
});

test('定时任务失败后结束等待，错误仍交给调度器且允许后续任务', async () => {
  const finished = deferred();
  const failure = new Error('任务失败');
  const running = runExclusive('scheduled', () => finished.promise);
  assert.deepEqual(startTask('purge', assert.fail), { conflict: true, taskId: null });
  const rejected = assert.rejects(running, error => error === failure);
  const draining = waitForActiveTask();
  finished.reject(failure);
  await Promise.all([rejected, draining]);
  assert.equal(isRunning(), false);
  assert.equal(await runExclusive('scheduled', () => 42), 42);
});
