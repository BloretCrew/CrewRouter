'use strict';

// 管理端子路由：Google、Apple、X、ChatGPT 与 LinuxDo 登录应用配置。
const express = require('express');
const router = express.Router();
const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const { ACTIONS, logAction } = require('../../utils/audit-log');
const { getAuthProviders, mergeDeep, DEFAULT_AUTH_PROVIDERS } = require('../../services/account/config');
const { MASKED_SECRET, isValidRedirectUri, isValidAppleRedirectUri } = require('../../utils/oauth-login-config');
const google = require('../../utils/google-login-config');
const apple = require('../../utils/apple-login-config');
const x = require('../../utils/x-login-config');
const openai = require('../../utils/openai-login-config');
const linuxdo = require('../../utils/linuxdo-login-config');
const discord = require('../../utils/discord-login-config');
const microsoft = require('../../utils/microsoft-login-config');
const qq = require('../../utils/qq-login-config');
const wechat = require('../../utils/wechat-login-config');
const dingtalk = require('../../utils/dingtalk-login-config');

const PROVIDERS = {
  google: { label: 'Google', route: '/google-login', action: ACTIONS.ADMIN_GOOGLE, get: google.getGoogleLoginConfig, save: google.saveGoogleLoginConfig, view: google.toPublicGoogleConfig, redirect: google.buildRedirectUri, fields: google.FIELDS, requiredFields: google.REQUIRED_FIELDS, httpsRedirect: false },
  apple: { label: 'Apple', route: '/apple-login', action: ACTIONS.ADMIN_APPLE, get: apple.getAppleLoginConfig, save: apple.saveAppleLoginConfig, view: apple.toPublicAppleConfig, redirect: apple.buildRedirectUri, fields: apple.FIELDS, requiredFields: apple.REQUIRED_FIELDS, httpsRedirect: true },
  x: { label: 'X', route: '/x-login', action: ACTIONS.ADMIN_X, get: x.getXLoginConfig, save: x.saveXLoginConfig, view: x.toPublicXConfig, redirect: x.buildRedirectUri, fields: x.FIELDS, requiredFields: x.REQUIRED_FIELDS, httpsRedirect: false },
  openai: { label: 'ChatGPT', route: '/openai-login', action: ACTIONS.ADMIN_OPENAI, get: openai.getOpenAILoginConfig, save: openai.saveOpenAILoginConfig, view: openai.toPublicOpenAIConfig, redirect: openai.buildRedirectUri, fields: openai.FIELDS, requiredFields: openai.REQUIRED_FIELDS, httpsRedirect: false },
  linuxdo: { label: 'LinuxDo', route: '/linuxdo-login', action: ACTIONS.ADMIN_LINUXDO, get: linuxdo.getLinuxDoLoginConfig, save: linuxdo.saveLinuxDoLoginConfig, view: linuxdo.toPublicLinuxDoConfig, redirect: linuxdo.buildRedirectUri, fields: linuxdo.FIELDS, requiredFields: linuxdo.REQUIRED_FIELDS, httpsRedirect: false },
  discord: { label: 'Discord', route: '/discord-login', action: ACTIONS.ADMIN_DISCORD, get: discord.getDiscordLoginConfig, save: discord.saveDiscordLoginConfig, view: discord.toPublicDiscordConfig, redirect: discord.buildRedirectUri, fields: discord.FIELDS, requiredFields: discord.REQUIRED_FIELDS, httpsRedirect: false },
  microsoft: { label: 'Microsoft', route: '/microsoft-login', action: ACTIONS.ADMIN_MICROSOFT, get: microsoft.getMicrosoftLoginConfig, save: microsoft.saveMicrosoftLoginConfig, view: microsoft.toPublicMicrosoftConfig, redirect: microsoft.buildRedirectUri, fields: microsoft.FIELDS, requiredFields: microsoft.REQUIRED_FIELDS, httpsRedirect: false },
  qq: { label: 'QQ', route: '/qq-login', action: ACTIONS.ADMIN_QQ, get: qq.getQQLoginConfig, save: qq.saveQQLoginConfig, view: qq.toPublicQQConfig, redirect: qq.buildRedirectUri, fields: qq.FIELDS, requiredFields: qq.REQUIRED_FIELDS, httpsRedirect: false },
  wechat: { label: '微信', route: '/wechat-login', action: ACTIONS.ADMIN_WECHAT, get: wechat.getWeChatLoginConfig, save: wechat.saveWeChatLoginConfig, view: wechat.toPublicWeChatConfig, redirect: wechat.buildRedirectUri, fields: wechat.FIELDS, requiredFields: wechat.REQUIRED_FIELDS, httpsRedirect: false },
  dingtalk: { label: '钉钉', route: '/dingtalk-login', action: ACTIONS.ADMIN_DINGTALK, get: dingtalk.getDingTalkLoginConfig, save: dingtalk.saveDingTalkLoginConfig, view: dingtalk.toPublicDingTalkConfig, redirect: dingtalk.buildRedirectUri, fields: dingtalk.FIELDS, requiredFields: dingtalk.REQUIRED_FIELDS, httpsRedirect: false },
};

