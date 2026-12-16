'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createContext } = require('../context');
const { printJson, success } = require('../output');
const { version } = require('../version');
const { normalizeHook } = require('../hooks/events');
const { reportHook, clientSender } = require('../hooks/reporter');
const { scheduleRetryWorker } = require('../hooks/retry');

const STDIN_LIMIT = 64 * 1024;
const STDIN_TIMEOUT_MS = 1000;

function readStdin({ limit = STDIN_LIMIT, timeoutMs = STDIN_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    if (process.stdin.isTTY) return resolve('');
    let text = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.removeAllListeners('error');
      try { process.stdin.pause(); } catch { /* ignore */ }
      resolve(text.slice(0, limit));
    };
    const timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      if (text.length < limit) text += chunk.slice(0, limit - text.length);
      if (text.length >= limit) finish();
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function parsePayload(text) {
  if (!text || !text.trim()) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function updateStateFile(file, harness, event) {
  if (!file || harness !== 'codex' || !event) return;
  try {
    const resolved = path.resolve(file);
    let state = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) state = parsed;
    } catch (_) { /* first event creates the file */ }
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
    const temporary = `${resolved}.${process.pid}.${Date.now()}.tmp`;
    state.last_event_at = new Date().toISOString();
    state.last_event = event;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, resolved);
  } catch (_) {
    // State is diagnostic only and must not make a hook fail.
  }
}

/**
 * Internal harness hook entrypoint. Always exits 0: a hook must never block or
 * fail the calling agent. Unavailable delivery is retained in the bounded spool.
 */
async function hookCommand(args = {}, { json = false } = {}) {
  let profileName = 'hook';
  let result = { ok: false, skipped: true };
  let context = null;
  try {
    const harness = args.harness || args._[2];
    const payload = parsePayload(await readStdin());
    if (!payload) {
      if (json) printJson(success(profileName, { skipped: true, reason: 'no payload' }));
      return 0;
    }
    const normalized = normalizeHook(payload, harness, args.event, {
      clientVersion: version,
    });
    if (!normalized.harness || !normalized.event) {
      if (json) printJson(success(profileName, { skipped: true, reason: 'unmapped event' }));
      return 0;
    }
    updateStateFile(args['state-file'], normalized.harness, normalized.event);
    let send;
    try {
      context = createContext(args);
      profileName = context.profileName;
      send = clientSender(context);
    } catch {
      send = undefined;
    }
    result = await reportHook(normalized, { send });
    if (!result.ok && result.spooled) scheduleRetryWorker(context);
  } catch (error) {
    result = { ok: false, error: error.message || 'hook failed' };
  }
  if (json) printJson(success(profileName, result));
  return 0;
}

module.exports = { hookCommand, readStdin, parsePayload };
