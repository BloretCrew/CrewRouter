'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ensureSpoolDir, hookSpoolDir, spoolStats } = require('./spool');

const WORKER_MAX_MS = 10 * 60 * 1000;
const LOCK_STALE_MS = WORKER_MAX_MS + 60 * 1000;
const BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10000, 30000]);
const PERMANENT_STATUS_CODES = new Set([400, 401, 403, 404, 405]);
const LOCK_NAME = 'flush-worker.lock';

function defaultCliEntry() {
  return path.resolve(__dirname, '../../index.js');
}

function retryLockPath(spoolDir = hookSpoolDir()) {
  return path.join(spoolDir, LOCK_NAME);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readLock(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (_) {
    return null;
  }
}

function retryWorkerActive(spoolDir = hookSpoolDir(), now = Date.now()) {
  const file = retryLockPath(spoolDir);
  const lock = readLock(file);
  if (lock && pidAlive(Number(lock.pid))) {
    const createdAt = Number(lock.created_at) || 0;
    return !createdAt || now - createdAt < LOCK_STALE_MS;
  }
  if (lock) return false;
  try {
    return now - fs.statSync(file).mtimeMs < 30000;
  } catch (_) {
    return false;
  }
}

function acquireRetryLock(spoolDir = hookSpoolDir()) {
  ensureSpoolDir(spoolDir);
  const file = retryLockPath(spoolDir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, created_at: Date.now() })}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (retryWorkerActive(spoolDir)) return null;
      try { fs.unlinkSync(file); } catch (_) { /* another worker won the race */ }
    }
  }
  return null;
}

function releaseRetryLock(file) {
  const lock = readLock(file);
  if (lock && Number(lock.pid) === process.pid) {
    try { fs.unlinkSync(file); } catch (_) { /* best effort */ }
  }
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runRetryWorker({
  spoolDir = hookSpoolDir(),
  send,
  flush,
  sleep = wait,
  now = Date.now,
  maxMs = WORKER_MAX_MS,
  backoffMs = BACKOFF_MS,
} = {}) {
  const lock = acquireRetryLock(spoolDir);
  if (!lock) return { ok: true, skipped: true, reason: 'worker-already-running' };
  const started = now();
  let attempts = 0;
  try {
    while (now() - started < maxMs) {
      attempts += 1;
      let result;
      try {
        result = await flush({ spoolDir, send });
      } catch (error) {
        result = { sent: 0, failed: 1, ...spoolStats(spoolDir), error: error.message || 'flush failed', statusCode: error.statusCode || null };
      }
      if (result.count === 0) return { ok: true, sent: result.sent || 0, attempts, ...spoolStats(spoolDir) };
      if (PERMANENT_STATUS_CODES.has(Number(result.statusCode))) {
        return { ok: false, attempts, reason: 'delivery-rejected', statusCode: result.statusCode, ...spoolStats(spoolDir), error: result.error || null };
      }
      const remaining = maxMs - (now() - started);
      if (remaining <= 0) break;
      const delay = backoffMs[Math.min(attempts - 1, backoffMs.length - 1)] || 0;
      await sleep(Math.min(delay, remaining));
    }
    return { ok: false, attempts, reason: 'timeout', ...spoolStats(spoolDir) };
  } finally {
    releaseRetryLock(lock);
  }
}

function scheduleRetryWorker(context, {
  spoolDir = hookSpoolDir(),
  env = process.env,
  entry = defaultCliEntry(),
  spawnImpl = spawn,
} = {}) {
  if (env.CR_HOOK_AUTO_FLUSH === '0' || retryWorkerActive(spoolDir)) return false;
  const commandArgs = [entry, 'hooks', 'flush', '--background'];
  if (context && context.target && !context.target.adHoc && context.profileName) {
    commandArgs.push('--profile', context.profileName);
  } else {
    const hasUrl = Boolean(env.CREWROUTER_URL || env.CR_URL);
    const hasCredential = Boolean(env.CREWROUTER_API_KEY || env.CR_API_KEY);
    if (!hasUrl || !hasCredential) return false;
  }
  try {
    const child = spawnImpl(process.execPath, commandArgs, {
      detached: true,
      stdio: 'ignore',
      env,
      windowsHide: true,
    });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  WORKER_MAX_MS,
  LOCK_STALE_MS,
  BACKOFF_MS,
  retryLockPath,
  retryWorkerActive,
  acquireRetryLock,
  releaseRetryLock,
  runRetryWorker,
  scheduleRetryWorker,
};
