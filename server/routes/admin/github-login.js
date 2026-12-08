'use strict';

// 管理端子路由：GitHub 登录应用配置。clientSecret 只显示一次，落库前 AES-256-GCM 加密。
const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const { ACTIONS, logAction } = require('../../utils/audit-log');
const {
  MASKED_SECRET,
  getGithubLoginConfig,
  saveGithubLoginConfig,
  toPublicGithubConfig,
} = require('../../utils/github-login-config');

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
    res.json(toPublicGithubConfig(await getGithubLoginConfig(pool)));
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
  try {
    const previous = toPublicGithubConfig(await getGithubLoginConfig(pool));
    const saved = await saveGithubLoginConfig({
      clientId: typeof body.clientId === 'string' ? body.clientId : '',
      clientSecret: typeof body.clientSecret === 'string' ? body.clientSecret : MASKED_SECRET,
      redirectUri: typeof body.redirectUri === 'string' ? body.redirectUri : '',
    });
    audit(req, {
      status: 200,
      description: '更新 GitHub 登录配置',
      details: {
        previous,
        next: toPublicGithubConfig(saved),
        secretUpdated: typeof body.clientSecret === 'string' && body.clientSecret !== MASKED_SECRET && body.clientSecret !== '',
      },
    });
    res.json(toPublicGithubConfig(saved));
  } catch (error) {
    Logger.error('[GitHub 配置] 保存失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
