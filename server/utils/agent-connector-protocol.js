'use strict';

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CONNECTOR_TOKEN_PREFIX = 'crc_';
const CONNECTOR_PROTOCOL_VERSION = '1.0';
const CONNECTOR_CAPABILITIES = Object.freeze([
  'sessions.read',
  'sessions.create',
  'runs.status',
  'events.history',
]);
// Methods exposed by the local connector and called by the relay. `hello`,
// `ping`, and `pong` are handled separately during the connection lifecycle.
const CONNECTOR_RELAY_METHODS = Object.freeze([
  'sessions.list',
  'sessions.create',
  'sessions.open',
  'sessions.permission',
  'sessions.mode',
  'runs.start',
  'runs.cancel',
  'runs.status',
  'attachments.upload.begin',
  'attachments.upload.chunk',
  'attachments.upload.finish',
  'attachments.upload.abort',
  'inputs.submit',
  'inputs.list',
  'pending.list',
  'approval.resolve',
  'input.answer',
  'events.subscribe',
  'events.unsubscribe',
  'events.history',
  'workspaces.list',
  'workspaces.add',
  'workspaces.browse',
  'daemon.status',
  'files.list',
  'files.read',
  'files.read_binary',
  'files.write',
  'processes.list',
  'processes.output',
  'processes.kill',
  'terminal.open',
  'terminal.input',
  'terminal.resize',
  'terminal.close',
]);
const CONNECTOR_METHODS = new Set([
  'hello',
  ...CONNECTOR_RELAY_METHODS,
  'ping',
  'pong',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function isSafeId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value) && value !== '.' && value !== '..';
}

function safeId(value, field = 'id') {
  if (!isSafeId(value)) {
    const error = new Error(`${field} must be a valid identifier`);
    error.code = 'invalid_request';
    throw error;
  }
  return value;
}

function parseEnvelope(raw) {
  if (!isPlainObject(raw)) throw Object.assign(new Error('Frame must be a JSON object'), { code: 'invalid_request' });
  if (!['request', 'response', 'event'].includes(raw.type)) {
    throw Object.assign(new Error('Unsupported frame type'), { code: 'invalid_request' });
  }
  return raw;
}

function hasCapabilities(capabilities, required = CONNECTOR_CAPABILITIES) {
  if (!Array.isArray(capabilities) || capabilities.some(item => typeof item !== 'string')) return false;
  const values = new Set(capabilities);
  return required.every(item => values.has(item));
}

// Relative workspace image paths only: no traversal, absolute prefix, or backslash.
function isSafeImagePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith('/') || value.split('/').some(segment => !segment || segment === '.' || segment === '..')) return false;
  return /\.(?:png|jpe?g|webp|gif)$/i.test(value);
}

module.exports = {
  isSafeImagePath,
  MAX_CONNECTOR_FRAME_BYTES: 2 * 1024 * 1024,
  SAFE_ID_RE,
  CONNECTOR_TOKEN_PREFIX,
  CONNECTOR_PROTOCOL_VERSION,
  CONNECTOR_CAPABILITIES,
  CONNECTOR_RELAY_METHODS,
  CONNECTOR_METHODS,
  isPlainObject,
  isSafeId,
  safeId,
  parseEnvelope,
  hasCapabilities,
};
