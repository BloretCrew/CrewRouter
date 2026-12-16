'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  acquireRetryLock,
  releaseRetryLock,
  retryLockPath,
  retryWorkerActive,
  runRetryWorker,
  scheduleRetryWorker,
} = require('../lib/hooks/retry');

function temporary(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cr-${prefix}-`));
}

test('retry worker drains a queue, sleeps between failed attempts, and releases its lock', async () => {
  const spoolDir = temporary('retry-worker');
  const sleeps = [];
  let clock = 0;
  let calls = 0;
  const flush = async () => {
    calls += 1;
    return calls < 3
      ? { sent: 0, failed: 1, count: 2, statusCode: 429 }
      : { sent: 2, failed: 0, count: 0 };
  };
  try {
    const result = await runRetryWorker({
      spoolDir,
      flush,
      now: () => clock,
      sleep: async ms => { sleeps.push(ms); clock += ms; },
      maxMs: 1000,
      backoffMs: [10, 20],
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts, 3);
    assert.deepEqual(sleeps, [10, 20]);
    assert.equal(fs.existsSync(retryLockPath(spoolDir)), false);
  } finally {
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});

test('retry worker stops on authorization errors and leaves its queue untouched', async () => {
  const spoolDir = temporary('retry-worker-auth');
  let calls = 0;
  try {
    const result = await runRetryWorker({
      spoolDir,
      flush: async () => {
        calls += 1;
        return { sent: 0, failed: 1, count: 1, statusCode: 401 };
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'delivery-rejected');
    assert.equal(result.statusCode, 401);
    assert.equal(calls, 1);
    assert.equal(fs.existsSync(retryLockPath(spoolDir)), false);
  } finally {
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});

test('retry worker lock prevents overlapping background workers', async () => {
  const spoolDir = temporary('retry-worker-lock');
  try {
    const first = acquireRetryLock(spoolDir);
    assert.ok(first);
    assert.equal(retryWorkerActive(spoolDir), true);
    assert.equal(acquireRetryLock(spoolDir), null);
    const skipped = await runRetryWorker({
      spoolDir,
      flush: async () => { throw new Error('should not run'); },
    });
    assert.equal(skipped.skipped, true);
    releaseRetryLock(first);
    assert.equal(retryWorkerActive(spoolDir), false);
  } finally {
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});

test('scheduleRetryWorker starts a detached CLI worker only when delivery is configured', () => {
  const spoolDir = temporary('retry-worker-spawn');
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    return { on() {}, unref() {} };
  };
  try {
    const context = { profileName: 'remote', target: { adHoc: false } };
    assert.equal(scheduleRetryWorker(context, { spoolDir, env: {}, spawnImpl }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.detached, true);
    assert.deepEqual(calls[0].args.slice(-5), ['hooks', 'flush', '--background', '--profile', 'remote']);
    assert.equal(calls[0].args.at(-1), 'remote');

    assert.equal(scheduleRetryWorker(null, { spoolDir, env: { CR_HOOK_AUTO_FLUSH: '0' }, spawnImpl }), false);
    assert.equal(scheduleRetryWorker(null, { spoolDir, env: {}, spawnImpl }), false);
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});
