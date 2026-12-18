'use strict';

const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { getDiscordLoginConfig } = require('../utils/discord-login-config');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable } = require('../services/account/signup-policy');
const { saveSession } = require('../services/account/session');
const state = require('../services/account/discord-state');
const oauth = require('../services/account/discord-oauth');
const federated = require('../services/account/federated-login');
const { requireAuth } = require('../middleware/auth');

async function loadContext() {
  const runtime = process.env.CR_RUNTIME || 'server';
  const edition = await loadPersistedEdition(pool) || config.edition || 'personal';
  const authMode = await require('../utils/auth-mode').getAuthMode();
  const providers = await getAuthProviders(pool);
  const policy = resolveSignupPolicy(providers, 'discord');
  const available = providerAvailable('discord', { edition, runtime, authMode });
  const runtimeConfig = oauth.discordConfig({ discord: await getDiscordLoginConfig(pool) });
  return { policy, available, runtimeConfig };
}

router.get('/', async (req, res) => {
  try {
    const context = await loadContext();
    if (!context.available) return res.status(403).json({ error: '当前实例不支持 Discord 登录', type: 'auth_method_disabled' });
    if (!context.policy.enabled) return res.status(403).json({ error: 'Discord 登录已关闭', type: 'auth_method_disabled' });
    if (!oauth.configured(context.runtimeConfig)) return res.status(503).json({ error: 'Discord 登录未配置', type: 'discord_not_configured' });
    const pkce = state.createPkce();
    const wantsBind = req.query.bind === '1';
    const bindUserId = wantsBind ? federated.sessionUserId(req) : null;
    if (wantsBind && !bindUserId) return res.status(401).json({ error: '请先登录后再绑定 Discord', type: 'session_required' });
    const stateToken = state.issueState(req, {
      configurationHash: state.configurationHash(context.runtimeConfig), codeVerifier: pkce.verifier,
      invite: typeof req.query.invite === 'string' ? req.query.invite : '',
      publicDevice: req.query.publicDevice === '1' || req.query.public_device === '1', bindUserId,
    });
    await saveSession(req);
    return res.redirect(oauth.authorizeUrl(context.runtimeConfig, { state: stateToken, challenge: pkce.challenge }));
  } catch (error) {
    Logger.error('[Discord 登录] 入口失败:', error.message);
    return res.status(error.status || 500).json({
      error: error.status ? error.message : 'Discord 登录暂时不可用',
      code: federated.entryErrorCode('discord', error) || 'discord_login_failed',
    });
  }
});

router.get('/callback', async (req, res) => {
  const bind = federated.bindIntent(req, 'discord');
  try {
    const context = await loadContext();
    if (!context.available) return bind ? federated.redirectBind(res, 'discord_method_disabled') : federated.redirectError(res, 'discord_method_disabled');
    if (!context.policy.enabled) return bind ? federated.redirectBind(res, 'discord_disabled') : federated.redirectError(res, 'discord_disabled');
    if (!oauth.configured(context.runtimeConfig)) return bind ? federated.redirectBind(res, 'discord_not_configured') : federated.redirectError(res, 'discord_not_configured');
    const consumed = state.consumeState(req, { configurationHash: state.configurationHash(context.runtimeConfig) });
    await saveSession(req);
    const accessToken = await oauth.exchangeCode(context.runtimeConfig, consumed.code, consumed.codeVerifier);
    const profile = await oauth.fetchUser(accessToken);
    const identity = {
      provider: 'discord', subject: profile.id, tenant: null, appId: context.runtimeConfig.clientId,
      providerEmail: profile.email, displayName: profile.displayName, avatar: profile.avatar,
      metadata: {
        username: profile.username || null,
        global_name: profile.globalName || null,
        discriminator: profile.discriminator || null,
        email_verified: profile.emailVerified,
      },
    };
    return await federated.completeLogin(pool, req, res, {
      provider: 'discord', policy: context.policy, consumed, identity,
      email: profile.email, emailVerified: profile.emailVerified, avatar: profile.avatar,
    });
  } catch (error) {
    const safeCode = federated.callbackErrorCode('discord', error);
    if (bind) {
      return federated.redirectBind(res, federated.callbackErrorCode('discord', error, { bind: true })
        || 'discord_bind_failed');
    }
    if (safeCode) return federated.redirectError(res, safeCode);
    Logger.error('[Discord 登录] 回调失败:', error.message);
    return federated.redirectError(res, 'discord_login_failed');
  }
});

router.get('/status', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser?.id || req.session?.user?.id;
    const own = await federated.findByUser(pool, userId, 'discord');
    res.json({ bound: Boolean(own), subject: own?.subject || null, username: own?.metadata?.username || null, name: own?.display_name || null });
  } catch (error) {
    Logger.error('[Discord 状态] 查询失败:', error.message);
    res.status(500).json({ error: '读取 Discord 绑定状态失败' });
  }
});

router.post('/unbind', requireAuth, async (req, res) => {
  const userId = req.authUser?.id || req.session?.user?.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query("DELETE FROM user_identities WHERE user_id = $1 AND provider = 'discord' RETURNING id", [userId]);
    if (!removed.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: '当前账号未绑定 Discord' }); }
    const row = await client.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const others = await client.query('SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1', [userId]);
    if (!row.rows[0]?.password_hash && others.rows[0].n === 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: '不能解绑最后一个登录方式', code: 'last_auth_method' }); }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[Discord 解绑] 失败:', error.message);
    res.status(500).json({ error: '解绑 Discord 失败' });
  } finally { client.release(); }
});

module.exports = router;
