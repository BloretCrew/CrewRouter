'use strict';

const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { getQQLoginConfig } = require('../utils/qq-login-config');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable } = require('../services/account/signup-policy');
const { saveSession } = require('../services/account/session');
const state = require('../services/account/qq-state');
const oauth = require('../services/account/qq-oauth');
const federated = require('../services/account/federated-login');
const { requireAuth } = require('../middleware/auth');

async function loadContext() {
  const runtime = process.env.CR_RUNTIME || 'server';
  const edition = await loadPersistedEdition(pool) || config.edition || 'personal';
  const authMode = await require('../utils/auth-mode').getAuthMode();
  const providers = await getAuthProviders(pool);
  const policy = resolveSignupPolicy(providers, 'qq');
  const available = providerAvailable('qq', { edition, runtime, authMode });
  const runtimeConfig = oauth.qqConfig({ qq: await getQQLoginConfig(pool) });
  return { policy, available, runtimeConfig };
}

router.get('/', async (req, res) => {
  try {
    const context = await loadContext();
    if (!context.available) return res.status(403).json({ error: '当前实例不支持 QQ 登录', type: 'auth_method_disabled' });
    if (!context.policy.enabled) return res.status(403).json({ error: 'QQ 登录已关闭', type: 'auth_method_disabled' });
    if (!oauth.configured(context.runtimeConfig)) return res.status(503).json({ error: 'QQ 登录未配置', type: 'qq_not_configured' });
    const pkce = state.createPkce();
    const wantsBind = req.query.bind === '1';
    const bindUserId = wantsBind ? federated.sessionUserId(req) : null;
    if (wantsBind && !bindUserId) return res.status(401).json({ error: '请先登录后再绑定 QQ', type: 'session_required' });
    const stateToken = state.issueState(req, {
      configurationHash: state.configurationHash(context.runtimeConfig), codeVerifier: pkce.verifier,
      invite: typeof req.query.invite === 'string' ? req.query.invite : '',
      publicDevice: req.query.publicDevice === '1' || req.query.public_device === '1', bindUserId,
    });
    await saveSession(req);
    return res.redirect(oauth.authorizeUrl(context.runtimeConfig, { state: stateToken, challenge: pkce.challenge }));
  } catch (error) {
    Logger.error('[QQ 登录] 入口失败:', error.message);
    return res.status(error.status || 500).json({
      error: error.status ? error.message : 'QQ 登录暂时不可用',
      code: federated.entryErrorCode('qq', error) || 'qq_login_failed',
    });
  }
});

router.get('/callback', async (req, res) => {
  const bind = federated.bindIntent(req, 'qq');
  try {
    const context = await loadContext();
    if (!context.available) return bind ? federated.redirectBind(res, 'qq_method_disabled') : federated.redirectError(res, 'qq_method_disabled');
    if (!context.policy.enabled) return bind ? federated.redirectBind(res, 'qq_disabled') : federated.redirectError(res, 'qq_disabled');
    if (!oauth.configured(context.runtimeConfig)) return bind ? federated.redirectBind(res, 'qq_not_configured') : federated.redirectError(res, 'qq_not_configured');
    const consumed = state.consumeState(req, { configurationHash: state.configurationHash(context.runtimeConfig) });
    await saveSession(req);
    const { accessToken } = await oauth.exchangeCode(context.runtimeConfig, consumed.code, consumed.codeVerifier);
    const open = await oauth.fetchOpenId(accessToken);
    const profile = await oauth.fetchUser(accessToken, { clientId: context.runtimeConfig.clientId, openid: open.openid });
    const identity = {
      provider: 'qq', subject: profile.id, tenant: null, appId: context.runtimeConfig.clientId,
      providerEmail: null, displayName: profile.displayName, avatar: profile.avatar,
      metadata: { openid: open.openid, unionid: open.unionid, email_verified: false },
    };
    return await federated.completeLogin(pool, req, res, {
      provider: 'qq', policy: context.policy, consumed, identity,
      email: profile.email, emailVerified: profile.emailVerified, avatar: profile.avatar,
    });
  } catch (error) {
    const safeCode = federated.callbackErrorCode('qq', error);
    if (bind) {
      return federated.redirectBind(res, federated.callbackErrorCode('qq', error, { bind: true })
        || 'qq_bind_failed');
    }
    if (safeCode) return federated.redirectError(res, safeCode);
    Logger.error('[QQ 登录] 回调失败:', error.message);
    return federated.redirectError(res, 'qq_login_failed');
  }
});

router.get('/status', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser?.id || req.session?.user?.id;
    const own = await federated.findByUser(pool, userId, 'qq');
    res.json({ bound: Boolean(own), subject: own?.subject || null, name: own?.display_name || null, email: own?.provider_email || null });
  } catch (error) {
    Logger.error('[QQ 状态] 查询失败:', error.message);
    res.status(500).json({ error: '读取 QQ 绑定状态失败' });
  }
});

router.post('/unbind', requireAuth, async (req, res) => {
  const userId = req.authUser?.id || req.session?.user?.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query("DELETE FROM user_identities WHERE user_id = $1 AND provider = 'qq' RETURNING id", [userId]);
    if (!removed.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: '当前账号未绑定 QQ' }); }
    const row = await client.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const others = await client.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1', [userId]);
    if (!row.rows[0]?.password_hash && others.rows[0].n === 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: '不能解绑最后一个登录方式', code: 'last_auth_method' }); }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[QQ 解绑] 失败:', error.message);
    res.status(500).json({ error: '解绑 QQ 失败' });
  } finally { client.release(); }
});

module.exports = router;
