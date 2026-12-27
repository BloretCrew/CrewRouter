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
  claude: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  google: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  apple: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  x: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  openai: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  linuxdo: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  discord: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  microsoft: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  qq: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  wechat: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  dingtalk: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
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

// 管理接口写入前的严格校验：明确拒绝负数、超上限、超过 4 位小数和非数字。
function parseConfiguredBalance(value) {
  if (typeof value === 'number' ? !Number.isFinite(value) : typeof value !== 'string') return null;
  const text = typeof value === 'number' ? String(value) : value.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,4})?$/.test(text)) return null;
  const numeric = Number(text);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > MAX_INITIAL_BALANCE) return null;
  return numeric;
}

function validateAccountOnboarding(input) {
  if (!isPlainObject(input)) return { ok: false, error: '配置必须是 JSON 对象' };
  for (const key of Object.keys(input)) {
    if (key !== 'default_initial_balance' && key !== 'providers') {
      return { ok: false, error: `未知配置项: ${key}` };
    }
  }
  const defaultBalance = input.default_initial_balance === undefined
    ? 0
    : parseConfiguredBalance(input.default_initial_balance);
  if (defaultBalance === null) {
    return { ok: false, error: '默认初始余额必须为 0 到 1000000 之间、最多 4 位小数的数字' };
  }
  const rawProviders = input.providers === undefined ? {} : input.providers;
  if (!isPlainObject(rawProviders)) return { ok: false, error: 'providers 必须是 JSON 对象' };
  const providers = {};
  for (const [provider, value] of Object.entries(rawProviders)) {
    if (!Object.hasOwn(DEFAULT_AUTH_PROVIDERS, provider)) {
      return { ok: false, error: `未知登录方式: ${provider}` };
    }
    if (!isPlainObject(value)) return { ok: false, error: `${provider} 的余额配置必须是 JSON 对象` };
    for (const key of Object.keys(value)) {
      if (key !== 'initial_balance') return { ok: false, error: `${provider} 包含未知配置项: ${key}` };
    }
    if (value.initial_balance === undefined) {
      return { ok: false, error: `${provider} 缺少 initial_balance` };
    }
    const balance = parseConfiguredBalance(value.initial_balance);
    if (balance === null) {
      return { ok: false, error: `${provider} 的初始余额必须为 0 到 1000000 之间、最多 4 位小数的数字` };
    }
    providers[provider] = { initial_balance: balance };
  }
  return { ok: true, value: { default_initial_balance: defaultBalance, providers } };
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
  parseConfiguredBalance,
  validateAccountOnboarding,
  resolveInitialBalance,
};
