'use strict';

// API Key 明文仅用于创建时响应和密钥所有者查看/导出配置；数据库中只保存哈希与 AES-256-GCM 密文。
const { encryptSecret, decryptSecret, isEncrypted } = require('./secret-crypto');
const Logger = require('../logger');

function encryptApiKeySecret(rawKey) {
  return encryptSecret(rawKey);
}

function revealApiKeySecret(row = {}) {
  const legacy = row.key_value;
  if (legacy) {
    if (!isEncrypted(legacy)) return String(legacy);
    try {
      return decryptSecret(legacy);
    } catch (error) {
      Logger.warn(`[API Key 明文] 旧明文列解密失败: ${error.message}`);
    }
  }
  if (row.key_encrypted) {
    try {
      return decryptSecret(row.key_encrypted);
    } catch (error) {
      Logger.warn(`[API Key 明文] 密文解密失败: ${error.message}`);
      return null;
    }
  }
  return null;
}

module.exports = { encryptApiKeySecret, revealApiKeySecret };
