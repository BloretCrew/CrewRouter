'use strict';

/**
 * OAuth 客户端注册表（内置 + config.oauth.clients + oauth_clients 表）
 *
 * 设计目标：
 *  - 保持三个内置首方客户端的行为完全不变（公共客户端、无 secret、任意回环路径）；
 *  - 允许管理员在数据库中登记第三方客户端，或在 config.oauth.clients 中声明；
 *  - 公共客户端强制 PKCE、无 secret；机密客户端必须提供 client_secret；
 *  - 回调地址只做精确匹配；原生应用的 loopback 地址允许任意端口。
 */

const { CLI_SCOPES } = require('./oauth-scopes');
const crypto = require('node:crypto');

const BUILTIN_CLIENTS = Object.freeze([
  Object.freeze({
    client_id: 'crewrouter-desktop',
    name: 'CrewRouter Desktop',
    type: 'public',
    first_party: true,
    enabled: true,
    scopes: Object.freeze(['events:report']),
    redirect_uris: Object.freeze([]),
    allow_loopback_any_path: true,
    description: 'CrewRouter 桌面客户端',
    logo_uri: '/icons/oauth-app.svg',
    source: 'builtin',
    editable: false,
    builtin: true,
  }),
  Object.freeze({
    client_id: 'crewrouter-helper',
    name: 'CrewRouter Helper',
    type: 'public',
    first_party: true,
    enabled: true,
    scopes: Object.freeze(['events:report']),
    redirect_uris: Object.freeze([]),
    allow_loopback_any_path: true,
    description: 'CrewRouter 客户端事件上报 Helper',
    logo_uri: '/icons/oauth-app.svg',
    source: 'builtin',
    editable: false,
    builtin: true,
  }),
  Object.freeze({
    client_id: 'crewrouter-cli',
    name: 'CrewRouter CLI',
    type: 'public',
    first_party: true,
    enabled: true,
    scopes: CLI_SCOPES,
    redirect_uris: Object.freeze([]),
    allow_loopback_any_path: true,
    description: 'CrewRouter 命令行客户端',
    logo_uri: '/icons/oauth-cli.svg',
    source: 'builtin',
    editable: false,
    builtin: true,
  }),
  Object.freeze({
    client_id: 'blora-agent',
    name: 'Blora Agent',
    type: 'public',
    first_party: true,
    enabled: true,
    scopes: Object.freeze(['gateway:invoke', 'console:read', 'keys:manage', 'connector:manage', 'shortcuts:manage']),
    redirect_uris: Object.freeze([]),
    allow_loopback_any_path: false,
    description: 'Blora Agent 设备码登录、模型调用、本人模型路由与本机远程连接',
    logo_uri: '/icons/oauth-app.svg',
    source: 'builtin',
    editable: false,
    builtin: true,
  }),
  Object.freeze({
    client_id: 'blora-github-actions',
    name: 'Blora GitHub 工作流配置',
    type: 'public',
    first_party: true,
    enabled: true,
    scopes: Object.freeze(['gateway:invoke', 'github_actions:manage']),
    redirect_uris: Object.freeze([]),
    allow_loopback_any_path: false,
    description: '为 GitHub Actions 工作流绑定模型调用权限与本人 GitHub Actions 仓库',
    logo_uri: '/icons/oauth-app.svg',
    source: 'builtin',
    editable: false,
    builtin: true,
  }),
]);

const BUILTIN_BY_ID = new Map(BUILTIN_CLIENTS.map((client) => [client.client_id, client]));

const SCOPE_DEFINITIONS = Object.freeze({
  'events:report': Object.freeze({ description: '仅向 CrewRouter 上报客户端使用事件', assignable: true }),
  'gateway:invoke': Object.freeze({ description: '通过网关调用模型接口', assignable: true }),
  'console:write': Object.freeze({ description: '修改控制台设置', assignable: false }),
  'keys:manage': Object.freeze({ description: '管理 API Key 并读取密钥', assignable: false }),
  'providers:manage': Object.freeze({ description: '管理供应商和模型并读取供应商凭据', assignable: false }),
  'authorizations:manage': Object.freeze({ description: '查看和撤销账户的应用授权', assignable: false }),
  'admin:manage': Object.freeze({ description: '执行账户角色允许的管理员操作', assignable: false }),
  'console:read': Object.freeze({ description: '读取控制台数据', assignable: true }),
  'connector:manage': Object.freeze({ description: '允许本机 Blora 连接器接入并接受远程运行与审批', assignable: true }),
  'shortcuts:manage': Object.freeze({ description: '创建、修改和运行快捷指令与虚拟模型', assignable: true }),
  'github_actions:manage': Object.freeze({ description: '查看和设置本人的 GitHub Actions 仓库模型绑定（不含密钥明文与管理后台权限）', assignable: true }),
});

