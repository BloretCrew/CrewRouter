/**
 * 统一配置加载器
 *
 * 优先级：环境变量 (CR_*) > config.json > 默认值
 * 支持 Docker 部署场景下纯环境变量配置（无 config.json）
 */

const fs = require('fs');
const path = require('path');

// 配置文件路径兼容：
// - 开发：server/config-loader.js → 项目根 config.json
// - 构建后：dist/server.js → dist/config.json（与 server.js 同级）
function resolveConfigPath() {
  const configuredPath = process.env.CR_CONFIG_PATH || process.env.CR_CONFIG;
  if (configuredPath) return path.resolve(configuredPath);
  const candidates = [
    path.join(__dirname, 'config.json'),           // dist/ 同级
    path.join(__dirname, '..', 'config.json'),     // 开发时 server/../config.json
    path.join(process.cwd(), 'config.json'),       // 当前工作目录
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

// 默认配置
const DEFAULTS = {
  runtime: 'server',
  auth: { required: true, methods: ['password', 'feishu'] },
  app: {
    name: 'CrewRouter',
    port: 20003,
    host: 'localhost',
    publicOrigin: '',
    sessionSecret: 'change-me-in-production',
  },
  database: {
    host: 'localhost',
    port: 5432,
    name: 'crewrouter',
    user: 'crewrouter',
    password: '',
  },
  // 登录状态上报（自建实例向官方上报匿名登录事件）
  loginReport: {
    enabled: true,
    url: 'https://crewrouter.bloret.net/api/login-report',
    token: '',
    domain: '',
  },
  passport: {
    appId: '',
    appSecret: '',
    redirectCallbackHost: '',
  },
  github: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  claude: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  google: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  apple: {
    servicesId: '',
    teamId: '',
    keyId: '',
    privateKey: '',
    redirectUri: '',
  },
  x: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  openai: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  linuxdo: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  discord: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  microsoft: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  qq: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  wechat: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  dingtalk: {
    clientId: '',
    clientSecret: '',
    redirectUri: '',
  },
  githubActionsOidc: {
    enabled: false,
    userId: null,
    eventName: 'push',
    audience: '',
    repositories: [],
    refs: [],
    workflows: [],
    subjects: [],
  },
  // 统计信息上报（自建实例向官方上报匿名聚合使用统计）
  statsReport: {
    enabled: true,                 // 配置级总开关，显式 false 强制关闭
    url: 'https://crewrouter.bloret.net/api/stats-report',
    token: '',
    domain: '',
    interval: 3600,                // 上报间隔（秒），默认 1 小时
    granularity: 'detailed',       // 'counts' | 'detailed'：是否含模型/供应商明细
  },
  gateway: {
    fourth_cache_breakpoint: false,
    masterKey: '',
  },
};

// 读取 config.json（如果存在）
function loadConfigFile() {
  const configPath = resolveConfigPath();
  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      console.log(`[config-loader] 已加载配置: ${configPath}`);
      return JSON.parse(raw);
    }
  } catch (err) {
    console.warn('[config-loader] 读取 config.json 失败:', err.message);
  }
  console.log('[config-loader] 未找到 config.json，使用默认值 + 环境变量');
  return {};
}

