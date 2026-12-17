'use strict';

// 管理端子路由：Claude 登录应用配置。clientSecret 只显示一次，落库前 AES-256-GCM 加密。
const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const { ACTIONS, logAction } = require('../../utils/audit-log');
const { getAuthProviders, mergeDeep, DEFAULT_AUTH_PROVIDERS } = require('../../services/account/config');
const {
  MASKED_SECRET,
  buildRedirectUri,
  getClaudeLoginConfig,
  saveClaudeLoginConfig,
  toPublicClaudeConfig,
} = require('../../utils/claude-login-config');

async function setClaudeEnabled(enabled) {
  const current = await getAuthProviders(pool);
  const next = mergeDeep(DEFAULT_AUTH_PROVIDERS, current);
  next.claude = { ...(next.claude || {}), enabled: enabled === true };
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('auth_providers', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = CURRENT_TIMESTAMP`,
    [JSON.stringify(next)]
  );
}

function audit(req, { status, description, details }) {
  const actor = req.authUser || req.session?.user || {};
  logAction({
    userId: actor.id ?? null,
    username: actor.username || '系统',
    isAdmin: true,
    action: ACTIONS.ADMIN_CLAUDE,
    resourceType: 'settings',
    resourceId: 'claude_login',
    description,
    details,
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    status,
  }).catch(() => {});
}

router.get('/claude-login', requireAuth, requireAdmin, async (req, res) => {
  try {
    const view = toPublicClaudeConfig(await getClaudeLoginConfig(pool), req);
    if (!view.configuredRedirectUri) view.redirectUri = buildRedirectUri(req);
    const providers = await getAuthProviders(pool);
    view.enabled = providers.claude?.enabled === true;
    res.json(view);
  } catch (error) {
    Logger.error('[Claude 配置] 读取失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/claude-login', requireAuth, requireAdmin, async (req, res) => {
  const body = req.body || {};
  if (body.clientId !== undefined && typeof body.clientId !== 'string') {
    return res.status(400).json({ error: 'clientId 必须是字符串' });
  }
  if (body.redirectUri !== undefined && typeof body.redirectUri !== 'string') {
    return res.status(400).json({ error: 'redirectUri 必须是字符串' });
  }
  try {
    const previous = toPublicClaudeConfig(await getClaudeLoginConfig(pool), req);
    const saved = await saveClaudeLoginConfig({
      clientId: typeof body.clientId === 'string' ? body.clientId : '',
      clientSecret: typeof body.clientSecret === 'string' ? body.clientSecret : MASKED_SECRET,
      redirectUri: typeof body.redirectUri === 'string' ? body.redirectUri : '',
    });
    if (typeof body.enabled === 'boolean') await setClaudeEnabled(body.enabled);
    audit(req, {
      status: 200,
      description: '更新 Claude 登录配置',
      details: {
        previous,
        next: toPublicClaudeConfig(saved, req),
        secretUpdated: typeof body.clientSecret === 'string' && body.clientSecret !== MASKED_SECRET && body.clientSecret !== '',
      },
    });
    const view = toPublicClaudeConfig(saved, req);
    if (!view.configuredRedirectUri) view.redirectUri = buildRedirectUri(req);
    const providers = await getAuthProviders(pool);
    view.enabled = providers.claude?.enabled === true;
    res.json(view);
  } catch (error) {
    Logger.error('[Claude 配置] 保存失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