const ASSIGNABLE_SCOPES = Object.freeze(
  Object.entries(SCOPE_DEFINITIONS).filter(([, item]) => item.assignable).map(([scope]) => scope)
);

const MAX_REDIRECT_URIS = 20;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_CLIENT_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 500;
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{3,128}$/;
const CUSTOM_SCHEME_RE = /^[a-z][a-z0-9+.-]*:$/;
const FORBIDDEN_SCHEMES = new Set([
  'javascript:', 'data:', 'file:', 'blob:', 'about:', 'chrome:', 'vbscript:',
  'ftp:', 'ws:', 'wss:',
]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const CLIENT_TYPES = new Set(['public', 'confidential']);
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

function isValidPkceChallenge(value) {
  return typeof value === 'string' && PKCE_CHALLENGE_RE.test(value);
}

function isValidPkceVerifier(value) {
  return typeof value === 'string' && PKCE_VERIFIER_RE.test(value);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function timingSafeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function asStringArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeScopes(value, { allowReserved = false } = {}) {
  const list = [...new Set(asStringArray(value).map((item) => String(item || '').trim()).filter(Boolean))];
  if (!list.every((scope) => Object.hasOwn(SCOPE_DEFINITIONS, scope))) return null;
  if (!allowReserved && list.some((scope) => !SCOPE_DEFINITIONS[scope].assignable)) return null;
  return list;
}

function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase());
}

function parseRedirectUri(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH) return null;
  if (value.trim() !== value || /[\u0000- \u007f]/.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) return null;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    // 自定义 scheme 必须带 authority（如 myapp://callback），避免 mailto:/tel:
    // 这类会把授权码塞进邮件或短信的地址。
    if (!CUSTOM_SCHEME_RE.test(url.protocol) || !url.hostname || FORBIDDEN_SCHEMES.has(url.protocol)) return null;
  }
  return url;
}

function redirectUriMatches(registered, requested) {
  if (registered.protocol !== requested.protocol) return false;
  if (registered.hostname !== requested.hostname) return false;
  if (registered.pathname !== requested.pathname) return false;
  if (registered.search !== requested.search) return false;
  // RFC 8252：原生应用的回环地址允许任意端口。
  const loopback = registered.protocol === 'http:' && isLoopbackHostname(registered.hostname);
  if (!loopback && registered.port !== requested.port) return false;
  return true;
}

/**
 * 校验请求中的 redirect_uri：
 *  - 内置客户端：任意 http://127.0.0.1|localhost|[::1]:<port>/<path>
 *  - 注册客户端：严格匹配登记的协议、主机、路径与查询；回环地址忽略端口
 */
function matchRedirectUri(client, value) {
  const requested = parseRedirectUri(value);
  if (!requested) return null;
  // 登记的精确地址优先；allow_loopback_any_path 只作为额外的回环兜底，
  // 不能因为设置了它就让已登记的 HTTPS 回调失效。
  for (const raw of client.redirect_uris || []) {
    const registered = parseRedirectUri(raw);
    if (registered && redirectUriMatches(registered, requested)) return requested.toString();
  }
  if (client.allow_loopback_any_path === true) {
    if (requested.protocol !== 'http:' || !isLoopbackHostname(requested.hostname)) return null;
    return requested.toString();
  }
  return null;
}

function normalizeRedirectUris(value) {
  const list = [...new Set(asStringArray(value).map((item) => String(item || '').trim()).filter(Boolean))];
  if (list.length > MAX_REDIRECT_URIS) return { ok: false, error: `回调地址最多 ${MAX_REDIRECT_URIS} 个` };
  for (const item of list) {
    if (!parseRedirectUri(item)) return { ok: false, error: `回调地址无效：${item.slice(0, 120)}` };
  }
  // 统一使用 URL 规范化后的形式，避免大小写/默认端口差异。
  return { ok: true, value: list.map((item) => parseRedirectUri(item).toString()) };
}

function normalizeScopeRequest(scopeStr, client) {
  const requested = String(scopeStr || '').split(/[\s+]+/).filter(Boolean);
  const list = requested.length > 0 ? [...new Set(requested)] : client.client_id === 'crewrouter-cli' ? ['gateway:invoke'] : [...(client.scopes || [])];
  if (list.length === 0) return null;
  if (!list.every((scope) => (client.scopes || []).includes(scope))) return null;
  return list.join(' ');
}

