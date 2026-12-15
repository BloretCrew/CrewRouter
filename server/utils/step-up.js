'use strict';

const speakeasy = require('speakeasy');
const { pool } = require('../models/database');
const PassKey = require('./PassKey');
const { withLockedPasskeys, listPasskeys } = require('./passkey-store');
const Logger = require('../logger');

const { getWebAuthnConfig, normalizePasskeys } = PassKey;
const { consumeRateLimit, parseTotpSecret } = require('./agent-connector-security');

const SCOPE_CONNECTOR_MANAGE = 'connector.manage';
const SCOPE_CONNECTOR_TERMINAL = 'connector.terminal';
const DEFAULT_SUDO_TTL_MINUTES = 30;
const MIN_SUDO_TTL_MINUTES = 5;
const MAX_SUDO_TTL_MINUTES = 60;

function sudoTtlMs() {
  let minutes = Number(process.env.CR_SUDO_TTL_MINUTES);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    try {
      const config = require('../config-loader');
      minutes = Number(config.security?.sudoTtlMinutes ?? config.sudo?.ttlMinutes);
    } catch (_) { minutes = NaN; }
  }
  if (!Number.isFinite(minutes) || minutes <= 0) minutes = DEFAULT_SUDO_TTL_MINUTES;
  minutes = Math.min(MAX_SUDO_TTL_MINUTES, Math.max(MIN_SUDO_TTL_MINUTES, Math.round(minutes)));
  return minutes * 60_000;
}

function actorType(req) {
  if (req.authActor?.type) return req.authActor.type;
  return req.session?.user ? 'session' : null;
}

function sessionUserId(req) {
  const value = req.session?.user?.id;
  return Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
}

function sessionOwner(req) {
  const owner = req.sessionID || req.session?.id || req.session?.passkeyOwner;
  return typeof owner === 'string' && owner ? owner : null;
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    if (!req.session || typeof req.session.save !== 'function') return resolve();
    req.session.save(error => error ? reject(error) : resolve());
  });
}

function passkeysOf(user) {
  return normalizePasskeys(user?.passkeys).filter(key => key && key.credentialPublicKey);
}

function totpEnabled(user) {
  const secret = parseTotpSecret(user?.totp_secret);
  return user?.two_factor_enabled === true && Boolean(secret?.base32);
}

function describeMethods(user) {
  const passkeys = passkeysOf(user);
  const methods = [];
  if (totpEnabled(user)) methods.push('totp');
  if (passkeys.length) methods.push('passkey');
  const reasons = {};
  if (!totpEnabled(user)) reasons.totp = 'totp_not_configured';
  if (!passkeys.length) reasons.passkey = 'passkey_not_registered';
  return {
    methods,
    totp: { enabled: totpEnabled(user) },
    passkey: { available: passkeys.length > 0, count: passkeys.length },
    reasons,
  };
}

async function loadSecurityUser(userId, db = pool) {
  const result = await db.query(
    `SELECT id, username, two_factor_enabled, totp_secret, passkeys, security_epoch
       FROM users WHERE id = $1`,
    [userId]
  );
  const user = result.rows[0] || null;
  if (user) {
    try {
      const stored = await listPasskeys(db, userId);
      if (stored.length) user.passkeys = stored;
    } catch (error) {
      if (error?.code !== '42P01') throw error;
    }
  }
  return user;
}

function clearSudo(req) {
  if (req.session?.sudo) delete req.session.sudo;
}

function getSudoState(req, user, now = Date.now(), scope) {
  const sudo = req.session?.sudo;
  if (!sudo) return { active: false };
  // Login/management grants cannot authorize a shell, or vice versa.
  if (scope && (scope === SCOPE_CONNECTOR_TERMINAL) !== (sudo.scope === SCOPE_CONNECTOR_TERMINAL)) {
    return { active: false };
  }
  if (!user || Number(sudo.userId) !== Number(user.id)) {
    clearSudo(req);
    return { active: false, reason: 'user_mismatch' };
  }
  if (!Number.isFinite(Number(sudo.expiresAt)) || Number(sudo.expiresAt) <= now) {
    const expiredAt = Number(sudo.expiresAt) || null;
    clearSudo(req);
    return { active: false, reason: 'expired', expiredAt };
  }
  if (Number(sudo.securityEpoch || 0) !== Number(user.security_epoch || 0)) {
    clearSudo(req);
    return { active: false, reason: 'security_changed' };
  }
  return {
    active: true,
    grantedAt: Number(sudo.grantedAt) || null,
    expiresAt: Number(sudo.expiresAt),
    remainingMs: Math.max(0, Number(sudo.expiresAt) - now),
    ttlMs: sudoTtlMs(),
    method: sudo.method || null,
  };
}

