'use strict';

// 管理端子路由：GitHub 登录应用配置。clientSecret 只显示一次，落库前 AES-256-GCM 加密。
const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const { ACTIONS, logAction } = require('../../utils/audit-log');
const { getAuthProviders, mergeDeep, DEFAULT_AUTH_PROVIDERS } = require('../../services/account/config');
const { normalizeStringList, SIGNUP_MODES } = require('../../services/account/signup-policy');
const { buildRedirectUri, isValidRedirectUri } = require('../../utils/oauth-login-config');
const {
  MASKED_SECRET,
  getGithubLoginConfig,
  saveGithubLoginConfig,
  toPublicGithubConfig,
} = require('../../utils/github-login-config');

async function updateGithubProviders(body, current) {
  const next = mergeDeep(DEFAULT_AUTH_PROVIDERS, current);
  const github = { ...(next.github || {}) };
  let changed = false;
  if (typeof body.enabled === 'boolean' && github.enabled !== body.enabled) {
    github.enabled = body.enabled;
    changed = true;
  }
  if (typeof body.signup === 'string' && github.signup !== body.signup) {
    github.signup = body.signup;
    changed = true;
  }
  if (Array.isArray(body.allowedOrganizations)) {
    const organizations = normalizeStringList(body.allowedOrganizations);
    if (JSON.stringify(github.allowed_organizations || []) !== JSON.stringify(organizations)) {
      github.allowed_organizations = organizations;
      changed = true;
    }
  }
  if (!changed) return next;
  next.github = github;
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('auth_providers', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = CURRENT_TIMESTAMP`,
    [JSON.stringify(next)]
  );
  return next;
}

function configuredView(cfg, providers, req) {
  const view = toPublicGithubConfig(cfg);
  view.enabled = providers.github?.enabled === true;
  view.configured = Boolean(view.clientId && view.hasClientSecret && view.redirectUri);
  view.clientSecretConfigured = view.hasClientSecret;
  view.signup = providers.github?.signup || DEFAULT_AUTH_PROVIDERS.github.signup;
  view.allowedOrganizations = normalizeStringList(providers.github?.allowed_organizations);
  if (!view.redirectUri) view.redirectUri = buildRedirectUri(req, 'github');
  return view;
}

function audit(req, { status, description, details }) {
  const actor = req.authUser || req.session?.user || {};
  logAction({
    userId: actor.id ?? null,
    username: actor.username || '系统',
    isAdmin: true,
    action: ACTIONS.ADMIN_GITHUB,
    resourceType: 'settings',
    resourceId: 'github_login',
    description,
    details,
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    status,
  }).catch(() => {});
}

router.get('/github-login', requireAuth, requireAdmin, async (req, res) => {
  try {
    const cfg = await getGithubLoginConfig(pool);
    const providers = await getAuthProviders(pool);
    res.json(configuredView(cfg, providers, req));
  } catch (error) {
    Logger.error('[GitHub 配置] 读取失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/github-login', requireAuth, requireAdmin, async (req, res) => {
  const body = req.body || {};
  if (body.clientId !== undefined && typeof body.clientId !== 'string') {
    return res.status(400).json({ error: 'clientId 必须是字符串' });
  }
  if (body.redirectUri !== undefined && typeof body.redirectUri !== 'string') {
    return res.status(400).json({ error: 'redirectUri 必须是字符串' });
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled 必须是布尔值' });
  }
  if (body.signup !== undefined && !SIGNUP_MODES.has(body.signup)) {
    return res.status(400).json({ error: 'signup 必须是 auto、invite 或 closed' });
  }
  if (body.allowedOrganizations !== undefined
      && (!Array.isArray(body.allowedOrganizations)
        || body.allowedOrganizations.some(item => typeof item !== 'string'))) {
    return res.status(400).json({ error: 'allowedOrganizations 必须是字符串数组' });
  }
  try {
    const current = await getGithubLoginConfig(pool);
    const providers = await getAuthProviders(pool);
    const previous = configuredView(current, providers, req);
    const candidate = {
      clientId: typeof body.clientId === 'string' ? body.clientId.trim() : previous.clientId,
      clientSecret: typeof body.clientSecret === 'string' ? body.clientSecret.trim() : MASKED_SECRET,
      redirectUri: typeof body.redirectUri === 'string' ? body.redirectUri.trim() : previous.redirectUri,
    };
    const hasSecret = Boolean(candidate.clientSecret && candidate.clientSecret !== MASKED_SECRET) || previous.hasClientSecret;
    if (body.redirectUri !== undefined && candidate.redirectUri && !isValidRedirectUri(candidate.redirectUri)) {
      return res.status(400).json({ error: 'GitHub 回调地址格式无效' });
    }
    if (body.enabled === true && (!candidate.clientId || !hasSecret || !candidate.redirectUri)) {
      return res.status(400).json({ error: '启用 GitHub 登录前必须填写完整配置' });
    }
    if (body.enabled === true && !isValidRedirectUri(candidate.redirectUri)) {
      return res.status(400).json({ error: 'GitHub 回调地址格式无效' });
    }
    const saved = await saveGithubLoginConfig({
      clientId: candidate.clientId,
      clientSecret: typeof body.clientSecret === 'string' ? body.clientSecret : MASKED_SECRET,
      redirectUri: candidate.redirectUri,
    });
    const nextProviders = await updateGithubProviders(body, providers);
    const nextView = configuredView(saved, nextProviders, req);
    audit(req, {
      status: 200,
      description: '更新 GitHub 登录配置',
      details: {
        previous,
        next: nextView,
        secretUpdated: typeof body.clientSecret === 'string' && body.clientSecret !== MASKED_SECRET && body.clientSecret !== '',
      },
    });
    res.json(nextView);
  } catch (error) {
    Logger.error('[GitHub 配置] 保存失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