function normalizeClientRecord(input, { source = 'database', editable = true, builtin = false } = {}) {
  const clientId = String(input.client_id || input.clientId || '').trim();
  if (!CLIENT_ID_RE.test(clientId) || clientId.length > MAX_CLIENT_ID_LENGTH) return null;
  const name = String(input.name || clientId).trim().slice(0, MAX_NAME_LENGTH);
  if (!name) return null;
  const type = CLIENT_TYPES.has(input.type) ? input.type : 'public';
  // 数据库/配置文件里的客户端由管理员或动态注册流程写入，允许包含保留 scope；
  // 可分配的 scope 子集限制只作用于管理后台表单和授权请求。
  const scopes = normalizeScopes(input.scopes, { allowReserved: true });
  if (!scopes) return null;
  const redirectUris = normalizeRedirectUris(input.redirect_uris || input.redirectUris || []);
  if (!redirectUris.ok) return null;
  const secretValue = typeof input.secret === 'string'
    ? input.secret
    : (typeof input.clientSecret === 'string' ? input.clientSecret : '');
  if (type === 'confidential' && source !== 'database') {
    if (!secretValue && !input.secret_hash) return null;
    // 配置文件的明文密钥也必须是高熵值，避免弱口令直接成为客户端凭据。
    if (secretValue && secretValue.length < 32) return null;
  }
  return {
    client_id: clientId,
    name,
    type,
    first_party: input.first_party === true,
    enabled: input.enabled !== false,
    scopes,
    redirect_uris: redirectUris.value,
    allow_loopback_any_path: input.allow_loopback_any_path === true || input.allowLoopbackAnyPath === true,
    secret_hash: input.secret_hash || (secretValue ? sha256Hex(secretValue) : null),
    secret_hint: input.secret_hint || (secretValue ? secretValue.slice(0, 6) : null),
    logo_uri: normalizeLogoUri(input.logo_uri ?? input.logoUri) || null,
    description: String(input.description || '').slice(0, MAX_DESCRIPTION_LENGTH),
    created_at: input.created_at || null,
    updated_at: input.updated_at || null,
    source,
    editable,
    builtin,
  };
}

function normalizeLogoUri(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || value.length > 300) return null;
  return /^\/(?:icons|assets)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:svg|png|webp|gif|jpe?g|ico)$/i.test(value) ? value : null;
}

function normalizeDbRow(row) {
  return normalizeClientRecord({
    client_id: row.client_id,
    name: row.name,
    type: row.client_type,
    first_party: row.first_party === true,
    enabled: row.enabled !== false,
    scopes: row.scopes,
    redirect_uris: row.redirect_uris,
    allow_loopback_any_path: row.allow_loopback_any_path === true,
    secret_hash: row.secret_hash,
    secret_hint: row.secret_hint,
    logo_uri: normalizeLogoUri(row.logo_uri) || null,
    description: row.description,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }, { source: 'database', editable: true, builtin: false });
}

function configClients(config) {
  const raw = config && config.oauth && config.oauth.clients;
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const result = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const client = normalizeClientRecord(item, { source: 'config', editable: false, builtin: false });
    if (!client || seen.has(client.client_id) || BUILTIN_BY_ID.has(client.client_id)) continue;
    seen.add(client.client_id);
    result.push(client);
  }
  return result;
}

function clientFromDbRow(row) {
  return normalizeDbRow(row) || {
    client_id: row.client_id,
    name: row.name || row.client_id,
    type: row.client_type === 'confidential' ? 'confidential' : 'public',
    first_party: row.first_party === true,
    enabled: false,
    scopes: [],
    redirect_uris: [],
    allow_loopback_any_path: row.allow_loopback_any_path === true,
    secret_hash: null,
    secret_hint: null,
    logo_uri: normalizeLogoUri(row.logo_uri) || null,
    description: row.description || '',
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
    source: 'database',
    editable: true,
    builtin: false,
  };
}

// CR-6 回滚开关：关闭后 blora-agent 不再出现在可申请 scope 中（enroll 端点同为 404）。
// 已存在的连接器仍可按设备撤销，不受本开关影响。
function connectorEnrollmentEnabled(config) {
  return !(config && config.oauth && config.oauth.bloraConnectorEnrollment === false);
}

function applyConnectorEnrollmentSwitch(client, config) {
  if (!client || client.client_id !== 'blora-agent' || connectorEnrollmentEnabled(config)) return client;
  return {
    ...client,
    scopes: (client.scopes || []).filter((scope) => scope !== 'connector:manage'),
  };
}

