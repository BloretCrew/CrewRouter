'use strict';

// 外部模型榜单同步配置：仅从数据库 settings 表读取，未配置时使用安全默认值。
const Logger = require('../logger');
const { encryptSecret, decryptSecret } = require('./secret-crypto');

const SETTINGS_KEY = 'benchmark_rankings';
const MASKED_SECRET = '********';
const DEFAULT_BASE_URL = 'https://artificialanalysis.ai';
const DEFAULT_DATASET = 'lmarena-ai/leaderboard-dataset';
const DEFAULT_ARENA_CONFIGS = ['webdev'];
const MAX_ARENA_CONFIGS = 10;
const ARENA_CONFIG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function text(value, max = 2048) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeBaseUrl(value) {
  const raw = text(value, 2048);
  if (!raw) return DEFAULT_BASE_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw Object.assign(new Error('榜单地址必须是有效的 HTTP/HTTPS 根地址'), { code: 'invalid_base_url' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
      || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw Object.assign(new Error('榜单地址必须是公网 HTTP/HTTPS 根地址'), { code: 'invalid_base_url' });
  }
  return parsed.origin;
}

function defaultPool() {
  return require('../models/database').pool;
}

async function loadBenchmarkRankingConfig(db = defaultPool()) {
  try {
    const result = await db.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
    let raw = result.rows[0]?.value;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { raw = null; }
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return {
        apiKey: raw.apiKey ? readSecret(raw.apiKey) : '',
        baseUrl: normalizeBaseUrl(raw.baseUrl || DEFAULT_BASE_URL),
        dataset: normalizeDataset(raw.dataset || DEFAULT_DATASET),
        arenaConfigs: normalizeArenaConfigs(raw.arenaConfigs ?? DEFAULT_ARENA_CONFIGS),
        source: 'settings',
      };
    }
  } catch (error) {
    if (error?.code !== '42P01') Logger.warn(`[榜单同步配置] 读取 settings 失败，使用默认值: ${error.message}`);
  }
  return defaultConfig();
}

async function assertPublicBaseUrl(value) {
  const baseUrl = normalizeBaseUrl(value);
  const checked = await require('./url-validator').validateUrl(`${baseUrl}/`, { allowPrivate: false });
  if (!checked.ok) {
    throw Object.assign(new Error(checked.error || '榜单地址必须使用公网地址'), { code: 'invalid_base_url' });
  }
  return baseUrl;
}

function normalizeArenaConfigs(value) {
  if (value === undefined || value === null || value === '') return [...DEFAULT_ARENA_CONFIGS];
  const values = Array.isArray(value) ? value : String(value).split(',');
  const normalized = [];
  for (const item of values) {
    const key = text(item, 64).toLowerCase();
    if (!key) continue;
    if (!ARENA_CONFIG_RE.test(key)) {
      throw Object.assign(new Error('Arena 分类只能包含字母、数字、连字符和下划线'), { code: 'invalid_arena_configs' });
    }
    if (!normalized.includes(key)) normalized.push(key);
  }
  if (!normalized.length || normalized.length > MAX_ARENA_CONFIGS) {
    throw Object.assign(new Error(`Arena 分类需填写 1–${MAX_ARENA_CONFIGS} 项`), { code: 'invalid_arena_configs' });
  }
  return normalized;
}

function normalizeDataset(value) {
  const raw = text(value, 255) || DEFAULT_DATASET;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    throw Object.assign(new Error('Arena 数据集格式无效，应为组织名/数据集名'), { code: 'invalid_dataset' });
  }
  return raw;
}

function readSecret(value) {
  if (!value || typeof value !== 'string') return '';
  try { return decryptSecret(value); } catch (error) {
    Logger.warn('[榜单同步配置] 解密 API Key 失败，请重新保存密钥');
    return '';
  }
}

function defaultConfig() {
  return {
    apiKey: '',
    baseUrl: DEFAULT_BASE_URL,
    dataset: DEFAULT_DATASET,
    arenaConfigs: [...DEFAULT_ARENA_CONFIGS],
    source: 'default',
  };
}

const getBenchmarkRankingConfig = loadBenchmarkRankingConfig;

async function saveBenchmarkRankingConfig(input = {}, db = defaultPool()) {
  const current = await getBenchmarkRankingConfig(db);
  const nextApiKey = input.clearApiKey === true
    ? ''
    : (typeof input.apiKey === 'string' && input.apiKey.trim() && input.apiKey.trim() !== MASKED_SECRET
      ? input.apiKey.trim() : current.apiKey);
  const next = {
    apiKey: nextApiKey ? encryptSecret(nextApiKey) : '',
    baseUrl: await assertPublicBaseUrl(input.baseUrl ?? current.baseUrl),
    dataset: normalizeDataset(input.dataset ?? current.dataset),
    arenaConfigs: normalizeArenaConfigs(input.arenaConfigs ?? current.arenaConfigs),
  };
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = CURRENT_TIMESTAMP`,
    [SETTINGS_KEY, JSON.stringify(next)]
  );
  return {
    apiKey: nextApiKey,
    baseUrl: next.baseUrl,
    dataset: next.dataset,
    arenaConfigs: next.arenaConfigs,
    source: 'settings',
  };
}

function toPublicBenchmarkRankingConfig(cfg) {
  return {
    hasApiKey: Boolean(cfg.apiKey),
    apiKey: cfg.apiKey ? MASKED_SECRET : '',
    baseUrl: cfg.baseUrl || DEFAULT_BASE_URL,
    dataset: cfg.dataset || DEFAULT_DATASET,
    arenaConfigs: cfg.arenaConfigs || [...DEFAULT_ARENA_CONFIGS],
    source: cfg.source || 'default',
  };
}

module.exports = {
  SETTINGS_KEY,
  MASKED_SECRET,
  DEFAULT_BASE_URL,
  DEFAULT_DATASET,
  DEFAULT_ARENA_CONFIGS,
  normalizeBaseUrl,
  assertPublicBaseUrl,
  normalizeArenaConfigs,
  normalizeDataset,
  getBenchmarkRankingConfig,
  saveBenchmarkRankingConfig,
  toPublicBenchmarkRankingConfig,
};
