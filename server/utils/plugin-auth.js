'use strict';

// 登录/会话扩展：auth:login（会话签发前，可拒绝或附加只读属性）、auth:session（受保护请求鉴权后，可拒绝或附加属性）
// 以及插件声明的登录方式元数据（供 /auth/status 展示）。所有钩子异常 fail-open，拒绝必须显式返回 reject:true。

const Logger = require('../logger');
const hooks = require('../plugins/hooks');

const providers = new Map();
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const MAX_PROVIDERS_PER_PLUGIN = 10;

class PluginAuthError extends Error {
  constructor(status, message, code = 'plugin_auth_blocked') {
    super(message);
    this.status = status;
    this.code = code;
    this.pluginAuth = true;
    this.type = 'permission_error';
  }
}

function registerProvider(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerAuthProvider 需要插件 ID');
  const name = String(definition.name || '').trim().toLowerCase();
  if (!NAME_PATTERN.test(name)) throw new Error(`登录方式名称无效: ${definition.name || ''}`);
  if (providers.has(name)) throw new Error(`登录方式 ${name} 已被注册`);
  let count = 0;
  for (const item of providers.values()) if (item.pluginId === pluginId) count++;
  if (count >= MAX_PROVIDERS_PER_PLUGIN) throw new Error(`每个插件最多注册 ${MAX_PROVIDERS_PER_PLUGIN} 个登录方式`);
  const entry = {
    pluginId,
    name,
    label: String(definition.label || name).slice(0, 100),
    type: ['oauth', 'sso', 'custom'].includes(definition.type) ? definition.type : 'custom',
    loginUrl: definition.loginUrl ? String(definition.loginUrl).slice(0, 500) : null,
    description: String(definition.description || '').slice(0, 300),
  };
  providers.set(name, entry);
  Logger.info(`[plugins] ${pluginId} 注册了登录方式 ${name}`);
  return { name: entry.name, label: entry.label, type: entry.type, loginUrl: entry.loginUrl };
}

function listProviders() {
  return [...providers.values()].map(({ pluginId, name, label, type, loginUrl, description }) => ({
    pluginId, name, label, type, loginUrl, description,
  }));
}

function unregisterPlugin(pluginId) {
  let removed = 0;
  for (const [name, entry] of providers.entries()) {
    if (entry.pluginId === pluginId) { providers.delete(name); removed++; }
  }
  return removed;
}
function reset() { providers.clear(); }

function sanitizeAttributes(attrs) {
  const out = {};
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return out;
  for (const [key, value] of Object.entries(attrs)) {
    if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(key)) continue;
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      out[key] = typeof value === 'string' ? value.slice(0, 512) : value;
    }
  }
  return out;
}

async function applyAuthLogin(req, user, meta = {}) {
  if (!hooks.hasSubscribers('auth:login')) return { rejected: false, attributes: null };
  const payload = {
    reject: false,
    status: 403,
    reason: '',
    code: 'plugin_auth_blocked',
    attributes: {},
  };
  try {
    const out = await hooks.apply('auth:login', payload, {
      userId: user?.id ?? null,
      username: user?.username || null,
      isAdmin: user?.is_admin === true || user?.isAdmin === true,
      method: meta.method || 'password',
      ip: req?.ip || null,
      userAgent: req?.headers?.['user-agent'] || null,
    });
    if (out?.reject === true) {
      const status = Number.isInteger(out.status) && out.status >= 400 && out.status <= 599 ? out.status : 403;
      return { rejected: true, status, reason: String(out.reason || '登录被插件拒绝').slice(0, 500), code: String(out.code || 'plugin_auth_blocked').slice(0, 64) };
    }
    const attrs = sanitizeAttributes(out?.attributes);
    return { rejected: false, attributes: Object.keys(attrs).length ? attrs : null };
  } catch (error) {
    Logger.warn(`[plugin-auth] auth:login 钩子异常: ${error.message}`);
    return { rejected: false, attributes: null };
  }
}

async function applyAuthSession(req, user) {
  if (!hooks.hasSubscribers('auth:session')) return { rejected: false, attributes: null };
  if (!user) return { rejected: false, attributes: null };
  try {
    const out = await hooks.apply('auth:session', {
      reject: false,
      status: 403,
      reason: '',
      code: 'plugin_session_blocked',
      attributes: {},
    }, {
      userId: user.id ?? null,
      username: user.username || null,
      isAdmin: user.isAdmin === true || user.is_admin === true,
      path: String(req?.path || '').slice(0, 200),
      method: req?.method || null,
      ip: req?.ip || null,
    });
    if (out?.reject === true) {
      const status = Number.isInteger(out.status) && out.status >= 400 && out.status <= 599 ? out.status : 403;
      return { rejected: true, status, reason: String(out.reason || '会话被插件拒绝').slice(0, 500), code: String(out.code || 'plugin_session_blocked').slice(0, 64) };
    }
    const attrs = sanitizeAttributes(out?.attributes);
    return { rejected: false, attributes: Object.keys(attrs).length ? attrs : null };
  } catch (error) {
    Logger.warn(`[plugin-auth] auth:session 钩子异常: ${error.message}`);
    return { rejected: false, attributes: null };
  }
}

module.exports = {
  PluginAuthError,
  registerProvider,
  listProviders,
  unregisterPlugin,
  reset,
  applyAuthLogin,
  applyAuthSession,
  sanitizeAttributes,
};