// 环境变量映射表：ENV_NAME → config 路径
const ENV_MAP = {
  // app
  CR_APP_NAME:           'app.name',
  CR_APP_PORT:           'app.port',
  CR_APP_HOST:           'app.host',
  CR_APP_PUBLIC_ORIGIN:  'app.publicOrigin',
  CR_RUNTIME:             'runtime',
  CR_EDITION:             'edition',
  CR_SESSION_SECRET:     'app.sessionSecret',
  CR_AUTH_REQUIRED:       'auth.required',
  CR_AUTH_METHODS:        'auth.methods',
  CR_PROVIDER_KEY_ENCRYPTION_KEY: 'providerKeyEncryptionKey',
  CRW_MASTER_KEY:          'gateway.masterKey',
  CR_MASTER_KEY:           'gateway.masterKey',

  // database
  CR_DB_HOST:            'database.host',
  CR_DB_PORT:            'database.port',
  CR_DB_NAME:            'database.name',
  CR_DB_USER:            'database.user',
  CR_DB_PASSWORD:        'database.password',

  // feishu
  CR_FEISHU_APP_ID:      'feishu.appId',
  CR_FEISHU_APP_SECRET:  'feishu.appSecret',
  CR_FEISHU_TENANT_KEY:  'feishu.tenantKey',

  // PassPort OAuth
  CR_PASSPORT_APP_ID:            'passport.appId',
  CR_PASSPORT_APP_SECRET:        'passport.appSecret',
  CR_PASSPORT_REDIRECT_CALLBACK_HOST: 'passport.redirectCallbackHost',

  // GitHub Actions OIDC federation
  CR_GITHUB_ACTIONS_OIDC_ENABLED: 'githubActionsOidc.enabled',
  CR_GITHUB_ACTIONS_OIDC_EVENT_NAME: 'githubActionsOidc.eventName',
  CR_GITHUB_ACTIONS_OIDC_EVENT_NAMES: 'githubActionsOidc.eventNames',
  CR_GITHUB_ACTIONS_OIDC_RATE_LIMIT: 'githubActionsOidc.rateLimit',
  CR_GITHUB_ACTIONS_OIDC_USER_ID: 'githubActionsOidc.userId',
  CR_GITHUB_ACTIONS_OIDC_AUDIENCE: 'githubActionsOidc.audience',
  CR_GITHUB_ACTIONS_OIDC_REPOSITORIES: 'githubActionsOidc.repositories',
  CR_GITHUB_ACTIONS_OIDC_REFS: 'githubActionsOidc.refs',
  CR_GITHUB_ACTIONS_OIDC_WORKFLOWS: 'githubActionsOidc.workflows',
  CR_GITHUB_ACTIONS_OIDC_SUBJECTS: 'githubActionsOidc.subjects',

  // 自有 OAuth 授权服务
  CR_OAUTH_AUTO_REGISTER_CLIENTS: 'oauth.autoRegisterClients',

  // github oauth
  CR_GITHUB_CLIENT_ID:     'github.clientId',
  CR_GITHUB_CLIENT_SECRET: 'github.clientSecret',
  CR_GITHUB_REDIRECT_URI:  'github.redirectUri',

  // claude oauth
  CR_CLAUDE_CLIENT_ID:     'claude.clientId',
  CR_CLAUDE_CLIENT_SECRET: 'claude.clientSecret',
  CR_CLAUDE_REDIRECT_URI:  'claude.redirectUri',

  // Google OAuth
  CR_GOOGLE_CLIENT_ID:     'google.clientId',
  CR_GOOGLE_CLIENT_SECRET: 'google.clientSecret',
  CR_GOOGLE_REDIRECT_URI:  'google.redirectUri',

  // Apple Sign in
  CR_APPLE_SERVICES_ID:    'apple.servicesId',
  CR_APPLE_TEAM_ID:        'apple.teamId',
  CR_APPLE_KEY_ID:         'apple.keyId',
  CR_APPLE_PRIVATE_KEY:    'apple.privateKey',
  CR_APPLE_REDIRECT_URI:   'apple.redirectUri',

  // X OAuth 2.0
  CR_X_CLIENT_ID:          'x.clientId',
  CR_X_CLIENT_SECRET:      'x.clientSecret',
  CR_X_REDIRECT_URI:       'x.redirectUri',

  // ChatGPT Sign in
  CR_OPENAI_CLIENT_ID:     'openai.clientId',
  CR_OPENAI_CLIENT_SECRET: 'openai.clientSecret',
  CR_OPENAI_REDIRECT_URI:  'openai.redirectUri',

  // LinuxDo OIDC
  CR_LINUXDO_CLIENT_ID:     'linuxdo.clientId',
  CR_LINUXDO_CLIENT_SECRET: 'linuxdo.clientSecret',
  CR_LINUXDO_REDIRECT_URI:  'linuxdo.redirectUri',

  // Discord OAuth2
  CR_DISCORD_CLIENT_ID:     'discord.clientId',
  CR_DISCORD_CLIENT_SECRET: 'discord.clientSecret',
  CR_DISCORD_REDIRECT_URI:  'discord.redirectUri',

  // Microsoft OAuth2
  CR_MICROSOFT_CLIENT_ID:     'microsoft.clientId',
  CR_MICROSOFT_CLIENT_SECRET: 'microsoft.clientSecret',
  CR_MICROSOFT_REDIRECT_URI:  'microsoft.redirectUri',

  // QQ / WeChat / DingTalk OAuth2
  CR_QQ_CLIENT_ID:              'qq.clientId',
  CR_QQ_CLIENT_SECRET:          'qq.clientSecret',
  CR_QQ_REDIRECT_URI:           'qq.redirectUri',
  CR_WECHAT_CLIENT_ID:          'wechat.clientId',
  CR_WECHAT_CLIENT_SECRET:      'wechat.clientSecret',
  CR_WECHAT_REDIRECT_URI:       'wechat.redirectUri',
  CR_DINGTALK_CLIENT_ID:        'dingtalk.clientId',
  CR_DINGTALK_CLIENT_SECRET:    'dingtalk.clientSecret',
  CR_DINGTALK_REDIRECT_URI:     'dingtalk.redirectUri',

  // email
  CR_EMAIL_ADDRESS:      'email.address',
  CR_EMAIL_PASSWORD:     'email.password',
  CR_SMTP_HOST:          'email.SMTP.host',
  CR_SMTP_PORT:          'email.SMTP.port',
  CR_SMTP_SSL:           'email.SMTP.SSL',

  // env (provider env vars)
  CR_ANTHROPIC_BASE_URL:   'env.ANTHROPIC_BASE_URL',
  CR_ANTHROPIC_AUTH_TOKEN: 'env.ANTHROPIC_AUTH_TOKEN',

  // 登录状态上报
  CR_LOGIN_REPORT_ENABLED: 'loginReport.enabled',
  CR_LOGIN_REPORT_URL:     'loginReport.url',
  CR_LOGIN_REPORT_TOKEN:   'loginReport.token',
  CR_LOGIN_REPORT_DOMAIN:  'loginReport.domain',

  // 统计信息上报
  CR_STATS_REPORT_ENABLED:     'statsReport.enabled',
  CR_STATS_REPORT_URL:         'statsReport.url',
  CR_STATS_REPORT_TOKEN:       'statsReport.token',
  CR_STATS_REPORT_DOMAIN:      'statsReport.domain',
  CR_STATS_REPORT_INTERVAL:    'statsReport.interval',
  CR_STATS_REPORT_GRANULARITY: 'statsReport.granularity',
};

