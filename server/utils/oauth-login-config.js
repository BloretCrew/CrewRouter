'use strict';

// 外部 OAuth/OIDC 登录配置的通用读写：settings 优先，敏感值使用 AES-256-GCM 加密。
const net = require('node:net');
const config = require('../config-loader');
const Logger = require('../logger');
const { encryptSecret, decryptSecret } = require('./secret-crypto');

const MASKED_SECRET = '********';

function pick(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function readSecret(value) {
  const raw = pick(value);
  if (!raw) return '';
  try { return decryptSecret(raw); } catch { return raw; }
}

function buildRedirectUri(req, provider) {
  const configuredOrigin = String(config.app?.publicOrigin || '').trim().replace(/\/$/, '');
  if (configuredOrigin) return `${configuredOrigin}/auth/${provider}/callback`;
  const forwardedHost = String(req?.get?.('x-forwarded-host') || '').split(',')[0].trim();
  const host = forwardedHost || String(req?.get?.('host') || '').split(',')[0].trim();
  if (host) {
    const forwardedProto = String(req?.get?.('x-forwarded-proto') || '').split(',')[0].trim();
    const proto = forwardedProto || (req?.secure ? 'https' : req?.protocol) || 'http';
    return `${proto}://${host}/auth/${provider}/callback`;
  }
  const configuredHost = config.app?.host === 'localhost'
    ? `http://localhost:${config.app?.port || 20003}`
    : `https://${config.app?.host}`;
  return `${configuredHost}/auth/${provider}/callback`;
}

async function getConfig(db, { settingsKey, configSection, fields, source }) {
  const section = config[configSection] || {};
  const fallback = {};
  for (const field of fields) {
    const secret = field.secret === true;
    fallback[field.key] = secret ? readSecret(section[field.key]) : pick(section[field.key]);
  }
  fallback.source = 'config';
  try {
    const result = await db.query('SELECT value FROM settings WHERE key = $1', [settingsKey]);
    const raw = result.rows[0]?.value;
    if (!raw || typeof raw !== 'object') return fallback;
    const resultValue = { source: 'settings' };
    for (const field of fields) {
      const value = pick(raw[field.key]);
      if (field.secret) resultValue[field.key] = value ? readSecret(value) : fallback[field.key];
      else resultValue[field.key] = value || fallback[field.key];
    }
    return resultValue;
  } catch (error) {
    if (error?.code !== '42P01') Logger.warn(`[${source} 配置] 读取 settings 失败: ${error.message}`);
    return fallback;
  }
}

function isConfigured(cfg, requiredFields) {
  return Array.isArray(requiredFields)
    && requiredFields.length > 0
    && requiredFields.every(field => pick(cfg?.[field]));
}

function isValidRedirectUri(value, { httpsOnly = false } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false;
  if (value.trim() !== value || /[\u0000-\u0020\u007f]/.test(value)) return false;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) return false;
  if (httpsOnly && parsed.protocol !== 'https:') return false;
  return true;
}

function isValidAppleRedirectUri(value) {
  if (!isValidRedirectUri(value, { httpsOnly: true })) return false;
  const parsed = new URL(value);
  // Apple Sign in Web 要求回调为 HTTPS 域名地址，不接受 IP 或 localhost。
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  return Boolean(host)
    && host !== 'localhost'
    && !host.endsWith('.localhost')
    && net.isIP(host.replace(/^\[|\]$/g, '')) === 0;
}

async function saveConfig(db, { settingsKey, current, input, fields }) {
  const next = {};
  for (const field of fields) {
    const provided = pick(input?.[field.key]);
    if (field.secret) {
      const keep = !provided || provided === MASKED_SECRET;
      const secret = keep ? current[field.key] : provided;
      next[field.key] = secret ? encryptSecret(secret) : '';
    } else {
      next[field.key] = provided || current[field.key];
    }
  }
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = CURRENT_TIMESTAMP`,
    [settingsKey, JSON.stringify(next)]
  );
  const saved = { source: 'settings' };
  for (const field of fields) {
    saved[field.key] = field.secret ? readSecret(next[field.key]) : next[field.key];
  }
  return saved;
}

function toPublicConfig(cfg, fields, req, provider, requiredFields) {
  const view = {};
  for (const field of fields) {
    if (field.secret) {
      view[`has${field.key[0].toUpperCase()}${field.key.slice(1)}`] = Boolean(cfg[field.key]);
      view[`${field.key}Configured`] = Boolean(cfg[field.key]);
    } else if (field.key === 'redirectUri') {
      view.redirectUri = cfg.redirectUri || (req ? buildRedirectUri(req, provider) : '');
      view.configuredRedirectUri = cfg.redirectUri || '';
    } else {
      view[field.key] = cfg[field.key] || '';
    }
  }
  view.configured = isConfigured(cfg, requiredFields);
  view.source = cfg.source || 'config';
  return view;
}

module.exports = {
  MASKED_SECRET,
  pick,
  readSecret,
  buildRedirectUri,
  getConfig,
  saveConfig,
  toPublicConfig,
  isConfigured,
  isValidRedirectUri,
  isValidAppleRedirectUri,
};