async function resolveClient(pool, config, clientId) {
  if (typeof clientId !== 'string' || !clientId) return null;
  const builtin = BUILTIN_BY_ID.get(clientId);
  if (builtin) return applyConnectorEnrollmentSwitch(builtin, config);
  const configured = configClients(config).find((client) => client.client_id === clientId);
  if (configured) return configured;
  try {
    const result = await pool.query(
      `SELECT client_id, name, first_party, client_type, redirect_uris, scopes,
              allow_loopback_any_path, secret_hash, secret_hint, description, logo_uri, enabled,
              created_at, updated_at
         FROM oauth_clients WHERE client_id = $1 LIMIT 1`,
      [clientId]
    );
    return result.rows[0] ? applyConnectorEnrollmentSwitch(clientFromDbRow(result.rows[0]), config) : null;
  } catch (error) {
    // 旧库或离线测试尚未创建 oauth_clients 时，内置/配置客户端仍然可用。
    if (error && error.code === '42P01') return null;
    throw error;
  }
}

async function listClients(pool, config) {
  const result = new Map();
  for (const client of BUILTIN_CLIENTS) result.set(client.client_id, applyConnectorEnrollmentSwitch(client, config));
  for (const client of configClients(config)) {
    if (!result.has(client.client_id)) result.set(client.client_id, client);
  }
  try {
    const db = await pool.query(
      `SELECT client_id, name, first_party, client_type, redirect_uris, scopes,
              allow_loopback_any_path, secret_hash, secret_hint, description, logo_uri, enabled,
              created_at, updated_at
         FROM oauth_clients ORDER BY created_at ASC, client_id ASC`
    );
    for (const row of db.rows) {
      if (!result.has(row.client_id)) result.set(row.client_id, clientFromDbRow(row));
    }
  } catch (error) {
    if (!error || error.code !== '42P01') throw error;
  }
  return [...result.values()];
}

function parseBasicAuth(req) {
  const header = req && req.headers && req.headers.authorization;
  if (typeof header !== 'string' || !/^Basic\s+/i.test(header)) return null;
  let decoded;
  try { decoded = Buffer.from(header.replace(/^Basic\s+/i, ''), 'base64').toString('utf8'); } catch { return null; }
  const separator = decoded.indexOf(':');
  if (separator < 0) return null;
  const decodeForm = (value) => {
    try { return decodeURIComponent(value.replace(/\+/g, ' ')); } catch { return value; }
  };
  return {
    clientId: decodeForm(decoded.slice(0, separator)),
    clientSecret: decodeForm(decoded.slice(separator + 1)),
  };
}

function clientCredentials(req, body) {
  const basic = parseBasicAuth(req);
  return {
    basic,
    clientId: basic ? basic.clientId : (body && body.client_id),
    clientSecret: basic ? basic.clientSecret : (body && body.client_secret),
  };
}

function authenticateClient(client, req, body) {
  const credentials = clientCredentials(req, body);
  if (credentials.basic && body && body.client_id && body.client_id !== credentials.basic.clientId) return false;
  if (credentials.clientId && credentials.clientId !== client.client_id) return false;
  if (client.type !== 'confidential') return true;
  if (!client.secret_hash || typeof credentials.clientSecret !== 'string' || !credentials.clientSecret) return false;
  return timingSafeEqualHex(client.secret_hash, sha256Hex(credentials.clientSecret));
}

function publicClientView(client) {
  return {
    client_id: client.client_id,
    name: client.name,
    type: client.type,
    first_party: client.first_party === true,
    enabled: client.enabled !== false,
    scopes: [...(client.scopes || [])],
    redirect_uris: [...(client.redirect_uris || [])],
    allow_loopback_any_path: client.allow_loopback_any_path === true,
    description: client.description || '',
    logo_uri: client.logo_uri || null,
    source: client.source,
    editable: client.editable === true,
    builtin: client.builtin === true,
    has_secret: Boolean(client.secret_hash),
    secret_hint: client.secret_hint || null,
  };
}

function adminClientView(client) {
  return {
    ...publicClientView(client),
    created_at: client.created_at || null,
    updated_at: client.updated_at || null,
  };
}

module.exports = {
  BUILTIN_CLIENTS,
  CLI_SCOPES,
  CLIENT_ID_RE,
  SCOPE_DEFINITIONS,
  ASSIGNABLE_SCOPES,
  MAX_REDIRECT_URIS,
  normalizeScopes,
  normalizeLogoUri,
  normalizeRedirectUris,
  normalizeScopeRequest,
  matchRedirectUri,
  parseRedirectUri,
  resolveClient,
  listClients,
  configClients,
  parseBasicAuth,
  clientCredentials,
  authenticateClient,
  publicClientView,
  adminClientView,
  sha256Hex,
  timingSafeEqualHex,
  isValidPkceChallenge,
  isValidPkceVerifier,
};
