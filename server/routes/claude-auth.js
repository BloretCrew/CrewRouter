'use strict';

// Team 版 Claude（Sign in with Claude）OIDC 登录：state + nonce + PKCE + 配置哈希，sub 为身份主体。
// access token / refresh token 只在回调内短暂使用，绝不写入数据库或日志。
const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { ACTIONS, logAction } = require('../utils/audit-log');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { getClaudeLoginConfig } = require('../utils/claude-login-config');
const { requireAuth } = require('../middleware/auth');
const { applyEmbeddedSessionCookie } = require('../middleware/session-cookie');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable, evaluateClaudeAccess } = require('../services/account/signup-policy');
const { findBySubject, upsertIdentity } = require('../services/account/identity');
const { provisionAccount } = require('../services/account/provision');
const { validateInvite, consumeInvite, inviteMatches } = require('../services/account/invite');
const { issueSession, saveSession } = require('../services/account/session');
const claudeState = require('../services/account/claude-state');
const claudeOauth = require('../services/account/claude-oauth');

function redirectError(res, code) {
  return res.redirect(`/?error=${encodeURIComponent(code)}`);
}

function redirectBind(res, result) {
  return res.redirect(`/console?settings=security&binding=${encodeURIComponent(result)}`);
}

function sessionUserId(req) {
  const value = req.session?.user?.id;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

async function loadContext() {
  const runtime = process.env.CR_RUNTIME || 'server';
  const edition = await loadPersistedEdition(pool) || config.edition || 'personal';
  const authMode = await require('../utils/auth-mode').getAuthMode();
  const providers = await getAuthProviders(pool);
  const policy = resolveSignupPolicy(providers, 'claude');
  const available = providerAvailable('claude', { edition, runtime, authMode });
  const stored = await getClaudeLoginConfig(pool);
  const runtimeConfig = claudeOauth.claudeConfig({ claude: stored });
  return { runtime, edition, authMode, policy, available, runtimeConfig };
}

function safeUsername(name, sub) {
  const base = String(name || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 50);
  const fallback = `claude_${String(sub).replace(/[^A-Za-z0-9]/g, '').slice(0, 16) || 'user'}`;
  return base.length >= 3 ? base : fallback.slice(0, 50);
}

async function allocateUsername(client, name, sub) {
  const base = safeUsername(name, sub);
  for (let suffix = 0; suffix < 1000; suffix++) {
    const candidate = suffix ? `${base.slice(0, 47)}_cl${suffix}` : base;
    const found = await client.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [candidate]);
    if (!found.rows.length) return candidate;
  }
  throw httpError(500, 'claude_username_unavailable', '无法生成唯一用户名');
}

router.get('/', async (req, res) => {
  try {
    const context = await loadContext();
    if (!context.available) {
      return res.status(403).json({ error: '当前实例不支持 Claude 登录', type: 'auth_method_disabled' });
    }
    if (!context.policy.enabled) {
      return res.status(403).json({ error: 'Claude 登录已关闭', type: 'auth_method_disabled' });
    }
    if (!claudeOauth.configured(context.runtimeConfig)) {
      return res.status(503).json({ error: 'Claude 登录未配置', type: 'claude_not_configured' });
    }
    const pkce = claudeState.createPkce();
    const configurationHash = claudeState.configurationHash(context.runtimeConfig);
    const invite = typeof req.query.invite === 'string' ? req.query.invite : '';
    const publicDevice = req.query.publicDevice === '1' || req.query.public_device === '1';
    const wantsBind = req.query.bind === '1';
    const bindUserId = wantsBind ? sessionUserId(req) : null;
    if (wantsBind && !bindUserId) {
      return res.status(401).json({ error: '请先登录后再绑定 Claude', type: 'session_required' });
    }
    const nonce = claudeState.createNonce();
    const state = claudeState.issueState(req, {
      configurationHash,
      codeVerifier: pkce.verifier,
      nonce,
      invite,
      publicDevice,
      bindUserId,
    });
    const location = claudeOauth.authorizeUrl(context.runtimeConfig, {
      redirectUri: context.runtimeConfig.redirectUri,
      state,
      nonce,
      challenge: pkce.challenge,
    });
    await saveSession(req);
    return res.redirect(location);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
    Logger.error('[Claude 登录] 入口失败:', error.message);
    return res.status(500).json({ error: 'Claude 登录暂时不可用' });
  }
});

