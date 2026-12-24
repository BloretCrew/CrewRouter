function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeHttpUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '';
  if (raw.startsWith('/')) {
    if (raw.startsWith('//') || /[?#]/.test(raw)) return '';
    if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return '';
    return raw.split('/').some(segment => segment === '.' || segment === '..') ? '' : raw;
  }
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href : '';
  } catch (_) { return ''; }
}

function formatDisplayName(format) {
  switch (format) {
    case 'openai': return 'Chat Completions';
    case 'responses': return 'Responses';
    case 'anthropic': return 'Anthropic Messages';
    case 'gemini': return 'Gemini (generateContent)';
    default: return format || '-';
  }
}

// 管理员控制台应用
class AdminApp {
constructor() {
    this.user = null;
    this.stats = null;
    this.currentPage = 'adminStats';
    this.selectedModels = new Set();
    this.selectedCodes = new Set();
    this.modelsData = [];
    this.filteredModels = [];
    this.modelsTotal = 0;
    this._modelsServerPaged = true;
    this._modelFilterTimer = null;
    this.providerViewMode = 'card';
    this.modelViewMode = 'library'; // 默认模型库风格（供应商折叠 + 懒加载）
    this.modelPage = 0;
    this.modelPageSize = 50;
    this._adminModelProviderCollapsed = {};
    this._adminModelsAll = []; // 兼容旧批量操作：按需全量拉取
    this._adminProvidersShell = []; // 模型管理：供应商壳列表 {id,name,model_count,enabled_count}
    this._adminProviderModelsCache = new Map(); // providerKey -> { models, page, total, limit, queryKey }
    this._adminProviderLoading = new Set();
    this._adminProviderPageSize = 50; // 每个供应商内部分页大小
    this._adminModelsQueryKey = '';
    this._providerOptionsCache = [];
    // 用户列表（服务端分页，page 从 0 起）
    this._usersData = [];
    this.userPage = 0;
    this.userPageSize = 50;
    this.usersTotal = 0;
    this._userFilterTimer = null;
    // 供应商列表（服务端分页，page 从 0 起）
    this.providersData = [];
    this.providerPage = 0;
    this.providerPageSize = 50;
    this.providersTotal = 0;
    this.providersStats = null;
    this._providersServerPaged = true;
    // 兼容旧字段（卡片/表格分组展示用，不再独立翻页）
    this.globalProviderPage = 0;
    this.userProviderPage = 0;
    this.activeProviderTagId = null; // 标签筛选
    this.selectedProviders = new Set(); // 供应商多选（批量同步等）
    this._providerBatchSyncing = false;
    this._providerFilterTimer = null;
    this._providerMoreMenuOpen = false;
    this._openProviderRowMenuId = null;
    // Team / 用户组 / 成员 / 统计表
    this.teamPage = 0;
    this.teamPageSize = 50;
    this._teamsData = [];
    this.teamMemberPage = 0;
    this.memberPageSize = 50;
    this.teamModelPage = 0;
    this.teamModelPageSize = 50;
    this._teamModelsFlat = [];
    this._teamModelsTeamId = null;
    this._teamModelsStale = false; // 供应商/模型目录变更后标记，返回 Team 详情时强制刷新
    this._teamModelProviderCollapsed = {};
    this.modelStatsPage = 0;
    this.providerStatsPage = 0;
    this.statsTablePageSize = 50;
    this._pendingFetchedModelsRaf = null;
    this._updateInfo = null;
    this._updatePollTimer = null;
    this._adminModelsStickyObserver = null;
    this._adminProvidersStickyObserver = null;
    this._adminTeamsStickyObserver = null;
    this._adminTeamModelsStickyObserver = null;
    this._adminModelsStickyMoreOpen = false;
    this._adminProvidersStickyMoreOpen = false;
    // 供应商编辑器会话：来源、脏状态、校验与关闭保护
    this._providerEditorSource = 'panel';
    this._providerEditorDirty = false;
    this._providerEditorSaving = false;
    this._allowProviderClose = false;
    this._providerEditorErrors = [];
    this._providerDiscardPrompt = false;
    this._providerWizardSource = 'panel';
    this._providerEditorPage = 0;
    this.init();
  }

_uptimeDays = 1;

_uptimeSlotCount = 96;

_uptimeCacheTtlMs = 15 * 60 * 1000;

_SCRIPT_AI_MODEL_STORAGE_KEY = 'crewrouter_admin_script_ai_model';

_keyScriptExamples = {
    oauth2: `// OAuth2 Client Credentials 模式获取 Token
// 适用于：标准 OAuth2 供应商（如 Azure OpenAI、企业 API 网关）
async function(ctx) {
  const resp = await ctx.fetch('https://auth.example.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: 'YOUR_CLIENT_ID',
      client_secret: 'YOUR_CLIENT_SECRET',
      scope: 'api.access'
    })
  });

  if (!resp.ok) {
    throw new Error(t('Token 请求失败: ') + resp.status + ' ' + await resp.text());
  }

  const data = await resp.json();
  // 返回密钥和过期时间（秒）
  return { key: data.access_token, expiresIn: data.expires_in };
}`,

    jwt: `// JWT 签名获取 Bearer Token
// 适用于：需要 JWT 签名认证的供应商
async function(ctx) {
  // --- 你需要填入自己的 JWT 组件 ---
  const header = { alg: 'RS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: 'YOUR_CLIENT_ID',
    sub: 'YOUR_SERVICE_ACCOUNT',
    aud: 'https://auth.example.com',
    iat: now,
    exp: now + 3600
  };

  // 注意：服务端环境无 crypto.subtle，需用第三方库
  // 此处仅为示意，实际请用 jsonwebtoken 等库
  // const jwt = require('jsonwebtoken'); // 如已安装
  // const token = jwt.sign(payload, privateKey, { algorithm: 'RS256' });

  // 简化示例：直接用预生成的长期 JWT 换取短期 Token
  const resp = await ctx.fetch(ctx.baseUrl + '/auth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'jwt', assertion: 'YOUR_JWT_HERE' })
  });

  const data = await resp.json();
  return { key: data.access_token, expiresIn: data.expires_in };
}`,

    login: `// 账密登录获取 Token
// 适用于：通过用户名密码登录获取 API Key 的供应商
async function(ctx) {
  const resp = await ctx.fetch(ctx.baseUrl + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'YOUR_USERNAME',
      password: 'YOUR_PASSWORD'
    })
  });

  if (!resp.ok) {
    throw new Error(t('登录失败: ') + resp.status + ' ' + await resp.text());
  }

  const data = await resp.json();
  // 根据实际响应字段调整
  return {
    key: data.token || data.api_key || data.access_token,
    expiresIn: data.expires_in || data.ttl || 7200
  };
}`,

    custom: `// 自定义 HTTP 请求获取密钥
// 模板：根据实际 API 响应格式调整
async function(ctx) {
  // 第 1 步：发送请求获取密钥
  const resp = await ctx.fetch('https://api.example.com/key/rotate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + ctx.currentKey  // 用旧密钥换新密钥
    },
    body: JSON.stringify({ /* 请求参数 */ })
  });

  // 第 2 步：检查响应状态
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(t('密钥获取失败: HTTP ') + resp.status + ' - ' + errText);
  }

  // 第 3 步：解析响应并返回
  const data = await resp.json();

  // ---- 根据实际响应格式修改以下字段 ----
  return {
    key: data.api_key,           // 密钥字段名
    expiresIn: data.ttl_seconds  // 过期时间（秒），可省略
  };
}`
  };

_multiStatsFiltersLoaded = false;

_multiStatsData = null;

_multiStatsDisclosureInitialized = false;

static GLASS_CHART_TOKENS = {
    '--info': '--lg-accent', '--status-info': '--lg-accent', '--primary': '--lg-accent',
    '--success': '--lg-green', '--status-success': '--lg-green',
    '--warning': '--lg-orange', '--status-warn': '--lg-orange',
    '--danger': '--lg-red', '--destructive': '--lg-red', '--status-danger': '--lg-red',
    '--purple': '--lg-purple', '--pink': '--lg-pink', '--cyan': '--lg-teal', '--muted-foreground': '--lg-gray',
    '--chart-1': '--lg-cyan', '--chart-2': '--lg-purple', '--chart-3': '--lg-green', '--chart-4': '--lg-orange',
    '--chart-5': '--lg-red', '--chart-6': '--lg-teal', '--chart-7': '--lg-pink', '--chart-8': '--lg-mint',
    '--brand-blue': '--lg-indigo'
  };

errorLogPage = 1;

errorLogTotal = 0;

errorLogLimit = 50;

_errorLogCache = [];

usageLogPage = 1;

usageLogTotal = 0;

usageLogLimit = 50;

_providerTags = [];

_providerTagColor = 'var(--info)';

_providerTagDragActive = false;

_providerTagDragId = null;

_adminAuditLogPage = 1;
}

// Domain methods live in public/js/admin/ (loaded by the page before this file).
Object.assign(AdminApp.prototype, window.__CR_ADMIN_PARTS || {});
if (window.CrewFeatures) {
    CrewFeatures.installBridge(AdminApp.prototype, 'adminPrompts', 'team', 'admin');
    CrewFeatures.installBridge(AdminApp.prototype, 'adminAuditLogs', 'team', 'admin');
    CrewFeatures.installBridge(AdminApp.prototype, 'statsTabLogs', 'team', 'admin');
  CrewFeatures.installBridge(AdminApp.prototype, 'statsTabLatency', 'team', 'admin');
}

// 初始化应用（单壳模式下由 shell/app.js 按需实例化）
// 使用 var 而非 let，使全局变量与 window.adminApp 保持同一绑定。
var adminApp;
if (!window.__CR_UNIFIED_SHELL__ || window.__CR_ALLOW_ADMIN_AUTOINIT__) {
  document.addEventListener('DOMContentLoaded', () => {
    adminApp = new AdminApp();
    window.adminApp = adminApp;
  });
}
window.__CR_createAdminApp = function () {
  if (!adminApp) {
    adminApp = new AdminApp();
    window.adminApp = adminApp;
  }
  return adminApp;
};