function grantSudo(req, user, method, scope) {
  if (!req.session) throw Object.assign(new Error('缺少会话'), { status: 401 });
  const now = Date.now();
  req.session.sudo = {
    userId: Number(user.id),
    ...(scope === SCOPE_CONNECTOR_TERMINAL ? { scope } : {}),
    grantedAt: now,
    expiresAt: now + sudoTtlMs(),
    method,
    securityEpoch: Number(user.security_epoch || 0),
  };
  return getSudoState(req, user, now);
}

async function bumpSecurityEpoch(userId, db = pool) {
  const result = await db.query(
    `UPDATE users SET security_epoch = COALESCE(security_epoch, 0) + 1 WHERE id = $1 RETURNING security_epoch`,
    [userId]
  );
  return result.rows[0]?.security_epoch ?? null;
}

async function verifyTotpFactor(user, code, scope, db = pool) {
  const limit = consumeRateLimit(`step-up:${scope}:${user.id}`, 8, 10 * 60_000);
  if (!limit.allowed) {
    return { ok: false, status: 429, code: 'rate_limited', error: '验证尝试过于频繁，请稍后再试', retryAfterMs: limit.retryAfterMs };
  }
  const secret = parseTotpSecret(user.totp_secret);
  if (!totpEnabled(user)) {
    return { ok: false, status: 403, code: 'totp_setup_required', error: '该账号尚未配置 TOTP，请先启用双重认证或使用通行密钥' };
  }
  const token = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(token)) {
    return { ok: false, status: 400, code: 'totp_required', error: '请输入 6 位验证码' };
  }
  const time = Math.floor(Date.now() / 1000);
  const match = speakeasy.totp.verifyDelta({ secret: secret.base32, encoding: 'base32', token, window: 1, time });
  if (!match) return { ok: false, status: 401, code: 'invalid_totp', error: '验证码错误' };
  const timeStep = Math.floor(time / 30) + match.delta;
  const used = await db.query(
    `INSERT INTO security_totp_usage (user_id, time_step) VALUES ($1, $2)
     ON CONFLICT DO NOTHING RETURNING user_id`,
    [user.id, timeStep]
  );
  if (!used.rowCount) {
    return { ok: false, status: 401, code: 'invalid_totp', error: '验证码已被使用，请等待下一个验证码' };
  }
  return { ok: true, method: 'totp' };
}

async function passkeyOptions(req, user) {
  const keys = passkeysOf(user);
  if (!keys.length) {
    return { ok: false, status: 403, code: 'passkey_not_registered', error: '尚未注册通行密钥' };
  }
  const owner = sessionOwner(req);
  if (!owner) return { ok: false, status: 401, code: 'session_required', error: '请重新获取通行密钥选项' };
  const options = await PassKey.getAuthenticationOptions(keys, { ...getWebAuthnConfig(req), owner });
  return { ok: true, options };
}