// 深度合并对象（source 覆盖 target）
function deepMerge(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (
      source[key] &&
      typeof source[key] === 'object' &&
      !Array.isArray(source[key]) &&
      target[key] &&
      typeof target[key] === 'object' &&
      !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key], source[key]);
    } else if (source[key] !== undefined) {
      result[key] = source[key];
    }
  }
  return result;
}

// 根据路径设置值："a.b.c" → obj.a.b.c = value
function setByPath(obj, dotPath, value) {
  const parts = dotPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') {
      cur[parts[i]] = {};
    }
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

// 类型转换：字符串环境变量 → 合适的 JS 类型
function coerceValue(value, targetType) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (targetType === 'number' || (typeof targetType === 'number')) {
    const n = Number(value);
    if (!isNaN(n)) return n;
  }
  // 尝试数字转换（端口号等）
  if (/^\d+$/.test(value)) return parseInt(value, 10);
  return value;
}

// 构建环境变量覆盖层
function buildEnvOverlay() {
  const overlay = {};
  for (const [envKey, configPath] of Object.entries(ENV_MAP)) {
    const envValue = process.env[envKey];
    const isOAuthCredential = configPath === 'passport.appId' || configPath === 'passport.appSecret'
      || configPath === 'github.clientId' || configPath === 'github.clientSecret'
      || configPath === 'claude.clientId' || configPath === 'claude.clientSecret'
      || configPath === 'google.clientId' || configPath === 'google.clientSecret'
      || configPath === 'apple.servicesId' || configPath === 'apple.teamId' || configPath === 'apple.keyId' || configPath === 'apple.privateKey'
      || configPath === 'x.clientId' || configPath === 'x.clientSecret'
      || configPath === 'openai.clientId' || configPath === 'openai.clientSecret'
      || configPath === 'linuxdo.clientId' || configPath === 'linuxdo.clientSecret'
      || configPath === 'discord.clientId' || configPath === 'discord.clientSecret'
      || configPath === 'microsoft.clientId' || configPath === 'microsoft.clientSecret'
      || configPath === 'qq.clientId' || configPath === 'qq.clientSecret'
      || configPath === 'wechat.clientId' || configPath === 'wechat.clientSecret'
      || configPath === 'dingtalk.clientId' || configPath === 'dingtalk.clientSecret';
    if (envValue !== undefined && (envValue !== '' || isOAuthCredential)) {
      // OAuth credentials are strings even when they contain only digits.
      // An explicit empty credential also disables a value from the config file.
      const value = isOAuthCredential ? envValue : coerceValue(envValue);
      setByPath(overlay, configPath, value);
    }
  }
  return overlay;
}

// 加载最终配置
function loadConfig() {
  const fileConfig = loadConfigFile();
  const withDefaults = deepMerge(DEFAULTS, fileConfig);
  const envOverlay = buildEnvOverlay();
  const final = deepMerge(withDefaults, envOverlay);

  // Missing or malformed PassPort configuration must remain unconfigured.
  // Never restore shared application credentials, including for explicit null.
  if (!final.passport || typeof final.passport !== 'object' || Array.isArray(final.passport)) {
    final.passport = { ...DEFAULTS.passport };
  }

  // 确保嵌套对象有默认值
  if (!final.database) final.database = DEFAULTS.database;
  if (!final.app) final.app = DEFAULTS.app;

  return final;
}

const config = loadConfig();

// 冻结配置防止运行时修改
Object.freeze(config);

module.exports = config;
