'use strict';

// 当前账号的外部身份绑定管理：状态查询与解绑。绑定动作复用各 provider 的 OAuth 入口。
const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const config = require('../config-loader');
const Logger = require('../logger');
const { requireAuth } = require('../middleware/auth');
const { loadPersistedEdition, metadata } = require('../utils/instance-edition');
const { getAuthMode } = require('../utils/auth-mode');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable } = require('../services/account/signup-policy');
const { getGithubLoginConfig } = require('../utils/github-login-config');
const githubOauth = require('../services/account/github-oauth');
const { getClaudeLoginConfig } = require('../utils/claude-login-config');
const claudeOauth = require('../services/account/claude-oauth');
const { getGoogleLoginConfig } = require('../utils/google-login-config');
const googleOauth = require('../services/account/google-oauth');
const { getAppleLoginConfig } = require('../utils/apple-login-config');
const appleOauth = require('../services/account/apple-oauth');
const { getXLoginConfig } = require('../utils/x-login-config');
const xOauth = require('../services/account/x-oauth');
const { getOpenAILoginConfig } = require('../utils/openai-login-config');
const openaiOauth = require('../services/account/openai-oauth');
const { getLinuxDoLoginConfig } = require('../utils/linuxdo-login-config');
const linuxdoOauth = require('../services/account/linuxdo-oauth');
const { getDiscordLoginConfig } = require('../utils/discord-login-config');
const discordOauth = require('../services/account/discord-oauth');
const { getMicrosoftLoginConfig } = require('../utils/microsoft-login-config');
const microsoftOauth = require('../services/account/microsoft-oauth');
const { getQQLoginConfig } = require('../utils/qq-login-config');
const qqOauth = require('../services/account/qq-oauth');
const { getWeChatLoginConfig } = require('../utils/wechat-login-config');
const wechatOauth = require('../services/account/wechat-oauth');
const { getDingTalkLoginConfig } = require('../utils/dingtalk-login-config');
const dingtalkOauth = require('../services/account/dingtalk-oauth');
const { getFeishuConfig } = require('../utils/feishu-config');
const { hasPassportCredentials } = require('../utils/passport-credentials');
const { LEGACY_COLUMNS, listByUser } = require('../services/account/identity');
const { ACTIONS, logAction } = require('../utils/audit-log');

const PROVIDERS = [
  { provider: 'github', label: 'GitHub' },
  { provider: 'claude', label: 'Claude' },
  { provider: 'google', label: 'Google' },
  { provider: 'apple', label: 'Apple' },
  { provider: 'x', label: 'X' },
  { provider: 'openai', label: 'ChatGPT' },
  { provider: 'linuxdo', label: 'LinuxDo' },
  { provider: 'discord', label: 'Discord' },
  { provider: 'microsoft', label: 'Microsoft' },
  { provider: 'qq', label: 'QQ' },
  { provider: 'wechat', label: '微信' },
  { provider: 'dingtalk', label: '钉钉' },
  { provider: 'feishu', label: '飞书' },
  { provider: 'passport', label: 'PassPort' },
];

const UNBIND_ACTIONS = {
  github: ACTIONS.AUTH_UNBIND_GITHUB,
  claude: ACTIONS.AUTH_UNBIND_CLAUDE,
  google: ACTIONS.AUTH_UNBIND_GOOGLE,
  apple: ACTIONS.AUTH_UNBIND_APPLE,
  x: ACTIONS.AUTH_UNBIND_X,
  openai: ACTIONS.AUTH_UNBIND_OPENAI,
  linuxdo: ACTIONS.AUTH_UNBIND_LINUXDO,
  discord: ACTIONS.AUTH_UNBIND_DISCORD,
  microsoft: ACTIONS.AUTH_UNBIND_MICROSOFT,
  qq: ACTIONS.AUTH_UNBIND_QQ,
  wechat: ACTIONS.AUTH_UNBIND_WECHAT,
  dingtalk: ACTIONS.AUTH_UNBIND_DINGTALK,
  feishu: ACTIONS.AUTH_UNBIND_FEISHU,
  passport: ACTIONS.AUTH_UNBIND_PASSPORT,
};

