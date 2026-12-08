'use strict';

// Team 版 GitHub OAuth 登录：服务端 state + 配置哈希 + PKCE，数字 ID 为身份主体。
// access token 只在回调内短暂使用，绝不写入数据库或日志。
const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { ACTIONS, logAction } = require('../utils/audit-log');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { getGithubLoginConfig } = require('../utils/github-login-config');
const { requireAuth } = require('../middleware/auth');
const { applyEmbeddedSessionCookie } = require('../middleware/session-cookie');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable, evaluateGithubAccess } = require('../services/account/signup-policy');
const { findBySubject, upsertIdentity } = require('../services/account/identity');
const { provisionAccount } = require('../services/account/provision');
const { validateInvite, consumeInvite, inviteMatches } = require('../services/account/invite');
const { issueSession, saveSession } = require('../services/account/session');
const githubState = require('../services/account/github-state');
const githubOauth = require('../services/account/github-oauth');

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
  const policy = resolveSignupPolicy(providers, 'github');
  const available = providerAvailable('github', { edition, runtime, authMode });
  const stored = await getGithubLoginConfig(pool);
  const runtimeConfig = githubOauth.githubConfig({ github: stored }, policy);
  return { runtime, edition, authMode, policy, available, runtimeConfig };
}

function assertGithubHost(runtimeConfig) {
  for (const url of [runtimeConfig.baseUrl, runtimeConfig.apiBaseUrl]) {
    let host;
    try { host = new URL(url).host; } catch { host = null; }
    if (host !== 'github.com' && host !== 'api.github.com') {
      throw httpError(400, 'github_host_unsupported', '本期仅支持 github.com');
    }
  }
}

function safeUsername(login, id) {
  const base = String(login || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 50);
  return base.length >= 3 ? base : `gh_${id}`;
}

async function allocateUsername(client, login, id) {
  const base = safeUsername(login, id);
  for (let suffix = 0; suffix < 1000; suffix++) {
    const candidate = suffix ? `${base.slice(0, 50)}_gh${suffix}` : base;
    const found = await client.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [candidate]);
    if (!found.rows.length) return candidate;
  }
  throw httpError(500, 'github_username_unavailable', '无法生成唯一用户名');
}

router.get('/', async (req, res) => {
  try {
    const context = await loadContext();
    if (!context.available) {
      return res.status(403).json({ error: '当前实例不支持 GitHub 登录', type: 'auth_method_disabled' });
    }
    if (!context.policy.enabled) {
      return res.status(403).json({ error: 'GitHub 登录已关闭', type: 'auth_method_disabled' });
    }
    if (!githubOauth.configured(context.runtimeConfig)) {
      return res.status(503).json({ error: 'GitHub 登录未配置', type: 'github_not_configured' });
    }
    assertGithubHost(context.runtimeConfig);

    const pkce = githubState.createPkce();
    const configurationHash = githubState.configurationHash({
      ...context.runtimeConfig,
      allowedOrganizations: context.policy.allowedOrganizations,
    });
    const invite = typeof req.query.invite === 'string' ? req.query.invite : '';
    const publicDevice = req.query.publicDevice === '1' || req.query.public_device === '1';
    const wantsBind = req.query.bind === '1';
    const bindUserId = wantsBind ? sessionUserId(req) : null;
    if (wantsBind && !bindUserId) {
      return res.status(401).json({ error: '请先登录后再绑定 GitHub', type: 'session_required' });
    }
    const state = githubState.issueState(req, {
      configurationHash,
      codeVerifier: pkce.verifier,
      invite,
      publicDevice,
      bindUserId,
    });
    const location = githubOauth.authorizeUrl(context.runtimeConfig, {
      redirectUri: context.runtimeConfig.redirectUri,
      state,
      challenge: pkce.challenge,
      scopes: githubOauth.scopesFor(context.policy.allowedOrganizations),
    });
    await saveSession(req);
    return res.redirect(location);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
    Logger.error('[GitHub 登录] 入口失败:', error.message);
    return res.status(500).json({ error: 'GitHub 登录暂时不可用' });
  }
});

