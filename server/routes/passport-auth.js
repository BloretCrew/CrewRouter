const express = require('express');
const { pool } = require('../models/database');
const config = require('../config-loader');
const Logger = require('../logger');
const { normalizeEmail, isUniqueViolation } = require('../utils/user-identity');
const { getAuthMode, AUTH_MODE_LOCK } = require('../utils/auth-mode');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { hasPassportCredentials } = require('../utils/passport-credentials');
const { verifyPassportCode } = require('../utils/passport-verifier');
const { issueSession } = require('../services/account/session');
const { provisionAccount } = require('../services/account/provision');
const { upsertIdentity, findBySubject } = require('../services/account/identity');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy } = require('../services/account/signup-policy');

const router = express.Router();
const passport = config.passport || {};
const localPassport = require('../utils/local-passport');
const passportLoginState = require('../utils/passport-login-state');
const { issueLocalDesktopTicket, consumeLocalDesktopTicket } = require('../services/local-desktop-session');
const { ensureCsrfToken } = require('../middleware/csrf');
const isLocal = () => process.env.CR_RUNTIME === 'desktop-local';

const baseUrl = String(passport.baseUrl || 'https://passport.bloret.net').replace(/\/$/, '');
const loginContext = JSON.stringify([baseUrl, passport.appId || '']);

function redirectBind(res, result) {
  return res.redirect(`/console?settings=security&binding=${encodeURIComponent(result)}`);
}

