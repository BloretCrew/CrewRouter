'use strict';

const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { getLinuxDoLoginConfig } = require('../utils/linuxdo-login-config');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable } = require('../services/account/signup-policy');
const { saveSession } = require('../services/account/session');
const state = require('../services/account/linuxdo-state');
const oauth = require('../services/account/linuxdo-oauth');
const federated = require('../services/account/federated-login');
const { requireAuth } = require('../middleware/auth');

async function loadContext() {
  const runtime = process.env.CR_RUNTIME || 'server';
  const edition = await loadPersistedEdition(pool) || config.edition || 'personal';
  const authMode = await require('../utils/auth-mode').getAuthMode();
  const providers = await getAuthProviders(pool);
  const policy = resolveSignupPolicy(providers, 'linuxdo');
  const available = providerAvailable('linuxdo', { edition, runtime, authMode });
  const runtimeConfig = oauth.linuxdoConfig({ linuxdo: await getLinuxDoLoginConfig(pool) });
  return { policy, available, runtimeConfig };
}

router.get('/', async (req, res) => {
  try {
    const context = await loadContext();
    if (!context.available) return res.status(403).json({ error: '当前实例不支持 LinuxDo 登录', type: 'auth_method_disabled' });
    if (!context.policy.enabled) return res.status(403).json({ error: 'LinuxDo 登录已关闭', type: 'auth_method_disabled' });
    if (!oauth.configured(context.runtimeConfig)) return res.status(503).json({ error: 'LinuxDo 登录未配置', type: 'linuxdo_not_configured' });
    const pkce = state.createPkce();
    const nonce = state.createNonce();
    const wantsBind = req.query.bind === '1';
    const bindUserId = wantsBind ? federated.sessionUserId(req) : null;
    if (wantsBind && !bindUserId) return res.status(401).json({ error: '请先登录后再绑定 LinuxDo', type: 'session_required' });
    const stateToken = state.issueState(req, {
      configurationHash: state.configurationHash(context.runtimeConfig),
      codeVerifier: pkce.verifier,
      nonce,
      invite: typeof req.query.invite === 'string' ? req.query.invite : '',
      publicDevice: req.query.publicDevice === '1' || req.query.public_device === '1',
      bindUserId,
    });
    await saveSession(req);
    const target = await oauth.authorizeUrl(context.runtimeConfig, { state: stateToken, nonce, challenge: pkce.challenge });
    return res.redirect(target);
  } catch (error) {
    Logger.error('[LinuxDo 登录] 入口失败:', error.message);
    return res.status(error.status || 500).json({
      error: error.status ? error.message : 'LinuxDo 登录暂时不可用',
      code: federated.entryErrorCode('linuxdo', error) || 'linuxdo_login_failed',
    });
  }
});

router.get('/callback', async (req, res) => {
  const bind = federated.bindIntent(req, 'linuxdo');
  try {
    const context = await loadContext();
    if (!context.available) return bind ? federated.redirectBind(res, 'linuxdo_method_disabled') : federated.redirectError(res, 'linuxdo_method_disabled');
    if (!context.policy.enabled) return bind ? federated.redirectBind(res, 'linuxdo_disabled') : federated.redirectError(res, 'linuxdo_disabled');
    if (!oauth.configured(context.runtimeConfig)) return bind ? federated.redirectBind(res, 'linuxdo_not_configured') : federated.redirectError(res, 'linuxdo_not_configured');
    const consumed = state.consumeState(req, { configurationHash: state.configurationHash(context.runtimeConfig) });
    await saveSession(req);
    const idToken = await oauth.exchangeCode(context.runtimeConfig, consumed.code, consumed.codeVerifier);
    const claims = await oauth.verifyIdToken(idToken, { clientId: context.runtimeConfig.clientId, nonce: consumed.nonce });
    const username = claims.username || claims.login || null;
    const login = claims.login || claims.username || null;
    const displayName = String(claims.name || username || login || `LinuxDo ${claims.sub.slice(0, 12)}`).slice(0, 255);
    const avatar = claims.avatarUrl || claims.picture || null;
    const identity = {
      provider: 'linuxdo',
      subject: claims.sub,
      tenant: null,
      appId: context.runtimeConfig.clientId,
      providerEmail: null,
      displayName,
      avatar,
      metadata: { username, login, name: claims.name || null, avatar_url: avatar },
    };
    return await federated.completeLogin(pool, req, res, {
      provider: 'linuxdo', policy: context.policy, consumed, identity,
      email: null, emailVerified: false, avatar,
    });
  } catch (error) {
    const safeCode = federated.callbackErrorCode('linuxdo', error);
    if (bind) {
      return federated.redirectBind(res, federated.callbackErrorCode('linuxdo', error, { bind: true })
        || 'linuxdo_bind_failed');
    }
    if (safeCode) return federated.redirectError(res, safeCode);
    Logger.error('[LinuxDo 登录] 回调失败:', error.message);
    return federated.redirectError(res, 'linuxdo_login_failed');
  }
});

router.get('/status', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser?.id || req.session?.user?.id;
    const own = await federated.findByUser(pool, userId, 'linuxdo');
    res.json({ bound: Boolean(own), subject: own?.subject || null, username: own?.metadata?.username || null, name: own?.display_name || null });
  } catch (error) {
    Logger.error('[LinuxDo 状态] 查询失败:', error.message);
    res.status(500).json({ error: '读取 LinuxDo 绑定状态失败' });
  }
});

router.post('/unbind', requireAuth, async (req, res) => {
  const userId = req.authUser?.id || req.session?.user?.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query("DELETE FROM user_identities WHERE user_id = $1 AND provider = 'linuxdo' RETURNING id", [userId]);
    if (!removed.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: '当前账号未绑定 LinuxDo' }); }
    const row = await client.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const others = await client.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1', [userId]);
    if (!row.rows[0]?.password_hash && others.rows[0].n === 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: '不能解绑最后一个登录方式', code: 'last_auth_method' }); }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[LinuxDo 解绑] 失败:', error.message);
    res.status(500).json({ error: '解绑 LinuxDo 失败' });
  } finally { client.release(); }
});

module.exports = router;
