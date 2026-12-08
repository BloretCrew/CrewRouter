'use strict';

// 账号系统的配置读取：登录方式（auth_providers）与新账号初始余额（account_onboarding）。
// 所有解析都以默认值为基线，缺失或非法值回退到安全默认。

const DEFAULT_AUTH_PROVIDERS = Object.freeze({
  password: { enabled: true, signup: 'invite' },
  feishu: {
    enabled: true,
    signup: 'auto',
    allowed_tenants: [],
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  passport: {
    enabled: true,
    signup: 'invite',
    email_collision: 'require_proof',
    force_password_setup: false,
  },
  github: {
    enabled: false,
    signup: 'auto',
    allowed_organizations: [],
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
    base_url: 'https://github.com',
    api_base_url: 'https://api.github.com',
  },
});

const DEFAULT_ACCOUNT_ONBOARDING = Object.freeze({
  default_initial_balance: 0,
  // 只保存显式覆盖；缺失的 provider 回退到 default_initial_balance。
  providers: {},
});

const MAX_INITIAL_BALANCE = 1_000_000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeDeep(base, override) {
  if (!isPlainObject(override)) return clone(base);
  const result = clone(base);
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = mergeDeep(result[key], value);
    } else if (value !== undefined) {
      result[key] = clone(value);
    }
  }
  return result;
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isPlainObject(value)) {
    const result = {};
    for (const [key, item] of Object.entries(value)) result[key] = clone(item);
    return result;
  }
  return value;
}

async function readJsonSetting(db, key) {
  try {
    const result = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
    return result.rows[0]?.value ?? null;
  } catch (error) {
    if (error?.code === '42P01') return null; // settings 尚未建表
    throw error;
  }
}

async function getAuthProviders(db) {
  return mergeDeep(DEFAULT_AUTH_PROVIDERS, await readJsonSetting(db, 'auth_providers'));
}

async function getAccountOnboarding(db) {
  const stored = await readJsonSetting(db, 'account_onboarding');
  if (!isPlainObject(stored)) return clone(DEFAULT_ACCOUNT_ONBOARDING);
  return {
    default_initial_balance: stored.default_initial_balance ?? 0,
    providers: isPlainObject(stored.providers) ? clone(stored.providers) : {},
  };
}

function normalizeBalance(value, fallback = 0) {
  const numeric = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > MAX_INITIAL_BALANCE) return fallback;
  return Math.round(numeric * 10000) / 10000;
}

function resolveInitialBalance(onboarding, provider) {
  if (!isPlainObject(onboarding)) return 0;
  const providerConfig = isPlainObject(onboarding.providers?.[provider]) ? onboarding.providers[provider] : null;
  if (providerConfig && providerConfig.initial_balance !== undefined) {
    return normalizeBalance(providerConfig.initial_balance, 0);
  }
  return normalizeBalance(onboarding.default_initial_balance, 0);
}

module.exports = {
  DEFAULT_AUTH_PROVIDERS,
  DEFAULT_ACCOUNT_ONBOARDING,
  MAX_INITIAL_BALANCE,
  mergeDeep,
  readJsonSetting,
  getAuthProviders,
  getAccountOnboarding,
  normalizeBalance,
  resolveInitialBalance,
};