router.get('/callback', async (req, res) => {
  let idToken = null;
  const pendingBind = Number(req.session?.claudeLogin?.bindUserId);
  const bindIntent = Number.isSafeInteger(pendingBind) && pendingBind > 0;
  try {
    const context = await loadContext();
    if (!context.available) return bindIntent ? redirectBind(res, 'claude_method_disabled') : redirectError(res, 'claude_method_disabled');
    if (!context.policy.enabled) return bindIntent ? redirectBind(res, 'claude_disabled') : redirectError(res, 'claude_disabled');
    if (!claudeOauth.configured(context.runtimeConfig)) return bindIntent ? redirectBind(res, 'claude_not_configured') : redirectError(res, 'claude_not_configured');

    const configurationHash = claudeState.configurationHash(context.runtimeConfig);
    let consumed;
    try {
      consumed = claudeState.consumeState(req, { configurationHash });
    } catch (error) {
      if (error.code === 'CLAUDE_AUTHORIZATION_ERROR' && !bindIntent) {
        Logger.warn(`[Claude 登录] 授权被拒绝: ${error.oauthError || 'unknown'}`);
        return redirectError(res, error.oauthError === 'access_denied' ? 'claude_access_denied' : 'claude_authorization_failed');
      }
      throw error;
    }
    await saveSession(req);

    idToken = await claudeOauth.exchangeCode(
      context.runtimeConfig,
      consumed.code,
      consumed.codeVerifier
    );
    const claims = await claudeOauth.verifyIdToken(idToken, {
      clientId: context.runtimeConfig.clientId,
      nonce: consumed.nonce,
    });

    const subject = String(claims.sub);
    const email = claims.email;
    const emailVerified = claims.emailVerified === true;
    const displayName = String(claims.name || `Claude ${subject.slice(0, 12)}`).slice(0, 255);
    const identity = {
      provider: 'claude',
      subject,
      tenant: null,
      appId: context.runtimeConfig.clientId,
      providerEmail: email,
      displayName,
      avatar: null,
      metadata: {
        email_verified: emailVerified,
        name: claims.name || null,
      },
    };

    if (consumed.bindUserId) {
      if (sessionUserId(req) !== consumed.bindUserId) {
        throw httpError(403, 'claude_bind_session_expired', '登录会话已失效，请重新发起绑定');
      }
      if (context.policy.requireVerifiedEmail && (!email || !emailVerified)) {
        throw httpError(403, 'claude_email_unverified', 'Claude 未返回已验证的邮箱');
      }
      const client = await pool.connect();
      let user;
      try {
        await client.query('BEGIN');
        const found = await client.query(
          'SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
          [consumed.bindUserId]
        );
        if (!found.rows.length) throw httpError(403, 'claude_account_disabled', '当前账号不可用');
        user = found.rows[0];
        try {
          await upsertIdentity(client, { ...identity, userId: user.id }, { touchLogin: false });
        } catch (error) {
          if (error.code === 'identity_conflict') {
            throw httpError(409, 'claude_identity_conflict', '该 Claude 账号已绑定其他账号');
          }
          if (error.code === 'provider_already_bound') {
            throw httpError(409, 'claude_provider_already_bound', '当前账号已绑定其他 Claude 账号');
          }
          throw error;
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }

      logAction({
        userId: user.id,
        username: user.username,
        isAdmin: user.is_admin === true,
        action: ACTIONS.AUTH_BIND_CLAUDE,
        resourceType: 'user',
        resourceId: String(user.id),
        description: '在设置中绑定 Claude 账号',
        details: { method: 'claude', provider: 'claude', claudeSub: subject },
        ip: req.ip,
        userAgent: req.get?.('user-agent') || null,
        status: 200,
      });
      Logger.info(`[Claude 绑定] 绑定成功: ${user.username} (id=${user.id})`);
      return redirectBind(res, 'claude_bound');
    }

    const client = await pool.connect();
    let user = null;
    let created = false;
    try {
      await client.query('BEGIN');
      const existingIdentity = await findBySubject(client, 'claude', subject);
      if (existingIdentity) {
        const found = await client.query('SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [existingIdentity.user_id]);
        user = found.rows[0] || null;
        if (!user) throw httpError(403, 'claude_account_disabled', '该 Claude 身份所属账号已停用');
        await upsertIdentity(client, { ...identity, userId: user.id }, { touchLogin: true });
      } else {
        if (context.policy.requireVerifiedEmail && (!email || !emailVerified)) {
          throw httpError(403, 'claude_email_unverified', 'Claude 未返回已验证的邮箱');
        }
        if (email) {
          const byEmail = await client.query(
            'SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1',
            [email]
          );
          if (byEmail.rows.length) {
            throw httpError(409, 'claude_link_required', '该邮箱已存在本地账号，请先用密码登录并完成绑定');
          }
        }

        let inviteRow = null;
        if (context.policy.effectiveSignup === 'invite') {
          inviteRow = await validateInvite(consumed.invite, client);
          if (!inviteRow || !inviteMatches(inviteRow, { provider: 'claude', email })) {
            throw httpError(403, 'claude_invite_required', 'Claude 开户需要有效邀请');
          }
        }
        const access = evaluateClaudeAccess(context.policy, { hasInvite: Boolean(inviteRow) });
        if (!access.allowedNewAccount) {
          throw httpError(403, `claude_${access.reason}`, '该 Claude 账号不允许创建新账号');
        }

        const username = await allocateUsername(client, claims.name, subject);
        const provisioned = await provisionAccount(client, {
          provider: 'claude',
          username,
          email,
          emailVerified: true,
          avatar: null,
          identity: { ...identity, userId: undefined },
          invite: inviteRow,
          role: inviteRow?.role || 'member',
        });
        user = provisioned.user;
        created = true;
        if (inviteRow) {
          const consumedInvite = await consumeInvite(inviteRow, user.id, client);
          if (!consumedInvite) throw httpError(409, 'claude_invite_exhausted', '邀请已被使用');
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    const needsPasswordSetup = context.policy.forcePasswordSetup && !user.password_hash;
    await issueSession(req, user, {
      publicDevice: consumed.publicDevice,
      extras: {
        method: 'claude',
        claudeSub: subject,
        claudeName: claims.name || null,
        needsPasswordSetup,
      },
    });
    applyEmbeddedSessionCookie(req);
    await saveSession(req);
    Logger.info(`[Claude 登录] ${created ? '开户' : '登录'}成功: ${user.username}`);
    logAction({
      userId: user.id,
      username: user.username,
      isAdmin: user.is_admin === true,
      action: ACTIONS.AUTH_LOGIN,
      resourceType: 'auth',
      description: created ? '通过 Claude 登录创建账号' : '通过 Claude 登录',
      details: { method: 'claude', provider: 'claude', created },
      ip: req.ip,
      userAgent: req.get?.('user-agent') || null,
      status: 200,
    });
    return res.redirect(needsPasswordSetup ? '/set-password' : '/console');
  } catch (error) {
    if (bindIntent) {
      const code = error.code === 'CLAUDE_STATE_INVALID'
        ? 'claude_state_invalid'
        : (error.code === 'CLAUDE_AUTHORIZATION_ERROR' ? 'claude_authorization_failed' : (error.code || 'claude_bind_failed'));
      Logger.warn(`[Claude 绑定] 拒绝: code=${code}`);
      return redirectBind(res, code);
    }
    if (error.code === 'CLAUDE_STATE_INVALID') return redirectError(res, 'claude_state_invalid');
    if (error.code === 'CLAUDE_AUTHORIZATION_ERROR') return redirectError(res, 'claude_authorization_failed');
    if (error.status) {
      Logger.warn(`[Claude 登录] 拒绝: code=${error.code || 'unknown'}`);
      return redirectError(res, error.code || 'claude_login_failed');
    }
    Logger.error('[Claude 登录] 回调失败:', error.message);
    return redirectError(res, 'claude_login_failed');
  } finally {
    idToken = null;
  }
});

router.get('/status', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser?.id || req.session?.user?.id;
    const own = await require('../services/account/identity').findByUser(pool, userId, 'claude');
    res.json({
      bound: Boolean(own),
      claudeSub: own?.subject || null,
      email: own?.provider_email || null,
      name: own?.metadata?.name || own?.display_name || null,
    });
  } catch (error) {
    Logger.error('[Claude 状态] 查询失败:', error.message);
    res.status(500).json({ error: '读取 Claude 绑定状态失败' });
  }
});

router.post('/unbind', requireAuth, async (req, res) => {
  const userId = req.authUser?.id || req.session?.user?.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query(
      "DELETE FROM user_identities WHERE user_id = $1 AND provider = 'claude' RETURNING id",
      [userId]
    );
    if (!removed.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '当前账号未绑定 Claude' });
    }
    const userRow = await client.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const others = await client.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1', [userId]);
    const hasPassword = Boolean(userRow.rows[0]?.password_hash);
    if (!hasPassword && others.rows[0].n === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '不能解绑最后一个登录方式', code: 'last_auth_method' });
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[Claude 解绑] 失败:', error.message);
    res.status(500).json({ error: '解绑 Claude 失败' });
  } finally {
    client.release();
  }
});

module.exports = router;
