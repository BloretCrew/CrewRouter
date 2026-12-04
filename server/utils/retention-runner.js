'use strict';

const crypto = require('crypto');
const Logger = require('../logger');
const { logRetention } = require('./retention-log');

let activeTask;
const tasks = new Map();
const MAX_TASKS = 100;

function getTask(taskId) {
  return tasks.get(taskId) || null;
}

function trackTask(run) {
  activeTask = Promise.resolve().then(run).finally(() => { activeTask = undefined; });
  return activeTask;
}

function startTask(kind, fn, { dryRun = false } = {}) {
  if (activeTask) return { conflict: true, taskId: null };
  const taskId = crypto.randomUUID();
  const task = { taskId, kind, dryRun, status: 'queued', createdAt: new Date().toISOString(), result: null, error: null };
  tasks.set(taskId, task);
  while (tasks.size > MAX_TASKS) tasks.delete(tasks.keys().next().value);
  trackTask(async () => {
    task.status = 'running';
    try {
      task.result = await fn({ dryRun });
      task.status = 'completed';
      logRetention(`[后台任务] ${kind} ${taskId} 完成`);
    } catch (error) {
      task.error = { code: error.code || 'RETENTION_TASK_FAILED', message: error.message };
      task.status = 'failed';
      Logger.error(`[后台任务] ${kind} ${taskId} 失败: ${error.message}`);
      logRetention(`[后台任务] ${kind} ${taskId} 失败: ${error.message}`);
    } finally {
      task.finishedAt = new Date().toISOString();
    }
  });
  return { conflict: false, taskId };
}

async function runExclusive(kind, fn) {
  if (activeTask) {
    logRetention(`[保留任务] ${kind} 跳过：已有任务运行中`);
    return { skipped: 'busy', kind };
  }
  return trackTask(fn);
}

function isRunning() { return Boolean(activeTask); }

async function waitForActiveTask() {
  await activeTask?.catch(() => {});
}

module.exports = { startTask, getTask, runExclusive, isRunning, waitForActiveTask };
