'use strict';

// Claude 登录应用配置：settings.claude_login 优先；clientSecret 以 AES-256-GCM 存储。
const { pool } = require('../models/database');
const config = require('../config-loader');
const Logger = require('../logger');
const { encryptSecret, decryptSecret, isEncrypted } = require('./secret-crypto');

const SETTINGS_KEY = 'claude_login';
const MASKED_SECRET = '********';

function readSecret(value) {
  if (!value || typeof value !== 'string') return '';
  try { return decryptSecret(value); } catch { return ''; }
}

function pick(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function buildRedirectUri(req) {
  const configuredOrigin = String(config.app?.publicOrigin || '').trim().replace(/\/$/, '');
  if (configuredOrigin) return `${configuredOrigin}/auth/claude/callback`;
  const forwardedHost = String(req?.get?.('x-forwarded-host') || '').split(',')[0].trim();
  const host = forwardedHost || String(req?.get?.('host') || '').split(',')[0].trim();
  if (host) {
    const forwardedProto = String(req?.get?.('x-forwarded-proto') || '').split(',')[0].trim();
    const protocol = forwardedProto || (req?.secure ? 'https' : req?.protocol) || 'http';
    return `${protocol}://${host}/auth/claude/callback`;
  }
  const configuredHost = config.app?.host === 'localhost'
    ? `http://localhost:${config.app?.port || 20003}`
    : `https://${config.app?.host}`;
  return `${configuredHost}/auth/claude/callback`;
}

async function getClaudeLoginConfig(db = pool) {
  const fallback = {
    clientId: pick(config.claude?.clientId),
    clientSecret: readSecret(pick(config.claude?.clientSecret)),
    redirectUri: pick(config.claude?.redirectUri),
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
    if (error?.code !== '42P01') Logger.warn(`[Claude 配置] 读取 settings 失败: ${error.message}`);
    return fallback;
  }
}

async function saveClaudeLoginConfig(input, db = pool) {
  const current = await getClaudeLoginConfig(db);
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

function toPublicClaudeConfig(cfg, req) {
  return {
    clientId: cfg.clientId || '',
    clientSecret: cfg.clientSecret ? MASKED_SECRET : '',
    hasClientSecret: Boolean(cfg.clientSecret),
    redirectUri: cfg.redirectUri || (req ? buildRedirectUri(req) : ''),
    configuredRedirectUri: cfg.redirectUri || '',
    source: cfg.source || 'config',
  };
}

module.exports = {
  SETTINGS_KEY,
  MASKED_SECRET,
  buildRedirectUri,
  getClaudeLoginConfig,
  saveClaudeLoginConfig,
  toPublicClaudeConfig,
};
