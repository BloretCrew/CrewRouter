'use strict';

// 外部登录回调的账号处理：身份绑定、邀请与开户、会话签发及审计。
const { ACTIONS, logAction } = require('../../utils/audit-log');
const { evaluateFederatedAccess } = require('./signup-policy');
const { findBySubject, findByUser, upsertIdentity } = require('./identity');
const { provisionAccount } = require('./provision');
const { validateInvite, consumeInvite, inviteMatches } = require('./invite');
const { issueSession, saveSession } = require('./session');
const { applyEmbeddedSessionCookie } = require('../../middleware/session-cookie');
const Logger = require('../../logger');

const LABELS = {
  google: 'Google', apple: 'Apple', x: 'X', openai: 'ChatGPT', linuxdo: 'LinuxDo',
  discord: 'Discord', microsoft: 'Microsoft', github: 'GitHub', qq: 'QQ', wechat: '微信', dingtalk: '钉钉',
};
const SHARED_CALLBACK_ERRORS = new Set(['oauth_request_failed', 'oauth_jwks_invalid']);
const CALLBACK_ERRORS = {
  google: new Set([
    'google_token_failed', 'google_id_token_invalid', 'google_email_unverified',
    'google_link_required', 'google_invite_required', 'google_invite_exhausted',
    'google_closed', 'google_account_disabled', 'google_identity_conflict',
    'google_provider_already_bound', 'google_username_unavailable',
  ]),
  apple: new Set([
    'apple_token_failed', 'apple_id_token_invalid', 'apple_redirect_invalid',
    'apple_email_unverified', 'apple_link_required', 'apple_invite_required',
    'apple_invite_exhausted', 'apple_closed', 'apple_account_disabled',
    'apple_identity_conflict', 'apple_provider_already_bound', 'apple_username_unavailable',
  ]),
  x: new Set([
    'x_token_failed', 'x_userinfo_failed', 'x_invite_required',
    'x_invite_exhausted', 'x_closed', 'x_account_disabled',
    'x_identity_conflict', 'x_provider_already_bound', 'x_username_unavailable',
  ]),
  openai: new Set([
    'openai_token_failed', 'openai_id_token_invalid', 'openai_discovery_invalid',
    'openai_email_unverified', 'openai_link_required', 'openai_invite_required',
    'openai_invite_exhausted', 'openai_closed', 'openai_account_disabled',
    'openai_identity_conflict', 'openai_provider_already_bound', 'openai_username_unavailable',
  ]),
  linuxdo: new Set([
    'linuxdo_token_failed', 'linuxdo_id_token_invalid', 'linuxdo_discovery_invalid',
    'linuxdo_invite_required', 'linuxdo_invite_exhausted', 'linuxdo_closed',
    'linuxdo_account_disabled', 'linuxdo_identity_conflict',
    'linuxdo_provider_already_bound', 'linuxdo_username_unavailable',
  ]),
  discord: new Set([
    'discord_token_failed', 'discord_userinfo_failed', 'discord_email_unverified',
    'discord_link_required', 'discord_invite_required', 'discord_invite_exhausted',
    'discord_closed', 'discord_account_disabled', 'discord_identity_conflict',
    'discord_provider_already_bound', 'discord_username_unavailable',
  ]),
  microsoft: new Set([
    'microsoft_token_failed', 'microsoft_userinfo_failed', 'microsoft_email_unverified',
    'microsoft_link_required', 'microsoft_invite_required', 'microsoft_invite_exhausted',
    'microsoft_closed', 'microsoft_account_disabled', 'microsoft_identity_conflict',
    'microsoft_provider_already_bound', 'microsoft_username_unavailable',
  ]),
  qq: new Set([
    'qq_token_failed', 'qq_openid_failed', 'qq_userinfo_failed', 'qq_email_unverified',
    'qq_link_required', 'qq_invite_required', 'qq_invite_exhausted',
    'qq_closed', 'qq_account_disabled', 'qq_identity_conflict',
    'qq_provider_already_bound', 'qq_username_unavailable',
  ]),
  wechat: new Set([
    'wechat_token_failed', 'wechat_userinfo_failed', 'wechat_email_unverified',
    'wechat_link_required', 'wechat_invite_required', 'wechat_invite_exhausted',
    'wechat_closed', 'wechat_account_disabled', 'wechat_identity_conflict',
    'wechat_provider_already_bound', 'wechat_username_unavailable',
  ]),
  dingtalk: new Set([
    'dingtalk_token_failed', 'dingtalk_userinfo_failed', 'dingtalk_email_unverified',
    'dingtalk_link_required', 'dingtalk_invite_required', 'dingtalk_invite_exhausted',
    'dingtalk_closed', 'dingtalk_account_disabled', 'dingtalk_identity_conflict',
    'dingtalk_provider_already_bound', 'dingtalk_username_unavailable',
  ]),
};
const BIND_CALLBACK_ERRORS = new Set([
  'apple_redirect_invalid', 'openai_discovery_invalid', 'linuxdo_discovery_invalid',
  'oauth_request_failed', 'oauth_jwks_invalid',
]);
const GITHUB_BIND_ERRORS = new Set([
  'github_email_unverified', 'github_account_disabled', 'github_identity_conflict',
  'github_provider_already_bound', 'github_bind_session_expired',
  'github_method_disabled', 'github_disabled', 'github_not_configured',
  'github_state_invalid', 'github_authorization_failed',
  'github_userinfo_failed', 'github_token_failed', 'github_request_failed',
]);

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function providerLabel(provider) { return LABELS[provider] || provider; }