async function verifyPasskeyFactor(req, user, passkeyBody, challenge, db = pool) {
  const limit = consumeRateLimit(`passkey-step-up:${user.id}`, 10, 10 * 60_000);
  if (!limit.allowed) {
    return { ok: false, status: 429, code: 'rate_limited', error: '验证尝试过于频繁，请稍后再试', retryAfterMs: limit.retryAfterMs };
  }
  if (!passkeyBody || typeof passkeyBody.id !== 'string' || !passkeyBody.response) {
    return { ok: false, status: 400, code: 'passkey_required', error: '缺少通行密钥响应' };
  }
  if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(challenge)) {
    return { ok: false, status: 400, code: 'passkey_required', error: '缺少通行密钥挑战码' };
  }
  const owner = sessionOwner(req);
  if (!owner) return { ok: false, status: 401, code: 'session_required', error: '请重新获取通行密钥选项' };

  let keys;
  try {
    keys = await listPasskeys(db, user.id);
  } catch (error) {
    if (error?.code !== '42P01') throw error;
  }
  if (!keys?.length) {
    const fresh = await db.query('SELECT passkeys FROM users WHERE id = $1', [user.id]);
    keys = passkeysOf(fresh.rows[0]);
  }
  const key = keys.find(item => item.credentialID === passkeyBody.id);
  if (!key) return { ok: false, status: 401, code: 'invalid_passkey', error: '通行密钥不存在或已失效' };

  let verification;
  try {
    verification = await PassKey.verifyAuthentication(key, passkeyBody, challenge, {
      ...getWebAuthnConfig(req), owner,
    });
  } catch (error) {
    Logger.warn(`[sudo] 通行密钥验证失败 user=${user.id}: ${error.message}`);
    return { ok: false, status: 401, code: 'invalid_passkey', error: '通行密钥验证失败，请重试' };
  }

  await withLockedPasskeys(db, user.id, (_current, stored) => {
    const target = stored.find(item => item.credentialID === key.credentialID);
    if (!target) throw Object.assign(new Error('通行密钥不存在或已失效'), { status: 401 });
    target.counter = verification.newCounter;
  });
  return { ok: true, method: 'passkey' };
}

function audit(req, action, description, details, status = 200) {
  const { logAction } = require('./audit-log');
  const actionName = {
    grant: 'SECURITY_SUDO_GRANT',
    revoke: 'SECURITY_SUDO_REVOKE',
    use: 'SECURITY_SUDO_USE',
  }[action];
  const actionValue = actionName ? require('./audit-log').ACTIONS[actionName] : action;
  logAction({
    userId: req.session?.user?.id || req.authActor?.user?.id || null,
    username: req.session?.user?.username || req.authActor?.user?.username || req.ip,
    isAdmin: !!(req.session?.user?.isAdmin || req.authActor?.user?.isAdmin),
    action: actionValue,
    resourceType: 'security',
    resourceId: null,
    description,
    details,
    ip: req.ip,
    userAgent: req.get?.('user-agent') || null,
    status,
  }).catch(() => {});
}

async function ensureSudo(req, scope, { legacyTotp, db = pool } = {}) {
  if (actorType(req) !== 'session') {
    return { ok: false, status: 403, code: 'sudo_session_required', error: '该操作需要在浏览器会话中完成二次验证' };
  }
  const userId = sessionUserId(req);
  if (!userId) return { ok: false, status: 401, code: 'login_required', error: '请先登录' };
  const user = await loadSecurityUser(userId, db);
  if (!user) return { ok: false, status: 401, code: 'login_required', error: '请先登录' };

  const state = getSudoState(req, user, Date.now(), scope);
  if (state.active) {
    audit(req, 'use', '使用 sudo 授权执行敏感操作', { scope, method: state.method });
    return { ok: true, via: 'sudo', method: state.method, sudo: state };
  }

  if (legacyTotp !== undefined && legacyTotp !== null && legacyTotp !== '') {
    const verified = await verifyTotpFactor(user, legacyTotp, scope, db);
    if (!verified.ok) return verified;
    const granted = grantSudo(req, user, verified.method);
    await saveSession(req);
    audit(req, 'grant', '通过 TOTP 旧接口获得 sudo 授权', { scope, method: verified.method });
    return { ok: true, via: 'totp', method: verified.method, granted: true, sudo: granted };
  }

  return {
    ok: false,
    status: 401,
    code: 'step_up_required',
    error: '需要完成二次验证',
    scope,
    ...describeMethods(user),
    sudo: state,
  };
}

// 供旧版 verifyStepUp 兼容调用：无请求上下文时只验证 TOTP，不授予 sudo。
async function verifyTotpForUser(userId, code, scope) {
  const user = await loadSecurityUser(userId);
  if (!user) return { ok: false, status: 401, code: 'login_required', error: '请先登录' };
  return verifyTotpFactor(user, code, scope);
}

module.exports = {
  SCOPE_CONNECTOR_MANAGE,
  SCOPE_CONNECTOR_TERMINAL,
  sudoTtlMs,
  describeMethods,
  loadSecurityUser,
  getSudoState,
  grantSudo,
  clearSudo,
  saveSession,
  bumpSecurityEpoch,
  verifyTotpFactor,
  verifyTotpForUser,
  passkeyOptions,
  verifyPasskeyFactor,
  ensureSudo,
};
