'use strict';

const { pool } = require('../models/database');

const DEFAULT_DETAIL_WINDOW_DAYS = 90;
const DEFAULT_COMPRESS_DAYS = 14;
const CONFIG_TTL_MS = 30000;
const SETTINGS = {
  compressDays: ['compress_days', DEFAULT_COMPRESS_DAYS, 3650, 0],
  purgeDays: ['purge_days', DEFAULT_DETAIL_WINDOW_DAYS, 3650, 0],
  compressSizeGb: ['compress_size_gb', 0, 1024],
  purgeSizeGb: ['purge_size_gb', 0, 1024],
  aggEnabled: ['agg_enabled', true],
  providerQuotaDays: ['provider_quota_days', 90, 3650],
};
const settingKey = name => `retention.${name}`;
const settingKeys = Object.values(SETTINGS).map(([name]) => settingKey(name));
let cache = {};

function decodeSetting(raw, fallback, max, unset = fallback) {
  if (raw == null) return unset;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch {}
  }
  if (raw == null) return unset;
  if (typeof fallback === 'boolean') {
    if (raw === true || raw === 'true') return true;
    if (raw === false || raw === 'false') return false;
    return fallback;
  }
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= max ? value : fallback;
}

async function readRetentionConfig() {
  const { rows } = await pool.query('SELECT key, value FROM settings WHERE key = ANY($1::text[])', [settingKeys]);
  const values = new Map(rows.map(({ key, value }) => [key, value]));
  return Object.fromEntries(Object.entries(SETTINGS).map(([field, [name, ...rules]]) => [
    field, decodeSetting(values.get(settingKey(name)), ...rules),
  ]));
}

async function getRetentionConfig({ fresh = false } = {}) {
  const current = cache;
  if (!fresh && current.pending) return current.pending;
  if (!fresh && current.value && Date.now() < current.expiresAt) return current.value;
  const pending = readRetentionConfig();
  current.pending = pending;
  try {
    const value = await pending;
    if (current.pending === pending) {
      current.value = value;
      current.expiresAt = Date.now() + CONFIG_TTL_MS;
    }
    return value;
  } finally {
    if (current.pending === pending) current.pending = undefined;
  }
}

function invalidateRetentionConfigCache() {
  cache = {};
}

async function saveRetentionConfig(config) {
  const values = Object.fromEntries(Object.entries(SETTINGS)
    .filter(([field]) => config[field] !== undefined)
    .map(([field, [name]]) => [settingKey(name), config[field]]));
  await pool.query(`INSERT INTO settings (key, value)
    SELECT key, value FROM jsonb_each($1::jsonb) ORDER BY key
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(values)]);
  invalidateRetentionConfigCache();
}

module.exports = { DEFAULT_DETAIL_WINDOW_DAYS, DEFAULT_COMPRESS_DAYS, getRetentionConfig, invalidateRetentionConfigCache, saveRetentionConfig };
