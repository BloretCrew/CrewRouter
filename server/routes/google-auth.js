'use strict';

const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { getGoogleLoginConfig } = require('../utils/google-login-config');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable } = require('../services/account/signup-policy');
const { saveSession } = require('../services/account/session');
const state = require('../services/account/google-state');
const oauth = require('../services/account/google-oauth');
const federated = require('../services/account/federated-login');
const { requireAuth } = require('../middleware/auth');

async function loadContext() {
  const runtime = process.env.CR_RUNTIME || 'server';
  const edition = await loadPersistedEdition(pool) || config.edition || 'personal';
  const authMode = await require('../utils/auth-mode').getAuthMode();
  const providers = await getAuthProviders(pool);
  const policy = resolveSignupPolicy(providers, 'google');
  const available = providerAvailable('google', { edition, runtime, authMode });
  const runtimeConfig = oauth.googleConfig({ google: await getGoogleLoginConfig(pool) });
  return { policy, available, runtimeConfig };
}

router.get('/', async (req, res) => {
  try {
    const context = await loadContext();
    if (!context.available) return res.status(403).json({ error: '当前实例不支持 Google 登录', type: 'auth_method_disabled' });
    if (!context.policy.enabled) return res.status(403).json({ error: 'Google 登录已关闭', type: 'auth_method_disabled' });
    if (!oauth.configured(context.runtimeConfig)) return res.status(503).json({ error: 'Google 登录未配置', type: 'google_not_configured' });
    const pkce = state.createPkce();
    const nonce = state.createNonce();
    const wantsBind = req.query.bind === '1';
    const bindUserId = wantsBind ? federated.sessionUserId(req) : null;
    if (wantsBind && !bindUserId) return res.status(401).json({ error: '请先登录后再绑定 Google', type: 'session_required' });
    const stateToken = state.issueState(req, {
      configurationHash: state.configurationHash(context.runtimeConfig),
      codeVerifier: pkce.verifier,
      nonce,
      invite: typeof req.query.invite === 'string' ? req.query.invite : '',
      publicDevice: req.query.publicDevice === '1' || req.query.public_device === '1',
      bindUserId,
    });
    await saveSession(req);
    return res.redirect(oauth.authorizeUrl(context.runtimeConfig, { state: stateToken, nonce, challenge: pkce.challenge }));
  } catch (error) {
    Logger.error('[Google 登录] 入口失败:', error.message);
    return res.status(error.status || 500).json({
      error: error.status ? error.message : 'Google 登录暂时不可用',
      code: federated.entryErrorCode('google', error) || 'google_login_failed',
    });
  }
});

router.get('/callback', async (req, res) => {
  const bind = federated.bindIntent(req, 'google');
  try {
    const context = await loadContext();
    if (!context.available) return bind ? federated.redirectBind(res, 'google_method_disabled') : federated.redirectError(res, 'google_method_disabled');
    if (!context.policy.enabled) return bind ? federated.redirectBind(res, 'google_disabled') : federated.redirectError(res, 'google_disabled');
    if (!oauth.configured(context.runtimeConfig)) return bind ? federated.redirectBind(res, 'google_not_configured') : federated.redirectError(res, 'google_not_configured');
    const consumed = state.consumeState(req, { configurationHash: state.configurationHash(context.runtimeConfig) });
    await saveSession(req);
    const idToken = await oauth.exchangeCode(context.runtimeConfig, consumed.code, consumed.codeVerifier);
    const claims = await oauth.verifyIdToken(idToken, {
      clientId: context.runtimeConfig.clientId,
      nonce: consumed.nonce,
    });
    const identity = {
      provider: 'google', subject: claims.sub, tenant: null,
      appId: context.runtimeConfig.clientId, providerEmail: claims.email,
      displayName: String(claims.name || `Google ${claims.sub.slice(0, 12)}`).slice(0, 255),
      avatar: claims.picture,
      metadata: { email_verified: claims.emailVerified, name: claims.name, picture: claims.picture },
    };
    return await federated.completeLogin(pool, req, res, {
      provider: 'google', policy: context.policy, consumed, identity,
      email: claims.email, emailVerified: claims.emailVerified, avatar: claims.picture,
    });
  } catch (error) {
    const safeCode = federated.callbackErrorCode('google', error);
    if (bind) {
      return federated.redirectBind(res, federated.callbackErrorCode('google', error, { bind: true })
        || 'google_bind_failed');
    }
    if (safeCode) return federated.redirectError(res, safeCode);
    Logger.error('[Google 登录] 回调失败:', error.message);
    return federated.redirectError(res, 'google_login_failed');
  }
});

router.get('/status', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser?.id || req.session?.user?.id;
    const own = await federated.findByUser(pool, userId, 'google');
    res.json({ bound: Boolean(own), subject: own?.subject || null, email: own?.provider_email || null, name: own?.display_name || null });
  } catch (error) {
    Logger.error('[Google 状态] 查询失败:', error.message);
    res.status(500).json({ error: '读取 Google 绑定状态失败' });
  }
});

router.post('/unbind', requireAuth, async (req, res) => {
  const userId = req.authUser?.id || req.session?.user?.id;
  try {
    const result = await unbindProvider(userId, 'google');
    if (result.status) return res.status(result.status).json(result.body);
    res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
    res.status(error.status || 500).json({ error: error.message || '解绑 Google 失败', code: error.code });
  }
});

async function unbindProvider(userId, provider) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query('DELETE FROM user_identities WHERE user_id = $1 AND provider = $2 RETURNING id', [userId, provider]);
    if (!removed.rows.length) {
      await client.query('ROLLBACK');
      return { status: 404, body: { error: `当前账号未绑定 ${federated.providerLabel(provider)}` } };
    }
    const rows = await client.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const others = await client.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1', [userId]);
    if (!rows.rows[0]?.password_hash && others.rows[0].n === 0) {
      await client.query('ROLLBACK');
      throw Object.assign(new Error('不能解绑最后一个登录方式'), { status: 409, code: 'last_auth_method' });
    }
    await client.query('COMMIT');
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

module.exports = router;
