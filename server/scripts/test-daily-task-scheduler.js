'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDailyTaskScheduler } = require('../utils/daily-task-scheduler');

const flush = () => new Promise(resolve => setImmediate(resolve));

test('启动补跑跨过调度时间也不会重入，停止等待在途任务且不再续排', async context => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-01-05T03:04:00+08:00') });
  let calls = 0;
  let complete;
  const scheduled = [];
  const scheduler = createDailyTaskScheduler({
    hour: 3, minute: 5,
    run() {
      calls++;
      return new Promise(resolve => { complete = resolve; });
    },
    onError: assert.fail,
    onSchedule: date => scheduled.push(date),
  });

  scheduler.start({ immediate: true });
  await flush();
  scheduler.start({ immediate: true });
  context.mock.timers.tick(2 * 60000);
  await flush();
  assert.equal(calls, 1);
  assert.deepEqual(scheduled, []);
  complete();
  await flush();
  const next = new Date('2026-01-06T03:05:00+08:00');
  assert.deepEqual(scheduled, [next]);

  context.mock.timers.tick(next.getTime() - Date.now());
  await flush();
  assert.equal(calls, 2);
  let stopped = false;
  const stopping = scheduler.stop().then(() => { stopped = true; });
  await flush();
  assert.equal(stopped, false);
  complete();
  await stopping;
  context.mock.timers.tick(2 * 86400000);
  assert.equal(calls, 2);
  assert.deepEqual(scheduled, [next]);
});

test('定时任务失败后仍会续排，停止取消定时器且允许再次启动', async context => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-01-05T04:04:00+08:00') });
  const failure = new Error('运行失败');
  const errors = [];
  const scheduled = [];
  const scheduler = createDailyTaskScheduler({
    hour: 4, minute: 5,
    run() { throw failure; },
    onError: (...args) => errors.push(args),
    onSchedule: date => scheduled.push(date),
  });
  scheduler.start();
  scheduler.start();
  assert.deepEqual(scheduled, [new Date('2026-01-05T04:05:00+08:00')]);
  context.mock.timers.tick(60000);
  await flush();
  assert.deepEqual(errors, [[failure, false]]);
  assert.deepEqual(scheduled.at(-1), new Date('2026-01-06T04:05:00+08:00'));
  await scheduler.stop();
  context.mock.timers.tick(86400000);
  await flush();
  assert.equal(errors.length, 1);
  scheduler.start({ immediate: true });
  await flush();
  assert.deepEqual(errors.at(-1), [failure, true]);
  await scheduler.stop();
});
