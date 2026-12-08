'use strict';

const crypto = require('crypto');

const buckets = new Map();

function consumeRateLimit(key, limit, windowMs) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (buckets.size > 10_000) {
    for (const [bucketKey, value] of buckets) if (value.resetAt <= now) buckets.delete(bucketKey);
  }
  return {
    allowed: bucket.count <= limit,
    remaining: Math.max(0, limit - bucket.count),
    retryAfterMs: Math.max(1, bucket.resetAt - now),
  };
}

function parseTotpSecret(value) {
  let secret = value;
  if (typeof secret === 'string') {
    try { secret = JSON.parse(secret); } catch { secret = { base32: secret }; }
  }
  if (typeof secret === 'string') {
    try { secret = JSON.parse(secret); } catch { secret = { base32: secret }; }
  }
  return secret && typeof secret.base32 === 'string' ? secret : null;
}

// 兼容旧调用方：统一走 step-up 的 TOTP 校验（含重放保护），但不授予 sudo。
async function verifyStepUp(userId, code, scope) {
  const { verifyTotpForUser } = require('./step-up');
  return verifyTotpForUser(userId, code, scope);
}

function pairingCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let value = '';
  for (let index = 0; index < bytes.length; index++) value += alphabet[bytes[index] % alphabet.length];
  return `${value.slice(0, 4)}-${value.slice(4)}`;
}

function connectorId() {
  return `conn_${crypto.randomBytes(24).toString('base64url')}`;
}

function connectorToken() {
  return `crc_${crypto.randomBytes(32).toString('base64url')}`;
}

function tokenPrefix(token) {
  return String(token).slice(0, 12);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeConnectorName(value) {
  const name = String(value || '').trim();
  if (!name || Buffer.byteLength(name, 'utf8') > 100) return null;
  return name;
}

module.exports = {
  consumeRateLimit,
  parseTotpSecret,
  verifyStepUp,
  pairingCode,
  connectorId,
  connectorToken,
  tokenPrefix,
  sha256,
  normalizeConnectorName,
};
