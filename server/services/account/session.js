'use strict';

const { createDeviceSnapshot } = require('../../utils/session-device');

// 所有人类登录路径共用的会话结构。余额统一为数字，附加字段只在存在时写入。
const DEFAULT_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function toNumber(value) {
  const numeric = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(numeric) ? numeric : 0;
}

function buildSessionUser(user, extras = {}) {
  const sessionUser = {
    id: user.id,
    username: user.username,
    email: user.email ?? null,
    avatar: user.avatar ?? null,
    isAdmin: user.is_admin === true,
    balance: toNumber(user.balance),
    refund_balance: toNumber(user.refund_balance),
  };
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) sessionUser[key] = value;
  }
  return sessionUser;
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    if (typeof req.session?.regenerate !== 'function') return resolve();
    req.session.regenerate(error => error ? reject(error) : resolve());
  });
}

async function issueSession(req, user, options = {}) {
  const pluginAuth = require('../../utils/plugin-auth');
  const decision = await pluginAuth.applyAuthLogin(req, user, {
    method: options.method || options.extras?.method || 'password',
  });
  if (decision.rejected) {
    throw new pluginAuth.PluginAuthError(decision.status || 403, decision.reason || '登录被插件拒绝', decision.code);
  }
  await regenerateSession(req);
  const sessionUser = buildSessionUser(user, options.extras);
  if (decision.attributes) sessionUser.pluginAttributes = decision.attributes;
  req.session.user = sessionUser;
  req.session.publicDevice = options.publicDevice === true;
  req.session.device = createDeviceSnapshot(req);
  if (options.sessionData && typeof options.sessionData === 'object') {
    Object.assign(req.session, options.sessionData);
  }
  applyCookiePolicy(req, options);
  return req.session.user;
}

function applyCookiePolicy(req, { publicDevice = false, maxAgeMs = DEFAULT_SESSION_MAX_AGE_MS } = {}) {
  if (!req.session?.cookie) return;
  if (publicDevice) {
    // 浏览器会话 Cookie：不写 Max-Age / Expires。服务端仍受 30 天上限约束。
    req.session.cookie.maxAge = null;
    req.session.cookie.expires = null;
  } else {
    req.session.cookie.maxAge = maxAgeMs;
  }
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save(error => error ? reject(error) : resolve());
  });
}

module.exports = {
  DEFAULT_SESSION_MAX_AGE_MS,
  buildSessionUser,
  regenerateSession,
  issueSession,
  applyCookiePolicy,
  saveSession,
};
