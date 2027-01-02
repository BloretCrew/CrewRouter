'use strict';

// 管理端子路由：GitHub Actions 按用户绑定模式的总开关与仓库白名单（存 settings 表，即时生效，不重启服务）。
// 注意：全局策略配置走 admin/settings.js 的 /github-actions-oidc，两者接口与设置键相互独立。

const express = require('express');
const router = express.Router();

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const config = require('../../config-loader');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const { ACTIONS, logAction } = require('../../utils/audit-log');
const store = require('../../utils/github-actions-bindings');
const githubOidc = require('../../utils/github-oidc');

router.get('/github-actions-bindings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const policy = await store.getAdminPolicy(pool);
    const legacy = githubOidc.getTrustPolicy(config);
    const baseUrl = store.publicBaseUrl(config, req);
    let boundCount = 0;
    let boundRepoCount = 0;
    try {
      await store.ensureGithubActionsBindingSchema(pool);
      const countResult = await pool.query(
        'SELECT count(*)::int AS total, count(DISTINCT lower(repository))::int AS repos FROM github_actions_bindings'
      );
      boundCount = countResult.rows[0]?.total || 0;
      boundRepoCount = countResult.rows[0]?.repos || 0;
    } catch (error) {
      if (error.code !== '42P01') throw error;
    }
    res.json({
      enabled: policy.enabled === true,
      allowedRepositories: policy.allowedRepositories,
      updatedAt: policy.updatedAt,
      source: 'settings',
      publicOrigin: baseUrl,
      audience: baseUrl ? store.audienceFor(baseUrl) : '',
      legacyConfigEnabled: Boolean(legacy),
      boundCount,
      boundRepoCount,
    });
  } catch (error) {
    Logger.error('[GitHub Actions OIDC] 读取配置失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/github-actions-bindings', requireAuth, requireAdmin, async (req, res) => {
  const body = req.body || {};
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled 必须是布尔值' });
  }
  if (body.allowedRepositories !== undefined
      && !(Array.isArray(body.allowedRepositories) || typeof body.allowedRepositories === 'string')) {
    return res.status(400).json({ error: 'allowedRepositories 必须是字符串数组或逗号分隔字符串' });
  }
  try {
    const previous = await store.getAdminPolicy(pool);
    const saved = await store.saveAdminPolicy(pool, body);
    logAction({
      userId: req.authUser?.id ?? null,
      username: req.authUser?.username || '系统',
      isAdmin: true,
      action: ACTIONS.ADMIN_SETTINGS || 'admin.settings',
      resourceType: 'settings',
      resourceId: store.POLICY_KEY,
      description: `${saved.enabled ? '开启' : '关闭'} GitHub Actions 按用户绑定换 token`,
      details: { previous, next: saved },
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      status: 200,
    }).catch(() => {});
    res.json({ ...saved, source: 'settings' });
  } catch (error) {
    Logger.error('[GitHub Actions OIDC] 保存配置失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
