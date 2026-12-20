'use strict';

const { pool } = require('../models/database');

const SETTING_KEY = 'provider_private_origins';
let cachedValue = '';
let cacheExpiresAt = 0;

function getCachedOriginValue() {
  return Date.now() < cacheExpiresAt ? cachedValue : '';
}

async function readOriginValue(db = pool) {
  const result = await db.query('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
  const raw = result.rows?.[0]?.value;
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { /* tolerate legacy plain text */ }
  }
  cachedValue = typeof value === 'string' ? value : '';
  cacheExpiresAt = Date.now() + 5000;
  require('./url-validator').setProviderPrivateOrigins(cachedValue);
  return cachedValue;
}

async function getProviderPrivateOrigins(db = pool) {
  if (Date.now() < cacheExpiresAt) return cachedValue;
  try { return await readOriginValue(db); } catch { return cachedValue; }
}

async function saveOriginValue(value, db = pool) {
  const checked = String(value || '').split(',').map(origin => origin.trim()).filter(Boolean);
  const { normalizeAllowlistOrigin } = require('./url-validator');
  if (checked.some(origin => !normalizeAllowlistOrigin(origin))) throw new Error('invalid private provider origin');
  await db.query(
    'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
    [SETTING_KEY, JSON.stringify(checked.join(','))]
  );
  value = checked.join(',');
  cachedValue = value;
  cacheExpiresAt = Date.now() + 5000;
  require('./url-validator').setProviderPrivateOrigins(value);
  try {
    const { Logger } = require('../logger');
    Logger.warn(`[安全审计][供应商私有上游] 管理员更新允许的私有 origin（${value ? value.split(',').length : 0} 项）`);
  } catch { /* auditing cannot invalidate a successfully persisted setting */ }
  return value;
}

module.exports = { SETTING_KEY, getCachedOriginValue, getProviderPrivateOrigins, saveOriginValue };
