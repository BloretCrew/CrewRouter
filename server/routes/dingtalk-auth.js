'use strict';

const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { get钉钉LoginConfig } = require('../utils/dingtalk-login-config');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable } = require('../services/account/signup-policy');
const { saveSession } = require('../services/account/session');
const state = require('../services/account/dingtalk-state');
const oauth = require('../services/account/dingtalk-oauth');
const federated = require('../services/account/federated-login');
const { requireAuth } = require('../middleware/auth');

async function loadContext() {
  const runtime = process.env.CR_RUNTIME || 'server';
  const edition = await loadPersistedEdition(pool) || config.edition || 'personal';
  const authMode = await require('../utils/auth-mode').getAuthMode();
  const providers = await getAuthProviders(pool);
  const policy = resolveSignupPolicy(providers, 'dingtalk');
  const available = providerAvailable('dingtalk', { edition, runtime, authMode });
  const runtimeConfig = oauth.dingtalkConfig({ dingtalk: await get钉钉LoginConfig(pool) });
  return { policy, available, runtimeConfig };
}

router.get('/', async (req, res) => {
  try {
    const context = await loadContext();
    if (!context.available) return res.status(403).json({ error: '当前实例不支持钉钉登录', type: 'auth_method_disabled' });
    if (!context.policy.enabled) return res.status(403).json({ error: '钉钉登录已关闭', type: 'auth_method_disabled' });
    if (!oauth.configured(context.runtimeConfig)) return res.status(503).json({ error: '钉钉登录未配置', type: 'dingtalk_not_configured' });
    const pkce = state.createPkce();
    const wantsBind = req.query.bind === '1';
    const bindUserId = wantsBind ? federated.sessionUserId(req) : null;
    if (wantsBind && !bindUserId) return res.status(401).json({ error: '请先登录后再绑定钉钉', type: 'session_required' });
    const stateToken = state.issueState(req, {
      configurationHash: state.configurationHash(context.runtimeConfig), codeVerifier: pkce.verifier,
      invite: typeof req.query.invite === 'string' ? req.query.invite : '',
      publicDevice: req.query.publicDevice === '1' || req.query.public_device === '1', bindUserId,
    });
    await saveSession(req);
    return res.redirect(oauth.authorizeUrl(context.runtimeConfig, { state: stateToken, challenge: pkce.challenge }));
  } catch (error) {
    Logger.error('[钉钉登录] 入口失败:', error.message);
    return res.status(error.status || 500).json({
      error: error.status ? error.message : '钉钉登录暂时不可用',
      code: federated.entryErrorCode('dingtalk', error) || 'dingtalk_login_failed',
    });
  }
});

router.get('/callback', async (req, res) => {
  const bind = federated.bindIntent(req, 'dingtalk');
  try {
    if (!req.query.code && typeof req.query.authCode === 'string') req.query.code = req.query.authCode;
    const context = await loadContext();
    if (!context.available) return bind ? federated.redirectBind(res, 'dingtalk_method_disabled') : federated.redirectError(res, 'dingtalk_method_disabled');
    if (!context.policy.enabled) return bind ? federated.redirectBind(res, 'dingtalk_disabled') : federated.redirectError(res, 'dingtalk_disabled');
    if (!oauth.configured(context.runtimeConfig)) return bind ? federated.redirectBind(res, 'dingtalk_not_configured') : federated.redirectError(res, 'dingtalk_not_configured');
    const consumed = state.consumeState(req, { configurationHash: state.configurationHash(context.runtimeConfig) });
    await saveSession(req);
    const accessToken = await oauth.exchangeCode(context.runtimeConfig, consumed.code, consumed.codeVerifier);
    const profile = await oauth.fetchUser(accessToken);
    const identity = {
      provider: 'dingtalk', subject: profile.id, tenant: null, appId: context.runtimeConfig.clientId,
      providerEmail: profile.email, displayName: profile.displayName, avatar: profile.avatar,
      metadata: { openid: profile.openid, unionid: profile.unionid, email_verified: false },
    };
    return await federated.completeLogin(pool, req, res, {
      provider: 'dingtalk', policy: context.policy, consumed, identity,
      email: profile.email, emailVerified: profile.emailVerified, avatar: profile.avatar,
    });
  } catch (error) {
    const safeCode = federated.callbackErrorCode('dingtalk', error);
    if (bind) {
      return federated.redirectBind(res, federated.callbackErrorCode('dingtalk', error, { bind: true })
        || 'dingtalk_bind_failed');
    }
    if (safeCode) return federated.redirectError(res, safeCode);
    Logger.error('[钉钉登录] 回调失败:', error.message);
    return federated.redirectError(res, 'dingtalk_login_failed');
  }
});

router.get('/status', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser?.id || req.session?.user?.id;
    const own = await federated.findByUser(pool, userId, 'dingtalk');
    res.json({ bound: Boolean(own), subject: own?.subject || null, name: own?.display_name || null, email: own?.provider_email || null });
  } catch (error) {
    Logger.error('[钉钉状态] 查询失败:', error.message);
    res.status(500).json({ error: '读取钉钉绑定状态失败' });
  }
});

router.post('/unbind', requireAuth, async (req, res) => {
  const userId = req.authUser?.id || req.session?.user?.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query("DELETE FROM user_identities WHERE user_id = $1 AND provider = 'dingtalk' RETURNING id", [userId]);
    if (!removed.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: '当前账号未绑定钉钉' }); }
    const row = await client.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const others = await client.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1', [userId]);
    if (!row.rows[0]?.password_hash && others.rows[0].n === 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: '不能解绑最后一个登录方式', code: 'last_auth_method' }); }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[钉钉解绑] 失败:', error.message);
    res.status(500).json({ error: '解绑钉钉失败' });
  } finally { client.release(); }
});

module.exports = router;
