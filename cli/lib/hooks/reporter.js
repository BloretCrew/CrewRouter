'use strict';

const os = require('node:os');
const { version } = require('../version');
const { HOOK_VERSION } = require('./events');
const {
  hookSpoolDir,
  enqueueSpool,
  readSpoolEntry,
  removeSpool,
  listSpoolEntries,
  spoolStats,
} = require('./spool');

const REPORT_TIMEOUT_MS = 1500;
const REPORT_RETRY_DELAYS_MS = Object.freeze([150, 400]);
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN']);

function machineId() {
  const raw = String(os.hostname() || 'unknown').toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  return (raw || 'unknown').slice(0, 32);
}

function machineName() {
  return String(os.hostname() || 'unknown').slice(0, 64);
}

function isSuccess(result) {
  return result === true || result?.ok === true || result?.sent === true;
}

function isRetryableDelivery(result) {
  if (!result || isSuccess(result)) return false;
  if (RETRYABLE_STATUS_CODES.has(Number(result.statusCode))) return true;
  return RETRYABLE_ERROR_CODES.has(result.errorCode);
}

function wait(ms, sleep) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Write the event to the bounded spool, then try to deliver it. A failed or
 * unavailable delivery leaves the spool entry in place for a later flush.
 */
async function reportHook(payload, { spoolDir = hookSpoolDir(), send, now = Date.now() } = {}) {
  const enriched = {
    ...payload,
    machine_id: payload.machine_id || machineId(),
    machine_name: payload.machine_name || machineName(),
    hook_version: payload.hook_version || HOOK_VERSION,
    client_version: payload.client_version || version,
  };
  const file = enqueueSpool(enriched, { dir: spoolDir, now });
  if (typeof send !== 'function') {
    return { ok: false, spooled: true, file, error: 'missing transport' };
  }
  try {
    const result = await send(enriched);
    if (isSuccess(result)) {
      removeSpool(file);
      return { ok: true, sent: true, file, status: result?.status ?? result?.statusCode ?? null };
    }
    return { ok: false, spooled: true, file, error: result?.error || 'send failed', status: result?.status ?? result?.statusCode ?? null };
  } catch (error) {
    return { ok: false, spooled: true, file, error: error.message || 'send failed' };
  }
}

/**
 * Deliver spooled events oldest first. Stops at the first failure so a broken
 * server does not burn through the whole queue; remaining entries stay retryable.
 */
async function flushSpool({ spoolDir = hookSpoolDir(), send } = {}) {
  const entries = listSpoolEntries(spoolDir);
  let sent = 0;
  let failed = 0;
  let error = null;
  for (const entry of entries) {
    const record = readSpoolEntry(entry);
    if (!record) { removeSpool(entry.file); continue; }
    if (typeof send !== 'function') { error = 'missing transport'; failed += 1; break; }
    try {
      const result = await send(record.payload);
      if (!isSuccess(result)) {
        failed += 1;
        error = result?.error || 'send failed';
        return { sent, failed, ...spoolStats(spoolDir), error, statusCode: result?.statusCode ?? null, errorCode: result?.errorCode ?? null };
      }
      removeSpool(entry.file);
      sent += 1;
    } catch (err) {
      failed += 1;
      error = err.message || 'send failed';
      break;
    }
  }
  return { sent, failed, ...spoolStats(spoolDir), error };
}

/** Build a sender backed by the shipped CLI client (OAuth refresh and timeout included). */
function clientSender(context, {
  timeoutMs = REPORT_TIMEOUT_MS,
  request,
  retryDelaysMs = REPORT_RETRY_DELAYS_MS,
  sleep = wait,
} = {}) {
  return async payload => {
    let result;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        const data = await context.client.request('/api/client-events', {
          method: 'POST',
          body: payload,
          timeoutMs,
          request,
        });
        result = { ok: true, data };
      } catch (error) {
        result = {
          ok: false,
          error: error.message || 'send failed',
          statusCode: error.statusCode || null,
          errorCode: error.code || null,
        };
      }
      if (!isRetryableDelivery(result) || attempt === retryDelaysMs.length) return result;
      await sleep(retryDelaysMs[attempt]);
    }
    return result;
  };
}

module.exports = {
  REPORT_TIMEOUT_MS,
  REPORT_RETRY_DELAYS_MS,
  machineId,
  machineName,
  reportHook,
  flushSpool,
  clientSender,
};