router.get('/callback', async (req, res) => {
  let accessToken = null;
  const pendingBind = Number(req.session?.githubLogin?.bindUserId);
  const bindIntent = Number.isSafeInteger(pendingBind) && pendingBind > 0;
  try {
    const context = await loadContext();
    if (!context.available) return bindIntent ? redirectBind(res, 'github_method_disabled') : redirectError(res, 'github_method_disabled');
    if (!context.policy.enabled) return bindIntent ? redirectBind(res, 'github_disabled') : redirectError(res, 'github_disabled');
    if (!githubOauth.configured(context.runtimeConfig)) return bindIntent ? redirectBind(res, 'github_not_configured') : redirectError(res, 'github_not_configured');
    assertGithubHost(context.runtimeConfig);

    const configurationHash = githubState.configurationHash({
      ...context.runtimeConfig,
      allowedOrganizations: context.policy.allowedOrganizations,
    });
    const consumed = githubState.consumeState(req, { configurationHash });
    await saveSession(req);

    accessToken = await githubOauth.exchangeCode(
      context.runtimeConfig,
      consumed.code,
      consumed.codeVerifier
    );
    const githubUser = await githubOauth.fetchUser(context.runtimeConfig, accessToken);
    const emails = await githubOauth.fetchEmails(context.runtimeConfig, accessToken);
    const email = githubOauth.primaryVerifiedEmail(emails);
    const organizations = context.policy.allowedOrganizations.length
      ? await githubOauth.fetchOrganizations(context.runtimeConfig, accessToken)
      : [];
    const organizationLogins = organizations
      .map(item => (item && typeof item.login === 'string' ? item.login : null))
      .filter(Boolean);

    const subject = String(githubUser.id);
    const displayName = String(githubUser.name || githubUser.login || `github-${subject}`).slice(0, 255);
    const avatar = typeof githubUser.avatar_url === 'string' ? githubUser.avatar_url.slice(0, 500) : null;
    const identity = {
      provider: 'github',
      subject,
      tenant: organizationLogins[0] || null,
      appId: context.runtimeConfig.clientId,
      providerEmail: email,
      displayName,
      avatar,
      metadata: {
        login: githubUser.login || null,
        html_url: githubUser.html_url || null,
        organizations: organizationLogins,
      },
    };

    if (consumed.bindUserId) {
      if (sessionUserId(req) !== consumed.bindUserId) {
        throw httpError(403, 'github_bind_session_expired', '登录会话已失效，请重新发起绑定');
      }
      if (context.policy.requireVerifiedEmail && !email) {
        throw httpError(403, 'github_email_unverified', 'GitHub 未返回已验证的主邮箱');
      }
      if (context.policy.allowedOrganizations.length
          && !organizationLogins.some(org => context.policy.allowedOrganizations.includes(org.toLowerCase()))) {
        throw httpError(403, 'github_organization_not_allowed', '该 GitHub 账号不在允许的组织内');
      }

      const client = await pool.connect();
      let user;
      try {
        await client.query('BEGIN');
        const found = await client.query(
          'SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
          [consumed.bindUserId]
        );
        if (!found.rows.length) throw httpError(403, 'github_account_disabled', '当前账号不可用');
        user = found.rows[0];
        try {
          await upsertIdentity(client, { ...identity, userId: user.id }, { touchLogin: false });
        } catch (error) {
          if (error.code === 'identity_conflict') {
            throw httpError(409, 'github_identity_conflict', '该 GitHub 账号已绑定其他账号');
          }
          if (error.code === 'provider_already_bound') {
            throw httpError(409, 'github_provider_already_bound', '当前账号已绑定其他 GitHub 账号');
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
        action: ACTIONS.AUTH_BIND_GITHUB,
        resourceType: 'user',
        resourceId: String(user.id),
        description: '在设置中绑定 GitHub 账号',
        details: { method: 'github', provider: 'github', githubId: subject },
        ip: req.ip,
        userAgent: req.get?.('user-agent') || null,
        status: 200,
      });
      Logger.info(`[GitHub 绑定] 绑定成功: ${user.username} (id=${user.id})`);
      return redirectBind(res, 'github_bound');
    }

    const client = await pool.connect();
    let user = null;
    let created = false;
    try {
      await client.query('BEGIN');
      const existingIdentity = await findBySubject(client, 'github', subject);
      if (existingIdentity) {
        const found = await client.query('SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [existingIdentity.user_id]);
        user = found.rows[0] || null;
        if (!user) throw httpError(403, 'github_account_disabled', '该 GitHub 身份所属账号已停用');
        await upsertIdentity(client, { ...identity, userId: user.id }, { touchLogin: true });
      } else {
        if (context.policy.requireVerifiedEmail && !email) {
          throw httpError(403, 'github_email_unverified', 'GitHub 未返回已验证的主邮箱');
        }
        if (email) {
          const byEmail = await client.query(
            'SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1',
            [email]
          );
          if (byEmail.rows.length) {
            throw httpError(409, 'github_link_required', '该邮箱已存在本地账号，请先用密码登录并完成绑定');
          }
        }

        let inviteRow = null;
        if (context.policy.effectiveSignup === 'invite') {
          inviteRow = await validateInvite(consumed.invite, client);
          if (!inviteRow || !inviteMatches(inviteRow, { provider: 'github', email })) {
            throw httpError(403, 'github_invite_required', 'GitHub 开户需要有效邀请');
          }
        }
        const access = evaluateGithubAccess(context.policy, {
          organizations: organizationLogins,
          hasInvite: Boolean(inviteRow),
        });
        if (!access.allowedNewAccount) {
          throw httpError(403, `github_${access.reason}`, '该 GitHub 账号不允许创建新账号');
        }

        const username = await allocateUsername(client, githubUser.login, subject);
        const provisioned = await provisionAccount(client, {
          provider: 'github',
          username,
          email,
          emailVerified: true,
          avatar,
          identity: { ...identity, userId: undefined },
          invite: inviteRow,
          role: inviteRow?.role || 'member',
        });
        user = provisioned.user;
        created = true;
        if (inviteRow) {
          const consumedInvite = await consumeInvite(inviteRow, user.id, client);
          if (!consumedInvite) throw httpError(409, 'github_invite_exhausted', '邀请已被使用');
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
        method: 'github',
        githubLogin: githubUser.login || null,
        githubId: subject,
        needsPasswordSetup,
      },
    });
    applyEmbeddedSessionCookie(req);
    await saveSession(req);
    Logger.info(`[GitHub 登录] ${created ? '开户' : '登录'}成功: ${user.username}`);
    logAction({
      userId: user.id,
      username: user.username,
      isAdmin: user.is_admin === true,
      action: ACTIONS.AUTH_LOGIN,
      resourceType: 'auth',
      description: created ? '通过 GitHub 邀请/组织策略创建账号' : '通过 GitHub 登录',
      details: { method: 'github', provider: 'github', created },
      ip: req.ip,
      userAgent: req.get?.('user-agent') || null,
      status: 200,
    });
    return res.redirect(needsPasswordSetup ? '/set-password' : '/console');
  } catch (error) {
    if (bindIntent) {
      const code = error.code === 'GITHUB_STATE_INVALID'
        ? 'github_state_invalid'
        : (error.code || 'github_bind_failed');
      Logger.warn(`[GitHub 绑定] 拒绝: code=${code}`);
      return redirectBind(res, code);
    }
    if (error.code === 'GITHUB_STATE_INVALID') return redirectError(res, 'github_state_invalid');
    if (error.status) {
      Logger.warn(`[GitHub 登录] 拒绝: code=${error.code || 'unknown'}`);
      return redirectError(res, error.code || 'github_login_failed');
    }
    Logger.error('[GitHub 登录] 回调失败:', error.message);
    return redirectError(res, 'github_login_failed');
  } finally {
    accessToken = null;
  }
});

router.get('/status', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser?.id || req.session?.user?.id;
    const own = await require('../services/account/identity').findByUser(pool, userId, 'github');
    res.json({ bound: Boolean(own), githubId: own?.subject || null, login: own?.metadata?.login || null });
  } catch (error) {
    Logger.error('[GitHub 状态] 查询失败:', error.message);
    res.status(500).json({ error: '读取 GitHub 绑定状态失败' });
  }
});

router.post('/unbind', requireAuth, async (req, res) => {
  const userId = req.authUser?.id || req.session?.user?.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query(
      "DELETE FROM user_identities WHERE user_id = $1 AND provider = 'github' RETURNING id",
      [userId]
    );
    if (!removed.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '当前账号未绑定 GitHub' });
    }
    const userRow = await client.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const others = await client.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1', [userId]);
    const hasPassword = Boolean(userRow.rows[0]?.password_hash);
    if (!hasPassword && others.rows[0].n === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '不能解绑最后一个登录方式', code: 'last_auth_method' });
    }
    await client.query('UPDATE users SET github_id = NULL WHERE id = $1', [userId]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[GitHub 解绑] 失败:', error.message);
    res.status(500).json({ error: '解绑 GitHub 失败' });
  } finally {
    client.release();
  }
});

module.exports = router;
