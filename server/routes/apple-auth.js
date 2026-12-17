'use strict';

const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { getAppleLoginConfig } = require('../utils/apple-login-config');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable } = require('../services/account/signup-policy');
const { saveSession } = require('../services/account/session');
const state = require('../services/account/apple-state');
const oauth = require('../services/account/apple-oauth');
const federated = require('../services/account/federated-login');
const { isValidAppleRedirectUri } = require('../utils/oauth-login-config');
const { requireAuth } = require('../middleware/auth');

async function loadContext() {
  const runtime = process.env.CR_RUNTIME || 'server';
  const edition = await loadPersistedEdition(pool) || config.edition || 'personal';
  const authMode = await require('../utils/auth-mode').getAuthMode();
  const providers = await getAuthProviders(pool);
  const policy = resolveSignupPolicy(providers, 'apple');
  const available = providerAvailable('apple', { edition, runtime, authMode });
  const runtimeConfig = oauth.appleConfig({ apple: await getAppleLoginConfig(pool) });
  return { policy, available, runtimeConfig };
}

router.get('/', async (req, res) => {
  try {
    const context = await loadContext();
    if (!context.available) return res.status(403).json({ error: '当前实例不支持 Apple 登录', type: 'auth_method_disabled' });
    if (!context.policy.enabled) return res.status(403).json({ error: 'Apple 登录已关闭', type: 'auth_method_disabled' });
    if (!oauth.configured(context.runtimeConfig)) return res.status(503).json({ error: 'Apple 登录未配置', type: 'apple_not_configured' });
    if (!isValidAppleRedirectUri(context.runtimeConfig.redirectUri)) {
      return res.status(400).json({ error: 'Apple 回调地址必须使用 HTTPS 域名地址', type: 'apple_redirect_invalid' });
    }
    const nonce = state.createNonce();
    const wantsBind = req.query.bind === '1';
    const bindUserId = wantsBind ? federated.sessionUserId(req) : null;
    if (wantsBind && !bindUserId) return res.status(401).json({ error: '请先登录后再绑定 Apple', type: 'session_required' });
    const stateToken = state.issueState(req, {
      configurationHash: state.configurationHash(context.runtimeConfig), nonce,
      invite: typeof req.query.invite === 'string' ? req.query.invite : '',
      publicDevice: req.query.publicDevice === '1' || req.query.public_device === '1', bindUserId,
    });
    // Apple 通过 form_post 跨站回跳，必须使用 SameSite=None; Secure。
    req.session.cookie.sameSite = 'none';
    req.session.cookie.secure = true;
    await saveSession(req);
    return res.redirect(oauth.authorizeUrl(context.runtimeConfig, { state: stateToken, nonce }));
  } catch (error) {
    Logger.error('[Apple 登录] 入口失败:', error.message);
    return res.status(error.status || 500).json({
      error: error.status ? error.message : 'Apple 登录暂时不可用',
      code: federated.entryErrorCode('apple', error) || 'apple_login_failed',
    });
  }
});

async function callback(req, res) {
  const bind = federated.bindIntent(req, 'apple');
  try {
    const context = await loadContext();
    if (!context.available) return bind ? federated.redirectBind(res, 'apple_method_disabled') : federated.redirectError(res, 'apple_method_disabled');
    if (!context.policy.enabled) return bind ? federated.redirectBind(res, 'apple_disabled') : federated.redirectError(res, 'apple_disabled');
    if (!oauth.configured(context.runtimeConfig)) return bind ? federated.redirectBind(res, 'apple_not_configured') : federated.redirectError(res, 'apple_not_configured');
    if (!isValidAppleRedirectUri(context.runtimeConfig.redirectUri)) {
      return bind ? federated.redirectBind(res, 'apple_redirect_invalid') : federated.redirectError(res, 'apple_redirect_invalid');
    }
    const consumed = state.consumeState(req, { configurationHash: state.configurationHash(context.runtimeConfig), source: 'body' });
    await saveSession(req);
    const idToken = await oauth.exchangeCode(context.runtimeConfig, consumed.code);
    const claims = await oauth.verifyIdToken(idToken, { clientId: context.runtimeConfig.servicesId, nonce: consumed.nonce });
    const rawAppleUser = consumed.appleUser || req.body?.user;
    const appleUser = oauth.parseUserField(rawAppleUser);
    const email = claims.email || appleUser?.email || null;
    const emailVerified = claims.emailVerified;
    const identity = {
      provider: 'apple', subject: claims.sub, tenant: null,
      appId: context.runtimeConfig.servicesId, providerEmail: email,
      displayName: String(appleUser?.name || claims.name || (email ? email.split('@')[0] : `Apple ${claims.sub.slice(0, 12)}`)).slice(0, 255),
      avatar: null,
      metadata: { email_verified: emailVerified, name: appleUser?.name || claims.name || null },
    };
    return await federated.completeLogin(pool, req, res, {
      provider: 'apple', policy: context.policy, consumed, identity, email, emailVerified, avatar: null,
    });
  } catch (error) {
    const safeCode = federated.callbackErrorCode('apple', error);
    if (bind) {
      return federated.redirectBind(res, federated.callbackErrorCode('apple', error, { bind: true })
        || 'apple_bind_failed');
    }
    if (safeCode) return federated.redirectError(res, safeCode);
    Logger.error('[Apple 登录] 回调失败:', error.message);
    return federated.redirectError(res, 'apple_login_failed');
  }
}

router.post('/callback', callback);
router.get('/callback', callback);

router.get('/status', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser?.id || req.session?.user?.id;
    const own = await federated.findByUser(pool, userId, 'apple');
    res.json({ bound: Boolean(own), subject: own?.subject || null, email: own?.provider_email || null, name: own?.display_name || null });
  } catch (error) {
    Logger.error('[Apple 状态] 查询失败:', error.message);
    res.status(500).json({ error: '读取 Apple 绑定状态失败' });
  }
});

router.post('/unbind', requireAuth, async (req, res) => {
  const userId = req.authUser?.id || req.session?.user?.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query('DELETE FROM user_identities WHERE user_id = $1 AND provider = \'apple\' RETURNING id', [userId]);
    if (!removed.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: '当前账号未绑定 Apple' }); }
    const row = await client.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const others = await client.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1', [userId]);
    if (!row.rows[0]?.password_hash && others.rows[0].n === 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: '不能解绑最后一个登录方式', code: 'last_auth_method' }); }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[Apple 解绑] 失败:', error.message);
    res.status(500).json({ error: '解绑 Apple 失败' });
  } finally { client.release(); }
});

module.exports = router;
