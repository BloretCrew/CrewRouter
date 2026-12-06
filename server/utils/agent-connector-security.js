'use strict';

const crypto = require('crypto');
const speakeasy = require('speakeasy');
const { pool } = require('../models/database');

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

async function verifyStepUp(userId, code, scope) {
  const limit = consumeRateLimit(`totp:${scope}:${userId}`, 8, 10 * 60_000);
  if (!limit.allowed) {
    return { ok: false, status: 429, code: 'rate_limited', error: '验证尝试过于频繁，请稍后再试', retryAfterMs: limit.retryAfterMs };
  }
  const result = await pool.query('SELECT two_factor_enabled, totp_secret FROM users WHERE id = $1', [userId]);
  const user = result.rows[0];
  if (!user?.two_factor_enabled) {
    return { ok: false, status: 403, code: 'totp_setup_required', error: '连接器操作需要已配置的 TOTP，请先启用双重认证' };
  }
  const secret = parseTotpSecret(user.totp_secret);
  if (!secret) {
    return { ok: false, status: 403, code: 'totp_setup_required', error: 'TOTP 配置不可用，请重新配置双重认证' };
  }
  if (!/^\d{6}$/.test(String(code || ''))) {
    return { ok: false, status: 400, code: 'totp_required', error: '请输入 6 位 TOTP 验证码' };
  }
  const verified = speakeasy.totp.verify({
    secret: secret.base32,
    encoding: 'base32',
    token: String(code).replace(/\s/g, ''),
    window: 1,
  });
  if (!verified) return { ok: false, status: 401, code: 'invalid_totp', error: '验证码错误' };
  return { ok: true };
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