function sessionUserId(req) {
  const value = req.session?.user?.id;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function requireSession(req, res) {
  const userId = sessionUserId(req);
  if (!userId || req.authActor?.type !== 'session' || Number(req.authActor.user?.id) !== userId) {
    res.status(401).json({ error: '请先登录' });
    return null;
  }
  return userId;
}

async function providerAvailability(db) {
  const runtime = process.env.CR_RUNTIME || 'server';
  const edition = (await loadPersistedEdition(db)) || config.edition || 'personal';
  const authMode = await getAuthMode(db);
  const methods = metadata(edition, { runtime, authMode }).auth.methods;
  const providers = await getAuthProviders(db);

  const githubPolicy = resolveSignupPolicy(providers, 'github');
  const githubConfig = githubOauth.githubConfig(
    { github: await getGithubLoginConfig(db) },
    githubPolicy
  );
  const github = providerAvailable('github', { edition, runtime, authMode })
    && githubPolicy.enabled
    && githubOauth.configured(githubConfig);

  const claudePolicy = resolveSignupPolicy(providers, 'claude');
  const claudeConfig = claudeOauth.claudeConfig({ claude: await getClaudeLoginConfig(db) });
  const claude = providerAvailable('claude', { edition, runtime, authMode })
    && claudePolicy.enabled
    && claudeOauth.configured(claudeConfig);

  const googlePolicy = resolveSignupPolicy(providers, 'google');
  const googleConfig = googleOauth.googleConfig({ google: await getGoogleLoginConfig(db) });
  const google = providerAvailable('google', { edition, runtime, authMode })
    && googlePolicy.enabled && googleOauth.configured(googleConfig);
  const applePolicy = resolveSignupPolicy(providers, 'apple');
  const appleConfig = appleOauth.appleConfig({ apple: await getAppleLoginConfig(db) });
  const apple = providerAvailable('apple', { edition, runtime, authMode })
    && applePolicy.enabled && appleOauth.configured(appleConfig);
  const xPolicy = resolveSignupPolicy(providers, 'x');
  const xConfig = xOauth.xConfig({ x: await getXLoginConfig(db) });
  const x = providerAvailable('x', { edition, runtime, authMode })
    && xPolicy.enabled && xOauth.configured(xConfig);
  const openaiPolicy = resolveSignupPolicy(providers, 'openai');
  const openaiConfig = openaiOauth.openaiConfig({ openai: await getOpenAILoginConfig(db) });
  const openai = providerAvailable('openai', { edition, runtime, authMode })
    && openaiPolicy.enabled && openaiOauth.configured(openaiConfig);
  const linuxdoPolicy = resolveSignupPolicy(providers, 'linuxdo');
  const linuxdoConfig = linuxdoOauth.linuxdoConfig({ linuxdo: await getLinuxDoLoginConfig(db) });
  const linuxdo = providerAvailable('linuxdo', { edition, runtime, authMode })
    && linuxdoPolicy.enabled && linuxdoOauth.configured(linuxdoConfig);
  const discordPolicy = resolveSignupPolicy(providers, 'discord');
  const discordConfig = discordOauth.discordConfig({ discord: await getDiscordLoginConfig(db) });
  const discord = providerAvailable('discord', { edition, runtime, authMode })
    && discordPolicy.enabled && discordOauth.configured(discordConfig);
  const microsoftPolicy = resolveSignupPolicy(providers, 'microsoft');
  const microsoftConfig = microsoftOauth.microsoftConfig({ microsoft: await getMicrosoftLoginConfig(db) });
  const microsoft = providerAvailable('microsoft', { edition, runtime, authMode })
    && microsoftPolicy.enabled && microsoftOauth.configured(microsoftConfig);
  const qqPolicy = resolveSignupPolicy(providers, 'qq');
  const qqConfig = qqOauth.qqConfig({ qq: await getQQLoginConfig(db) });
  const qq = providerAvailable('qq', { edition, runtime, authMode })
    && qqPolicy.enabled && qqOauth.configured(qqConfig);
  const wechatPolicy = resolveSignupPolicy(providers, 'wechat');
  const wechatConfig = wechatOauth.wechatConfig({ wechat: await getWeChatLoginConfig(db) });
  const wechat = providerAvailable('wechat', { edition, runtime, authMode })
    && wechatPolicy.enabled && wechatOauth.configured(wechatConfig);
  const dingtalkPolicy = resolveSignupPolicy(providers, 'dingtalk');
  const dingtalkConfig = dingtalkOauth.dingtalkConfig({ dingtalk: await getDingTalkLoginConfig(db) });
  const dingtalk = providerAvailable('dingtalk', { edition, runtime, authMode })
    && dingtalkPolicy.enabled && dingtalkOauth.configured(dingtalkConfig);

  const feishuConfig = await getFeishuConfig();
  const feishu = providerAvailable('feishu', { edition, runtime, authMode })
    && methods.includes('feishu')
    && feishuConfig.enabled
    && Boolean(feishuConfig.appId && feishuConfig.appSecret);

  const passport = providerAvailable('passport', { edition, runtime, authMode })
    && methods.includes('passport')
    && hasPassportCredentials(config.passport || {});

  return {
    runtime,
    available: { github, claude, google, apple, x, openai, linuxdo, discord, microsoft, qq, wechat, dingtalk, feishu, passport },
    canBind: { github, claude, google, apple, x, openai, linuxdo, discord, microsoft, qq, wechat, dingtalk, feishu, passport: passport && runtime !== 'desktop-local' },
  };
}

function identityDetail(identity) {
  if (!identity) return null;
  const login = identity.metadata && typeof identity.metadata.login === 'string'
    ? identity.metadata.login
    : null;
  if (login) return `@${login}`;
  if (identity.provider_email) return identity.provider_email;
  if (identity.display_name) return identity.display_name;
  return identity.subject || null;
}

router.get('/', requireAuth, async (req, res) => {
  const userId = requireSession(req, res);
  if (!userId) return;
  try {
    const userResult = await pool.query(
      `SELECT id, github_id, feishu_open_id, passport_username, password_hash,
              (SELECT COUNT(*)::int FROM user_passkeys p WHERE p.user_id = users.id) AS passkey_count
         FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [userId]
    );
    if (!userResult.rows.length) return res.status(401).json({ error: '请先登录' });
    const user = userResult.rows[0];
    const identities = await listByUser(pool, userId);
    const byProvider = new Map(identities.map(item => [item.provider, item]));

    const states = await providerAvailability(pool);
    const methods = [
      ...(Number(user.passkey_count) > 0 ? ['passkey'] : []),
      ...(user.password_hash ? ['password'] : []),
      ...PROVIDERS.filter(item => byProvider.has(item.provider)
        || user[LEGACY_COLUMNS[item.provider]]).map(item => item.provider),
    ];

    const providers = PROVIDERS.map(({ provider, label }) => {
      const identity = byProvider.get(provider) || null;
      const legacy = user[LEGACY_COLUMNS[provider]] || null;
      const bound = Boolean(identity || legacy);
      const desktopPassport = provider === 'passport' && states.runtime === 'desktop-local';
      return {
        provider,
        label,
        available: states.available[provider] === true,
        canBind: states.canBind[provider] === true && !bound,
        bound,
        canUnbind: bound && methods.length > 1 && !desktopPassport,
        detail: identityDetail(identity) || (legacy ? String(legacy) : null),
      };
    });

    res.json({
      providers,
      loginMethods: {
        password: Boolean(user.password_hash),
        passkeys: Number(user.passkey_count) || 0,
        identities: methods.filter(method => !['password', 'passkey'].includes(method)).length,
      },
    });
  } catch (error) {
    Logger.error('[账号绑定] 读取状态失败:', error.message);
    res.status(500).json({ error: '读取账号绑定状态失败' });
  }
});

router.post('/:provider/unbind', requireAuth, async (req, res) => {
  const userId = requireSession(req, res);
  if (!userId) return;
  const provider = req.params.provider;
  const legacyColumn = LEGACY_COLUMNS[provider] || null;
  if (!PROVIDERS.some(item => item.provider === provider) || !UNBIND_ACTIONS[provider]) {
    return res.status(404).json({ error: '不支持解绑该账号类型' });
  }
  if (provider === 'passport' && process.env.CR_RUNTIME === 'desktop-local') {
    return res.status(409).json({ error: '本地桌面连接不支持解绑 PassPort', code: 'desktop_local_passport' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const userResult = await client.query(
      `SELECT id, username, is_admin, password_hash, github_id, feishu_open_id, passport_username
         FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [userId]
    );
    if (!userResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: '请先登录' });
    }
    const user = userResult.rows[0];
    const identityResult = await client.query(
      'SELECT id FROM user_identities WHERE user_id = $1 AND provider = $2 FOR UPDATE',
      [userId, provider]
    );

    if (!identityResult.rows.length && !(legacyColumn && user[legacyColumn])) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '当前账号未绑定该类型' });
    }

    const others = await client.query(
      'SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id = $1 AND provider <> $2',
      [userId, provider]
    );
    let passkeys = { rows: [{ n: 0 }] };
    try {
      passkeys = await client.query(
        'SELECT COUNT(*)::int AS n FROM user_passkeys WHERE user_id = $1',
        [userId]
      );
    } catch (error) {
      if (error?.code !== '42P01') throw error;
    }
    const hasOtherLegacy = PROVIDERS.some(item => item.provider !== provider
      && user[LEGACY_COLUMNS[item.provider]]);
    if (!user.password_hash && Number(passkeys.rows[0]?.n || 0) === 0
        && Number(others.rows[0]?.n || 0) === 0 && !hasOtherLegacy) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: '不能解绑最后一个登录方式',
        code: 'last_auth_method',
      });
    }

    await client.query(
      'DELETE FROM user_identities WHERE user_id = $1 AND provider = $2',
      [userId, provider]
    );
    if (legacyColumn) {
      await client.query(
        `UPDATE users SET ${legacyColumn} = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [userId]
      );
    }
    await client.query('COMMIT');

    logAction({
      userId: user.id,
      username: user.username,
      isAdmin: user.is_admin === true,
      action: UNBIND_ACTIONS[provider],
      resourceType: 'user',
      resourceId: String(user.id),
      description: `解绑 ${provider} 账号`,
      details: { provider },
      ip: req.ip,
      userAgent: req.get?.('user-agent') || null,
      status: 200,
    });
    return res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[账号绑定] 解绑失败:', error.message);
    return res.status(500).json({ error: '解绑账号失败' });
  } finally {
    client.release();
  }
});

module.exports = router;