function callbackErrorCode(provider, error, { bind = false } = {}) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === `${provider.toUpperCase()}_STATE_INVALID`) return `${provider}_state_invalid`;
  if (provider === 'github' && code === 'GITHUB_STATE_INVALID') return 'github_state_invalid';
  if (code === `${provider.toUpperCase()}_AUTHORIZATION_ERROR`) return `${provider}_authorization_failed`;
  if (bind) {
    if (SHARED_CALLBACK_ERRORS.has(code) || BIND_CALLBACK_ERRORS.has(code)) return code;
    if (provider === 'github' && GITHUB_BIND_ERRORS.has(code)) return code;
    if (code === `${provider}_bind_session_expired`
        || (provider !== 'x' && code === `${provider}_email_unverified`)
        || code === `${provider}_account_disabled` || code === `${provider}_identity_conflict`
        || code === `${provider}_provider_already_bound`) return code;
    return null;
  }
  if (SHARED_CALLBACK_ERRORS.has(code) || CALLBACK_ERRORS[provider]?.has(code)) return code;
  return null;
}

function entryErrorCode(provider, error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === `${provider}_not_configured` || code === `${provider}_redirect_invalid`
      || code === 'oauth_request_failed' || code === 'oauth_jwks_invalid') return code;
  if ((provider === 'openai' || provider === 'linuxdo') && code === `${provider}_discovery_invalid`) return code;
  return null;
}

function sessionUserId(req) {
  const value = req.session?.user?.id;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function safeUsername(provider, name, subject) {
  const base = String(name || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 50);
  const prefix = provider === 'google' ? 'gg'
    : provider === 'apple' ? 'ap'
      : provider === 'x' ? 'x'
        : provider === 'linuxdo' ? 'ld'
          : provider === 'discord' ? 'dc'
            : provider === 'microsoft' ? 'ms'
              : provider === 'qq' ? 'qq'
                : provider === 'wechat' ? 'wx'
                  : provider === 'dingtalk' ? 'dt'
                    : provider === 'github' ? 'gh' : 'oa';
  const fallback = `${prefix}_${String(subject).replace(/[^A-Za-z0-9]/g, '').slice(0, 16) || 'user'}`;
  return base.length >= 3 ? base : fallback.slice(0, 50);
}

async function allocateUsername(client, provider, name, subject) {
  const base = safeUsername(provider, name, subject);
  const suffixTag = provider === 'google' ? 'gg'
    : provider === 'apple' ? 'ap'
      : provider === 'x' ? 'x'
        : provider === 'linuxdo' ? 'ld'
          : provider === 'discord' ? 'dc'
            : provider === 'microsoft' ? 'ms'
              : provider === 'qq' ? 'qq'
                : provider === 'wechat' ? 'wx'
                  : provider === 'dingtalk' ? 'dt'
                    : provider === 'github' ? 'gh' : 'oa';
  for (let suffix = 0; suffix < 1000; suffix++) {
    const candidate = suffix ? `${base.slice(0, 47)}_${suffixTag}${suffix}` : base;
    const found = await client.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [candidate]);
    if (!found.rows.length) return candidate;
  }
  throw httpError(500, `${provider}_username_unavailable`, '无法生成唯一用户名');
}

function redirectError(res, code) { return res.redirect(`/?error=${encodeURIComponent(code)}`); }
function redirectBind(res, result) { return res.redirect(`/console?settings=security&binding=${encodeURIComponent(result)}`); }

function bindIntent(req, provider) {
  return Boolean(req.session?.[`${provider}Login`]?.bindUserId);
}

function auditBind(req, user, provider, subject) {
  const action = ACTIONS[`AUTH_BIND_${provider.toUpperCase()}`] || ACTIONS.AUTH_LOGIN;
  logAction({
    userId: user.id,
    username: user.username,
    isAdmin: user.is_admin === true,
    action,
    resourceType: 'user',
    resourceId: String(user.id),
    description: `在设置中绑定 ${providerLabel(provider)} 账号`,
    details: { method: provider, provider, subject },
    ip: req.ip,
    userAgent: req.get?.('user-agent') || null,
    status: 200,
  });
}

