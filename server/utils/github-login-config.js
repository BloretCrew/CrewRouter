'use strict';

// GitHub 登录应用配置：settings.github_login 优先；clientSecret 以 AES-256-GCM 存储。
const { pool } = require('../models/database');
const config = require('../config-loader');
const Logger = require('../logger');
const { encryptSecret, decryptSecret, isEncrypted } = require('./secret-crypto');

const SETTINGS_KEY = 'github_login';
const MASKED_SECRET = '********';

function readSecret(value) {
  if (!value || typeof value !== 'string') return '';
  try { return decryptSecret(value); } catch { return ''; }
}

function pick(value) {
  return typeof value === 'string' ? value.trim() : '';
}

async function getGithubLoginConfig(db = pool) {
  const fallback = {
    clientId: pick(config.github?.clientId),
    clientSecret: readSecret(pick(config.github?.clientSecret)),
    redirectUri: pick(config.github?.redirectUri),
    source: 'config',
  };
  try {
    const result = await db.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
    const raw = result.rows[0]?.value;
    if (!raw || typeof raw !== 'object') return fallback;
    return {
      clientId: pick(raw.clientId) || fallback.clientId,
      clientSecret: pick(raw.clientSecret) ? readSecret(raw.clientSecret) : fallback.clientSecret,
      redirectUri: pick(raw.redirectUri) || fallback.redirectUri,
      source: 'settings',
    };
  } catch (error) {
    if (error?.code !== '42P01') Logger.warn(`[GitHub 配置] 读取 settings 失败: ${error.message}`);
    return fallback;
  }
}

async function saveGithubLoginConfig(input, db = pool) {
  const current = await getGithubLoginConfig(db);
  const provided = pick(input?.clientSecret);
  const keep = !provided || provided === MASKED_SECRET;
  const secret = keep ? current.clientSecret : provided;
  const next = {
    clientId: pick(input?.clientId) || current.clientId,
    clientSecret: secret ? encryptSecret(secret) : '',
    redirectUri: pick(input?.redirectUri) || current.redirectUri,
  };
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = CURRENT_TIMESTAMP`,
    [SETTINGS_KEY, JSON.stringify(next)]
  );
  return {
    clientId: next.clientId,
    clientSecret: secret,
    redirectUri: next.redirectUri,
    source: 'settings',
    encrypted: Boolean(next.clientSecret && isEncrypted(next.clientSecret)),
  };
}

function toPublicGithubConfig(cfg) {
  return {
    clientId: cfg.clientId || '',
    clientSecret: cfg.clientSecret ? MASKED_SECRET : '',
    hasClientSecret: Boolean(cfg.clientSecret),
    redirectUri: cfg.redirectUri || '',
    source: cfg.source || 'config',
  };
}

module.exports = {
  SETTINGS_KEY,
  MASKED_SECRET,
  getGithubLoginConfig,
  saveGithubLoginConfig,
  toPublicGithubConfig,
};