async function setEnabled(provider, enabled) {
  const current = await getAuthProviders(pool);
  const next = mergeDeep(DEFAULT_AUTH_PROVIDERS, current);
  next[provider] = { ...(next[provider] || {}), enabled: enabled === true };
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('auth_providers', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = CURRENT_TIMESTAMP`,
    [JSON.stringify(next)]
  );
}

function mergeCandidate(provider, current, body) {
  const item = PROVIDERS[provider];
  const candidate = {};
  for (const field of item.fields) {
    const provided = typeof body[field.key] === 'string' ? body[field.key].trim() : '';
    const keepSecret = field.secret && (!provided || provided === MASKED_SECRET);
    candidate[field.key] = !field.secret && !provided || keepSecret ? (current[field.key] || '') : provided;
  }
  return candidate;
}

function validate(provider, body, current) {
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return 'enabled 必须是布尔值';
  const item = PROVIDERS[provider];
  for (const field of item.fields) {
    if (body[field.key] !== undefined && typeof body[field.key] !== 'string') return `${field.key} 必须是字符串`;
  }
  const validRedirect = (value) => provider === 'apple'
    ? isValidAppleRedirectUri(value)
    : isValidRedirectUri(value, { httpsOnly: item.httpsRedirect });
  const invalidRedirectMessage = provider === 'apple'
    ? `${item.label} 回调地址必须是有效的 HTTPS 域名地址`
    : item.httpsRedirect
      ? `${item.label} 回调地址必须是有效的 HTTPS 地址`
      : `${item.label} 回调地址格式无效`;
  if (typeof body.redirectUri === 'string' && body.redirectUri.trim()
      && !validRedirect(body.redirectUri.trim())) {
    return invalidRedirectMessage;
  }
  if (body.enabled !== true) return null;
  const candidate = mergeCandidate(provider, current || {}, body);
  if (item.requiredFields.some(key => !candidate[key])) return `启用 ${item.label} 登录前必须填写完整配置`;
  if (!validRedirect(candidate.redirectUri)) {
    return invalidRedirectMessage;
  }
  return null;
}

function register(provider) {
  const item = PROVIDERS[provider];
  router.get(item.route, requireAuth, requireAdmin, async (req, res) => {
    try {
      const view = item.view(await item.get(pool), req);
      const providers = await getAuthProviders(pool);
      if (!view.configuredRedirectUri) view.redirectUri = item.redirect(req);
      view.enabled = providers[provider]?.enabled === true;
      res.json(view);
    } catch (error) {
      Logger.error(`[${item.label} 配置] 读取失败:`, error);
      res.status(500).json({ error: '服务器错误' });
    }
  });

  router.put(item.route, requireAuth, requireAdmin, async (req, res) => {
    const body = req.body || {};
    try {
      const current = await item.get(pool);
      const invalid = validate(provider, body, current);
      if (invalid) return res.status(400).json({ error: invalid });
      const previous = item.view(current, req);
      const input = {};
      for (const field of item.fields) input[field.key] = typeof body[field.key] === 'string' ? body[field.key] : '';
      const saved = await item.save(input, pool);
      if (typeof body.enabled === 'boolean') await setEnabled(provider, body.enabled);
      const currentUser = req.authUser || req.session?.user || {};
      logAction({
        userId: currentUser.id ?? null,
        username: currentUser.username || '系统',
        isAdmin: true,
        action: item.action,
        resourceType: 'settings',
        resourceId: `${provider}_login`,
        description: `更新 ${item.label} 登录配置`,
        details: {
          previous,
          next: item.view(saved, req),
          secretUpdated: item.fields.some(field => field.secret
            && typeof body[field.key] === 'string' && body[field.key] !== '' && body[field.key] !== MASKED_SECRET),
        },
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        status: 200,
      }).catch(() => {});
      const view = item.view(saved, req);
      if (!view.configuredRedirectUri) view.redirectUri = item.redirect(req);
      const providers = await getAuthProviders(pool);
      view.enabled = providers[provider]?.enabled === true;
      res.json(view);
    } catch (error) {
      Logger.error(`[${item.label} 配置] 保存失败:`, error);
      res.status(500).json({ error: '服务器错误' });
    }
  });
}

for (const provider of Object.keys(PROVIDERS)) register(provider);

module.exports = router;
