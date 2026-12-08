'use strict';

// TOTP secret 的落库格式：{ encrypted: 'aesgcm:...' }，内容为 { base32, otpauth_url }。
// 读取兼容历史明文（JSONB 对象 / JSON 字符串 / base32 字符串）。
const { encryptSecret, decryptSecret, isEncrypted } = require('./secret-crypto');

function normalizeObject(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value;
}

function parseTotpSecret(raw) {
  let value = raw;
  for (let depth = 0; depth < 3 && typeof value === 'string'; depth += 1) {
    const parsed = normalizeObject(value);
    if (parsed === null) { value = { base32: value }; break; }
    value = parsed;
  }
  if (value && typeof value === 'object' && typeof value.encrypted === 'string') {
    let plain;
    try { plain = decryptSecret(value.encrypted); } catch { return null; }
    value = normalizeObject(plain);
    if (value === null) value = { base32: plain };
  }
  if (value && typeof value === 'object' && typeof value.base32 === 'string' && value.base32) return value;
  return null;
}

function encryptTotpSecret(secret) {
  const value = typeof secret === 'string' ? { base32: secret } : { ...secret };
  if (!value.base32) return null;
  const plain = JSON.stringify(value);
  return { encrypted: encryptSecret(plain) };
}

function isTotpSecretEncrypted(raw) {
  if (raw && typeof raw === 'object' && typeof raw.encrypted === 'string') return isEncrypted(raw.encrypted);
  return typeof raw === 'string' && isEncrypted(raw);
}

// 兼容历史明文的写入路径：返回可直接写入 JSONB 的加密对象。
function protectTotpSecret(raw) {
  const parsed = parseTotpSecret(raw);
  if (!parsed) return null;
  if (isTotpSecretEncrypted(raw)) return typeof raw === 'object' ? raw : { encrypted: raw };
  return encryptTotpSecret(parsed);
}

module.exports = { parseTotpSecret, encryptTotpSecret, protectTotpSecret, isTotpSecretEncrypted };
