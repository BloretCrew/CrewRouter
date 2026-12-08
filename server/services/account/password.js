'use strict';

// 密码哈希：优先 Argon2id；当前镜像未提供 argon2 时回退 bcrypt cost 12。
// bcrypt 哈希自带算法与 cost，可直接判断是否需要 rehash。
const bcrypt = require('bcryptjs');

const BCRYPT_ROUNDS = 12;
let argon2 = null;
try { argon2 = require('argon2'); } catch (_) { /* 可选依赖 */ }

async function hashPassword(password) {
  if (argon2) {
    return argon2.hash(String(password), {
      type: argon2.argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
  }
  return bcrypt.hash(String(password), BCRYPT_ROUNDS);
}

async function verifyPassword(password, hash) {
  if (!hash || typeof hash !== 'string') return false;
  if (hash.startsWith('$argon2')) {
    if (!argon2) return false;
    try { return await argon2.verify(hash, String(password)); } catch (_) { return false; }
  }
  try { return await bcrypt.compare(String(password), hash); } catch (_) { return false; }
}

function needsRehash(hash) {
  if (!hash || typeof hash !== 'string') return false;
  if (hash.startsWith('$argon2')) return false;
  const match = /^\$2[aby]?\$(\d+)\$/.exec(hash);
  if (!match) return true;
  return Number(match[1]) < BCRYPT_ROUNDS;
}

function algorithmOf(hash) {
  if (typeof hash !== 'string' || !hash) return null;
  if (hash.startsWith('$argon2id$')) return 'argon2id';
  if (/^\$2[aby]?\$/.test(hash)) return 'bcrypt';
  return 'unknown';
}

module.exports = { hashPassword, verifyPassword, needsRehash, algorithmOf, BCRYPT_ROUNDS, argon2Available: () => Boolean(argon2) };