function sessionUserId(req) {
  const value = req.session?.user?.id;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function normalizeOrigin(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('PassPort 回调来源地址无效'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
      || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('PassPort 回调来源地址无效');
  return parsed.origin;
}

function getRedirectUri(req) {
  if (isLocal()) {
    const origin = localPassport.validateLocalAccess(req, undefined, config.app.port);
    return `${origin}/auth/passport/callback`;
  }
  const protocol = String(req.protocol || '').toLowerCase();
  const host = String(req.get('host') || '').trim();
  if (!host) throw new Error('无法确定当前访问地址');
  // req.protocol follows Express's configured proxy trust policy. An arbitrary
  // forwarded host or query parameter must not select the code's recipient.
  const origin = normalizeOrigin(String(config.app?.publicOrigin || '').trim() || `${protocol}://${host}`);
  const requestedOrigin = req.query.redirect_origin;
  if (requestedOrigin !== undefined
      && (typeof requestedOrigin !== 'string' || normalizeOrigin(requestedOrigin.trim()) !== origin)) {
    throw new Error('PassPort 回调必须使用当前实例的来源地址');
  }
  return `${origin}/auth/passport/callback`;
}
router.get('/passport/redirect-uri', (req, res) => {
  try {
    res.json({ redirectUri: getRedirectUri(req) });
  } catch (err) {
    if (isLocal()) return res.status(403).json({ error: err.message });
    res.json({ requiresConfirmation: true, error: err.message });
  }
});

function saveSession(req, res, next) { req.session.save((err) => err ? next(err) : next()); }

function persistSession(req) {
  return new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
}

async function discardFailedSession(req) {
  const failedSession = req.session;
  delete req.session;
  if (!failedSession) return;
  delete failedSession.user;
  await new Promise(resolve => {
    const done = error => {
      if (error) Logger.warn('[PassPort] 失败会话清理失败:', error.code || error.name || 'unknown');
      resolve();
    };
    try { failedSession.destroy(done); } catch (error) { done(error); }
  });
}

async function requirePassportLogin(db = pool) {
  const { metadata } = require('../utils/instance-edition');
  const edition = await loadPersistedEdition(db) || config.edition || 'personal';
  if (!metadata(edition, { runtime: process.env.CR_RUNTIME || 'server', authMode: await getAuthMode(db) }).auth.methods.includes('passport')) {
    throw Object.assign(new Error('当前实例不支持 PassPort 登录'), { code: 'PASSPORT_DISABLED' });
  }
  if (!hasPassportCredentials(passport)) {
    throw Object.assign(new Error('PassPort 未配置'), { code: 'PASSPORT_NOT_CONFIGURED' });
  }
}

async function verifyPassport(code) {
  return verifyPassportCode({ ...passport, baseUrl }, code, { method: 'POST', requireAppToken: true });
}

router.get('/passport', async (req, res) => {
  try {
    if (isLocal()) localPassport.validateLocalAccess(req, undefined, config.app.port);
    const { metadata } = require('../utils/instance-edition');
    const edition = await loadPersistedEdition(pool) || require('../config-loader').edition || 'personal';
    if (!metadata(edition, { runtime: process.env.CR_RUNTIME || 'server', authMode: await getAuthMode() }).auth.methods.includes('passport')) return res.redirect('/?error=passport_disabled');
    if (!hasPassportCredentials(passport)) {
      if (isLocal()) return res.status(503).type('html').send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>PassPort 未配置</title><p>Local PassPort 登录未配置，请配置应用 ID 和密钥后重试。</p></html>');
      return res.redirect('/?error=passport_not_configured');
    }
    const wantsBind = req.query.bind === '1';
    const bindUserId = wantsBind ? sessionUserId(req) : null;
    if (wantsBind && isLocal()) {
      return res.status(400).send('本地桌面连接不支持手动绑定 PassPort。');
    }
    if (wantsBind && !bindUserId) {
      return res.status(401).send('请先登录后再绑定 PassPort。');
    }

    const redirectUri = getRedirectUri(req);
    if (isLocal()) {
      localPassport.cancelSession(req, config.app.sessionSecret);
      await localPassport.regenerateSession(req);
    }
    const invite = typeof req.query.invite === 'string' && /^[A-Za-z0-9_-]{20,200}$/.test(req.query.invite) ? req.query.invite : '';
    const state = isLocal()
      ? localPassport.issueState(req, new URL(redirectUri).origin)
      : passportLoginState.issueState(req, new URL(redirectUri).origin, loginContext, invite, false, bindUserId);
    if (isLocal()) {
      req.session.passportState = state;
      req.session.passportInvite = invite;
    }
    saveSession(req, res, (err) => {
      if (err) return res.status(500).send('登录状态保存失败，请重试。');
      const callbackUri = new URL(redirectUri);
      // Keep state in both locations for providers that preserve redirect_uri's
      // query but append only code. This requires provider-specific support.
      callbackUri.searchParams.set('state', state);
      const params = new URLSearchParams({
        app_id: passport.appId,
        redirect_uri: callbackUri.toString(),
        state,
      });
      res.redirect(`${baseUrl}/app/oauth?${params.toString()}`);
    });
  } catch (err) { Logger.error('[PassPort] OAuth 入口失败:', err.message); res.status(err.code === 'LOCAL_PASSPORT_DENIED' ? 403 : 500).send(`PassPort 授权入口配置错误：${err.message}`); }
});

// 本地桌面会话票据（Tauri WebView 用 HttpOnly Cookie 会话替代客户端跨平台请求头注入）。
// 非 Local 运行时一律 404。挂载在 /auth/passport/... 下（与 /auth/passport 登录入口同为未登录可达的 session 路由）。
// CSRF 说明：Rust 后台 POST 签发接口时需带与 Host 同源的 Origin 头（reqwest 不自动带 Origin/Referer），
// 服务端全局 csrfProtection 的 allowedOrigins 包含 requestOrigin(req) 因此同源 Origin 可正常放行；
// redeem 为 GET 导航（SAFE_METHODS），WebView 顶层导航自动携带 SameSite=Lax 的 session Cookie。
router.post('/passport/desktop-ticket', async (req, res) => {
  if (!isLocal()) return res.sendStatus(404);
  try {
    // 只认请求头 token（且 validateLocalToken 内部已强制 loopback），禁止用 Cookie 无限签新票。
    localPassport.validateLocalToken(req);
    const origin = localPassport.localOrigin(req, config.app.port);
    const ticket = issueLocalDesktopTicket(origin);
    return res.set('Cache-Control', 'no-store')
      .json({ ok: true, ticketUrl: `/auth/passport/desktop-ticket/redeem?ticket=${encodeURIComponent(ticket)}` });
  } catch (error) {
    return res.set('Cache-Control', 'no-store').status(error.code === 'LOCAL_PASSPORT_DENIED' ? 403 : 500).json({ error: error.message });
  }
});

router.get('/passport/desktop-ticket/redeem', async (req, res) => {
  if (!isLocal()) return res.sendStatus(404);
  try {
    if (!localPassport.isLoopbackAddress(req.socket?.remoteAddress)) {
      throw Object.assign(new Error('仅允许本机访问'), { code: 'LOCAL_PASSPORT_DENIED' });
    }
    // localOrigin 同时校验 req.protocol === http、Host 为本机地址且端口等于 config.app.port。
    const origin = localPassport.localOrigin(req, config.app.port);
    const entry = consumeLocalDesktopTicket(req.query.ticket);
    if (!entry || entry.origin !== origin) {
      return res.set('Cache-Control', 'no-store').status(403).type('html')
        .send('<!doctype html><meta charset="utf-8"><title>登录票据无效</title><p>本地桌面登录票据无效或已过期，请返回桌面应用重新打开。</p>');
    }
    // 在已有 express-session 上标记，不写 user；后续 /passport 的 regenerateSession 与登录后
    // issueSession 的 sessionData 均已保留这两个字段，避免与 passport 流程冲突。
    req.session.localDesktopAuthorized = true;
    req.session.localDesktopOrigin = origin;
    ensureCsrfToken(req); // 仅在没有 csrfToken 时生成，不覆盖已有 csrfToken
    await persistSession(req);
    return res.set('Cache-Control', 'no-store').redirect(302, '/');
  } catch (error) {
    return res.set('Cache-Control', 'no-store').status(error.code === 'LOCAL_PASSPORT_DENIED' ? 403 : 500).type('html')
      .send('<!doctype html><meta charset="utf-8"><title>登录票据兑换失败</title><p>本地桌面登录票据兑换失败，请返回桌面应用重试。</p>');
  }
});

router.get('/passport/cancel', async (req, res) => {
  if (!isLocal()) return res.sendStatus(404);
  try {
    let viaSessionCookie = false;
    let cookieOrigin = null;
    try {
      localPassport.validateLocalToken(req);
    } catch (_) {
      // 无有效请求头 token 时走 Cookie 会话鉴权（内部校验 loopback 与 origin）。
      cookieOrigin = localPassport.validateLocalAccess(req, undefined, config.app.port);
      viaSessionCookie = true;
    }
    localPassport.cancelSession(req, config.app.sessionSecret);
    if (!viaSessionCookie) {
      // Rust 持请求头 token 取消：保持原有销毁整个 session 语义；下次登录 Rust 会重新签发票据。
      await new Promise((resolve, reject) => req.session.destroy(error => error ? reject(error) : resolve()));
    } else {
      // WebView 携 Cookie 取消：只撤销 OAuth state 并轮换 sessionID 防固定会话，同时保留
      // localDesktopAuthorized 与 origin，避免取消后下次点登录因空 session 卡死。
      await localPassport.regenerateSession(req);
      req.session.localDesktopAuthorized = true;
      req.session.localDesktopOrigin = cookieOrigin;
      await persistSession(req);
    }
    return res.sendStatus(204);
  } catch (error) {
    return res.status(error.code === 'LOCAL_PASSPORT_DENIED' ? 403 : 500).send('取消 PassPort 授权失败。');
  }
});

async function localCallback(req, res) {
  let pending;
  let authenticatedSession = false;
  try {
    localPassport.validateLocalAccess(req, undefined, config.app.port);
    const origin = localPassport.localOrigin(req, config.app.port);
    pending = localPassport.consumeState(req, origin);
    await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
    if (!hasPassportCredentials(passport)) throw new Error('PassPort 未配置');
    const data = await verifyPassport(req.query.code);
    localPassport.assertActive(pending);
    const identity = localPassport.passportIdentity(data);
    const client = await pool.connect();
    let user;
    try {
      localPassport.assertActive(pending);
      await client.query('BEGIN');
      user = await localPassport.bindLocalUser(client, identity, async () => {
        const provisioned = await provisionAccount(client, {
          provider: 'passport',
          username: identity,
          email: normalizeEmail(data.email),
          avatar: String(data.avatar || '').slice(0, 500) || null,
          isAdmin: true,
          emailVerified: true,
          identity: {
            provider: 'passport',
            subject: identity,
            providerEmail: normalizeEmail(data.email),
            avatar: String(data.avatar || '').slice(0, 500) || null,
          },
        });
        return provisioned.user;
      });
      await upsertIdentity(client, {
        userId: user.id,
        provider: 'passport',
        subject: identity,
        providerEmail: normalizeEmail(data.email),
        avatar: String(data.avatar || '').slice(0, 500) || null,
      }, { touchLogin: true });
      const team = await localPassport.ensureDesktopLocalPersonalTeam(client, user);
      await localPassport.ensureDesktopLocalPersonalModels(client, team);
      await client.query(
        "INSERT INTO settings (key, value) VALUES ('setup_complete', $1::jsonb) ON CONFLICT (key) DO NOTHING",
        [JSON.stringify({ completed_at: new Date().toISOString(), method: 'local-passport-authorized' })]
      );
      localPassport.assertActive(pending);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
    localPassport.assertActive(pending);
    // issueSession 内部会 regenerateSession 清空自定义字段，因此通过 sessionData 显式带回桌面信任标记。
    const desktopSessionData = req.session?.localDesktopAuthorized === true && typeof req.session?.localDesktopOrigin === 'string'
      ? { localDesktopAuthorized: true, localDesktopOrigin: req.session.localDesktopOrigin }
      : {};
    await issueSession(req, user, {
      extras: { passportUsername: identity, needsPasswordSetup: false },
      sessionData: { localPassportAuth: true, ...desktopSessionData },
    });
    authenticatedSession = true;
    pending.sessionIds.add(req.sessionID);
    localPassport.assertActive(pending);
    await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
    localPassport.assertActive(pending);
    res.redirect('/console');
  } catch (error) {
    if (authenticatedSession || (pending && (pending.revoked || pending.expiresAt <= Date.now()))) {
      await discardFailedSession(req);
    }
    Logger.error('[Local PassPort] 回调失败:', error.message);
    if (error.code === 'LOCAL_PASSPORT_DENIED') return res.status(403).send(error.message);
    if (error.code === 'invalid_email') return res.status(400).send('PassPort 返回的邮箱格式无效。');
    if (isUniqueViolation(error)) return res.status(409).send('邮箱或账号标识已被其他用户使用。');
    return res.status(502).send('PassPort 登录失败，请稍后重试。');
  } finally { if (pending) localPassport.finishState(pending); }
}

router.get('/passport/callback', async (req, res) => {
  if (isLocal()) return localCallback(req, res);
  const pendingBind = Number(req.session?.passportLogin?.bindUserId);
  const bindIntent = Number.isSafeInteger(pendingBind) && pendingBind > 0;
  let authenticatedSession = false;
  try {
    const origin = new URL(getRedirectUri(req)).origin;
    const { code, invite, publicDevice, bindUserId } = passportLoginState.consumeState(req, origin, loginContext);
    // Persist consumption before any external exchange. The shared session is
    // usable across instances; the helper also rejects same-process concurrent
    // stale copies. Cross-process atomicity still relies on the IdP's one-use code.
    await persistSession(req);
    await requirePassportLogin();
    const data = await verifyPassport(code);
    const passportUsername = localPassport.passportIdentity(data);
    const inviteForUser = String(invite || '');

    if (bindUserId) {
      if (sessionUserId(req) !== bindUserId) {
        throw Object.assign(new Error('登录会话已失效，请重新发起绑定'), { code: 'passport_bind_session_expired' });
      }
      const bindClient = await pool.connect();
      let boundUser;
      try {
        await bindClient.query('BEGIN');
        const found = await bindClient.query(
          'SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
          [bindUserId]
        );
        if (!found.rows.length) {
          throw Object.assign(new Error('当前账号不可用'), { code: 'passport_account_disabled' });
        }
        boundUser = found.rows[0];
        try {
          await upsertIdentity(bindClient, {
            userId: boundUser.id,
            provider: 'passport',
            subject: passportUsername,
            providerEmail: normalizeEmail(data.email),
            avatar: String(data.avatar || '').slice(0, 500) || null,
          }, { touchLogin: false });
        } catch (error) {
          if (error.code === 'identity_conflict') {
            throw Object.assign(new Error('该 PassPort 账号已绑定其他账号'), { code: 'passport_identity_conflict' });
          }
          if (error.code === 'provider_already_bound') {
            throw Object.assign(new Error('当前账号已绑定其他 PassPort 账号'), { code: 'passport_provider_already_bound' });
          }
          throw error;
        }
        await bindClient.query('COMMIT');
      } catch (error) {
        await bindClient.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        bindClient.release();
      }

      await require('../utils/audit-log').logAction({
        userId: boundUser.id,
        username: boundUser.username,
        isAdmin: boundUser.is_admin === true,
        action: require('../utils/audit-log').ACTIONS.AUTH_BIND_PASSPORT,
        resourceType: 'user',
        resourceId: String(boundUser.id),
        description: '在设置中绑定 PassPort 账号',
        details: { method: 'passport', provider: 'passport' },
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        status: 200,
      });
      Logger.info(`[PassPort 绑定] 绑定成功: ${boundUser.username} (id=${boundUser.id})`);
      return redirectBind(res, 'passport_bound');
    }

    const client = await pool.connect();
    let user;
    try {
      await client.query('BEGIN');
      // Serialize with setup/auth-mode changes before deciding whether a new
      // identity may become the initial administrator.
      await client.query('SELECT pg_advisory_xact_lock($1)', [AUTH_MODE_LOCK]);
      await client.query('SELECT pg_advisory_xact_lock($1)', [731947]);
      await requirePassportLogin(client);
      let result = await client.query('SELECT * FROM users WHERE passport_username = $1 AND deleted_at IS NULL FOR UPDATE', [passportUsername]);
      user = result.rows[0];
      if (!user) {
        const linked = await findBySubject(client, 'passport', passportUsername);
        if (linked) {
          const found = await client.query('SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [linked.user_id]);
          user = found.rows[0];
        }
      }
      if (!user) {
        const setupState = await client.query("SELECT 1 FROM settings WHERE key = 'setup_complete' LIMIT 1");
        const userCount = await client.query('SELECT COUNT(*)::int AS count FROM users');
        const isFirstAdmin = setupState.rows.length === 0 && userCount.rows[0].count === 0;
        const email = normalizeEmail(data.email);
        let inviteRow = null;
        if (!isFirstAdmin) {
          const { validateInvite, inviteMatches } = require('./auth-invites');
          inviteRow = await validateInvite(inviteForUser, client);
          if (!inviteRow || !inviteMatches(inviteRow, { provider: 'passport', email })) {
            await client.query('ROLLBACK');
            return res.status(403).send('该登录需要有效邀请链接，请使用管理员提供的邀请链接访问。');
          }
        }
        const nickname = String(data.nickname || passportUsername).trim().slice(0, 255) || passportUsername;
        let username = nickname;
        for (let suffix = 0; suffix < 1000; suffix++) {
          const candidate = suffix ? `${nickname.slice(0, 255 - String(suffix).length - 3)}_pp${suffix}` : username;
          const collision = await client.query('SELECT 1 FROM users WHERE username = $1', [candidate]);
          if (!collision.rows.length) { username = candidate; break; }
          if (suffix === 999) throw new Error('无法生成唯一用户名');
        }
        try {
          const provisioned = await provisionAccount(client, {
            provider: 'passport',
            username,
            email,
            avatar: String(data.avatar || '').slice(0, 500) || null,
            isAdmin: isFirstAdmin,
            emailVerified: true,
            identity: {
              provider: 'passport',
              subject: passportUsername,
              providerEmail: email,
              avatar: String(data.avatar || '').slice(0, 500) || null,
            },
            invite: inviteRow,
          });
          user = provisioned.user;
        } catch (error) {
          if (isUniqueViolation(error) || error.status === 409) {
            throw Object.assign(new Error('该邮箱或用户标识已被其他用户使用'), { code: 'EMAIL_OR_ID_CONFLICT' });
          }
          throw error;
        }
        if (inviteRow) {
          const { consumeInvite } = require('./auth-invites');
          const consumed = await consumeInvite(inviteRow, user.id, client);
          if (!consumed) throw new Error('邀请已被使用或已过期');
        }
        if (isFirstAdmin) {
          await client.query(
            "INSERT INTO settings (key, value) VALUES ('setup_complete', $1::jsonb) ON CONFLICT (key) DO NOTHING",
            [JSON.stringify({ completed_at: new Date().toISOString(), method: 'passport-authorized' })]
          );
          Logger.info(`[OOBE] PassPort 管理员授权完成: ${passportUsername}`);
        }
      }
      if (user) {
        try {
          await upsertIdentity(client, {
            userId: user.id,
            provider: 'passport',
            subject: passportUsername,
            providerEmail: normalizeEmail(data.email),
            avatar: String(data.avatar || '').slice(0, 500) || null,
          }, { touchLogin: true });
        } catch (error) {
          if (error.status === 409) {
            throw Object.assign(new Error('该 PassPort 身份已绑定其他账号'), { code: 'EMAIL_OR_ID_CONFLICT' });
          }
          throw error;
        }
      }
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; } finally { client.release(); }
    const providers = await getAuthProviders(pool);
    const passportPolicy = resolveSignupPolicy(providers, 'passport');
    const needsPasswordSetup = passportPolicy.forcePasswordSetup && !user.password_hash;
    await issueSession(req, user, {
      publicDevice,
      extras: { passportUsername, needsPasswordSetup },
    });
    authenticatedSession = true;
    await persistSession(req);
    require('../utils/login-reporter').reportLoginEvent(req);
    res.redirect('/console');
  } catch (err) {
    if (authenticatedSession && req.session) {
      // A failed explicit save must not be retried with an authenticated user by
      // express-session while sending the error response.
      await discardFailedSession(req);
    }
    Logger.error('[PassPort] 回调失败:', err.message);
    if (bindIntent) {
      const code = err.code === 'PASSPORT_STATE_INVALID'
        ? 'passport_state_invalid'
        : (err.code || 'passport_bind_failed');
      return redirectBind(res, code);
    }
    if (err.code === 'PASSPORT_STATE_INVALID') return res.status(400).send('PassPort 登录状态无效或已过期，请重新发起登录。');
    if (err.code === 'PASSPORT_DISABLED') return res.status(403).send('当前实例不支持 PassPort 登录。');
    if (err.code === 'PASSPORT_NOT_CONFIGURED') return res.status(503).send('PassPort 登录未配置。');
    if (err.code === 'invalid_email') return res.status(400).send('PassPort 返回的邮箱格式无效。');
    if (err.code === 'EMAIL_OR_ID_CONFLICT') return res.status(409).send('邮箱或账号标识已被其他用户使用，请重试。');
    res.status(502).send('PassPort 登录失败，请稍后重试。');
  }
});

module.exports = router;
