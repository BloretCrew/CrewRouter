'use strict';

// 隐私脱敏配置：读写 settings 表 key = masking_config，带 30s TTL 缓存。
// 配置只保存规则、开关、自定义词、Never-mask 与动作；真实密钥值永远不会进这里。

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { normalizeKind, SECRET_KINDS, PERSONAL_CATEGORIES } = require('./rules');

const SETTING_KEY = 'masking_config';
const CONFIG_TTL_MS = 30000;
const MAX_RULES = 32;
const MAX_RULE_PREFIX = 64;
const MIN_RULE_PREFIX = 3;
const MAX_RULE_REGEX = 300;
const MAX_WORDS = 200;
const MAX_WORD_LEN = 200;
const MAX_ALLOW = 200;

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  secrets: true,
  personal: false,
  kinds: null,
  words: [],
  wordsAnyCase: false,
  wordsWhole: false,
  rules: [],
  actions: {},
  allow: [],
});

// 供管理端与用户端设置界面渲染类型、分类与上限提示
const MASKING_META = Object.freeze({
  maxRules: MAX_RULES,
  maxRulePrefix: MAX_RULE_PREFIX,
  minRulePrefix: MIN_RULE_PREFIX,
  maxRuleRegex: MAX_RULE_REGEX,
  secretKinds: SECRET_KINDS,
  personalCategories: PERSONAL_CATEGORIES,
  defaults: DEFAULT_CONFIG,
});

let cache = {};

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {
    enabled: src.enabled === true,
    secrets: src.secrets !== false,
    personal: src.personal === true,
    kinds: null,
    words: Array.isArray(src.words)
      ? [...new Set(src.words.map((w) => String(w ?? '').trim()).filter((w) => w.length >= 2 && w.length <= MAX_WORD_LEN))].slice(0, MAX_WORDS)
      : [],
    wordsAnyCase: src.wordsAnyCase === true,
    wordsWhole: src.wordsWhole === true,
    rules: [],
    actions: {},
    allow: Array.isArray(src.allow)
      ? [...new Set(src.allow.map((w) => String(w ?? '').trim()).filter(Boolean))].slice(0, MAX_ALLOW)
      : [],
  };
  if (src.kinds && typeof src.kinds === 'object' && !Array.isArray(src.kinds)) {
    const kinds = {};
    for (const [key, value] of Object.entries(src.kinds)) {
      kinds[String(key)] = value === true;
    }
    if (Object.keys(kinds).length) out.kinds = kinds;
  }
  for (const rule of Array.isArray(src.rules) ? src.rules : []) {
    if (!rule || typeof rule !== 'object') continue;
    const kind = normalizeKind(rule.kind);
    const prefix = String(rule.prefix ?? '').trim();
    const regex = String(rule.regex ?? '').trim();
    if (!prefix && !regex) continue;
    out.rules.push({ kind, ...(prefix ? { prefix } : {}), ...(regex ? { regex } : {}) });
  }
  if (src.actions && typeof src.actions === 'object' && !Array.isArray(src.actions)) {
    for (const [kind, action] of Object.entries(src.actions)) {
      if (action === 'mask' || action === 'warn' || action === 'block') out.actions[kind] = action;
    }
  }
  return out;
}

// validateConfig 返回 { config, errors: [{field, message}] }；errors 非空时不能保存。
function validateConfig(raw) {
  const errors = [];
  const config = normalizeConfig(raw);
  if (config.rules.length > MAX_RULES) {
    errors.push({ field: 'rules', message: `自定义规则最多 ${MAX_RULES} 条` });
  }
  config.rules.forEach((rule, index) => {
    if (!rule.prefix && !rule.regex) {
      errors.push({ field: `rules.${index}`, message: '每条规则需要填写值前缀或正则表达式' });
      return;
    }
    if (rule.prefix && rule.regex) {
      errors.push({ field: `rules.${index}`, message: '一条规则只能填写前缀或正则其中之一' });
      return;
    }
    if (rule.prefix && (rule.prefix.length < MIN_RULE_PREFIX || rule.prefix.length > MAX_RULE_PREFIX)) {
      errors.push({ field: `rules.${index}`, message: `前缀长度需为 ${MIN_RULE_PREFIX}–${MAX_RULE_PREFIX} 个字符` });
    }
    if (rule.regex) {
      if (rule.regex.length > MAX_RULE_REGEX) {
        errors.push({ field: `rules.${index}`, message: `正则表达式最长 ${MAX_RULE_REGEX} 个字符` });
      } else {
        try {
          const re = new RegExp(rule.regex);
          if (re.test('')) errors.push({ field: `rules.${index}`, message: '正则表达式不能匹配空字符串' });
        } catch (error) {
          errors.push({ field: `rules.${index}`, message: `正则表达式无法编译：${error.message}` });
        }
      }
    }
  });
  return { config, errors };
}

async function readConfig() {
  const result = await pool.query('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
  const raw = result.rows?.[0]?.value;
  if (raw == null) return clone(DEFAULT_CONFIG);
  let parsed = raw;
  if (typeof raw === 'string') {
    parsed = JSON.parse(raw);
  }
  return normalizeConfig(parsed);
}

// getMaskingConfig 返回 { config, stale, error }。读取失败且曾有成功缓存时沿用上次成功值；
// 若从未成功读取，视为未开启（默认关闭）。
async function getMaskingConfig({ fresh = false } = {}) {
  if (!fresh && cache.value && Date.now() < cache.expiresAt) {
    return { config: cache.value, stale: false, error: null };
  }
  const pending = readConfig();
  cache.pending = pending;
  try {
    const value = await pending;
    cache = { value, expiresAt: Date.now() + CONFIG_TTL_MS, pending: null };
    return { config: value, stale: false, error: null };
  } catch (error) {
    Logger.warn('[隐私脱敏] 读取配置失败:', error.message);
    cache.pending = null;
    if (cache.value) {
      return { config: cache.value, stale: true, error };
    }
    return { config: clone(DEFAULT_CONFIG), stale: true, error };
  }
}

function invalidateMaskingConfigCache() {
  cache = {};
}

async function saveMaskingConfig(raw) {
  const { config, errors } = validateConfig(raw);
  if (errors.length) {
    return { ok: false, errors };
  }
  await pool.query(
    'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
    [SETTING_KEY, JSON.stringify(config)]
  );
  cache = { value: config, expiresAt: Date.now() + CONFIG_TTL_MS, pending: null };
  return { ok: true, config };
}

// parseUserConfig 解析 users.masking_config（JSONB 或字符串）。
// 返回 null 表示用户未保存个人设置（跟随管理员全局设置）；格式异常时抛错，由网关按 fail-closed 处理。
function parseUserConfig(raw) {
  if (raw == null || raw === '') return null;
  let value = raw;
  if (typeof value === 'string') value = JSON.parse(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('用户隐私脱敏配置格式无效');
  }
  return normalizeConfig(value);
}

module.exports = {
  SETTING_KEY,
  DEFAULT_CONFIG,
  MASKING_META,
  normalizeConfig,
  validateConfig,
  getMaskingConfig,
  invalidateMaskingConfigCache,
  saveMaskingConfig,
  parseUserConfig,
};