async function bindIdentity(pool, req, provider, consumed, identity, policy, email, emailVerified) {
  if (sessionUserId(req) === null || sessionUserId(req) !== consumed.bindUserId) {
    throw httpError(403, `${provider}_bind_session_expired`, '登录会话已失效，请重新发起绑定');
  }
  if (policy.requireVerifiedEmail && (!email || !emailVerified)) {
    throw httpError(403, `${provider}_email_unverified`, `${providerLabel(provider)} 未返回已验证的邮箱`);
  }
  const client = await pool.connect();
  let user;
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [consumed.bindUserId]);
    if (!found.rows.length) throw httpError(403, `${provider}_account_disabled`, '当前账号不可用');
    user = found.rows[0];
    try {
      await upsertIdentity(client, { ...identity, userId: user.id }, { touchLogin: false });
    } catch (error) {
      if (error.code === 'identity_conflict') throw httpError(409, `${provider}_identity_conflict`, `该 ${providerLabel(provider)} 账号已绑定其他账号`);
      if (error.code === 'provider_already_bound') throw httpError(409, `${provider}_provider_already_bound`, `当前账号已绑定其他 ${providerLabel(provider)} 账号`);
      throw error;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  auditBind(req, user, provider, identity.subject);
  Logger.info(`[${providerLabel(provider)} 绑定] 绑定成功: ${user.username} (id=${user.id})`);
  return { user, created: false, bound: true };
}

async function completeLogin(pool, req, res, {
  provider, policy, consumed, identity, email, emailVerified, avatar,
}) {
  if (consumed.bindUserId) {
    const bound = await bindIdentity(pool, req, provider, consumed, identity, policy, email, emailVerified);
    return redirectBind(res, `${provider}_bound`);
  }
  const client = await pool.connect();
  let user = null;
  let created = false;
  try {
    await client.query('BEGIN');
    const existingIdentity = await findBySubject(client, provider, identity.subject);
    if (existingIdentity) {
      const found = await client.query('SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [existingIdentity.user_id]);
      user = found.rows[0] || null;
      if (!user) throw httpError(403, `${provider}_account_disabled`, `该 ${providerLabel(provider)} 身份所属账号已停用`);
      await upsertIdentity(client, { ...identity, userId: user.id }, { touchLogin: true });
    } else {
      if (policy.requireVerifiedEmail && (!email || !emailVerified)) {
        throw httpError(403, `${provider}_email_unverified`, `${providerLabel(provider)} 未返回已验证的邮箱`);
      }
      if (email && policy.emailCollision !== 'allow') {
        const byEmail = await client.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1', [email]);
        if (byEmail.rows.length) {
          throw httpError(409, `${provider}_link_required`, '该邮箱已存在本地账号，请先用密码登录并完成绑定');
        }
      }
      let inviteRow = null;
      if (policy.effectiveSignup === 'invite') {
        inviteRow = await validateInvite(consumed.invite, client);
        if (!inviteRow || !inviteMatches(inviteRow, { provider, email })) {
          throw httpError(403, `${provider}_invite_required`, `${providerLabel(provider)} 开户需要有效邀请`);
        }
      }
      const access = evaluateFederatedAccess(policy, { hasInvite: Boolean(inviteRow) });
      if (!access.allowedNewAccount) {
        throw httpError(403, `${provider}_${access.reason}`, `当前未开放 ${providerLabel(provider)} 开户`);
      }
      const username = await allocateUsername(client, provider, identity.displayName, identity.subject);
      const provisioned = await provisionAccount(client, {
        provider,
        username,
        email,
        emailVerified: Boolean(email && emailVerified),
        avatar,
        identity: { ...identity, userId: undefined },
        invite: inviteRow,
        role: inviteRow?.role || 'member',
      });
      user = provisioned.user;
      created = true;
      if (inviteRow) {
        const consumedInvite = await consumeInvite(inviteRow, user.id, client);
        if (!consumedInvite) throw httpError(409, `${provider}_invite_exhausted`, '邀请已被使用');
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const needsPasswordSetup = policy.forcePasswordSetup && !user.password_hash;
  await issueSession(req, user, {
    publicDevice: consumed.publicDevice,
    extras: {
      method: provider,
      [`${provider}Sub`]: identity.subject,
      [`${provider}Name`]: identity.displayName,
      needsPasswordSetup,
    },
  });
  applyEmbeddedSessionCookie(req);
  await saveSession(req);
  Logger.info(`[${providerLabel(provider)} 登录] ${created ? '开户' : '登录'}成功: ${user.username}`);
  logAction({
    userId: user.id,
    username: user.username,
    isAdmin: user.is_admin === true,
    action: ACTIONS.AUTH_LOGIN,
    resourceType: 'auth',
    description: created ? `通过 ${providerLabel(provider)} 登录创建账号` : `通过 ${providerLabel(provider)} 登录`,
    details: { method: provider, provider, created },
    ip: req.ip,
    userAgent: req.get?.('user-agent') || null,
    status: 200,
  });
  return res.redirect(needsPasswordSetup ? '/set-password' : '/console');
}

module.exports = {
  LABELS, providerLabel, sessionUserId, bindIntent, redirectError, redirectBind,
  callbackErrorCode, entryErrorCode, completeLogin, findByUser, httpError,
};
