'use strict';

// 用户端：查看 / 新增 / 删除本人的 GitHub Actions 仓库模型绑定。
// 支持浏览器会话（console:read / console:write CSRF）与最小权限 OAuth scope `github_actions:manage`。

const express = require('express');
const router = express.Router();

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const config = require('../../config-loader');
const { requireAuth } = require('../../middleware/auth');
const { ACTIONS, logAction } = require('../../utils/audit-log');
const store = require('../../utils/github-actions-bindings');

function actorUserId(req) {
  return req.authUser?.id ?? req.session?.user?.id ?? null;
}

router.get('/github-actions-bindings', requireAuth, async (req, res) => {
  try {
    const userId = actorUserId(req);
    if (!userId) return res.status(401).json({ error: '请先登录' });
    const policy = await store.getAdminPolicy(pool);
    const data = await store.listUserBindings(pool, userId);
    const baseUrl = store.publicBaseUrl(config, req);
    return res.json({
      ...data,
      serverEnabled: policy.enabled === true,
      allowedRepositories: policy.allowedRepositories,
      oauthClientId: 'blora-github-actions',
      crewrouterBaseUrl: baseUrl,
      oidcAudience: baseUrl ? store.audienceFor(baseUrl) : '',
    });
  } catch (error) {
    Logger.error('[GitHub Actions 绑定] 读取失败:', error.message);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/github-actions-bindings', requireAuth, async (req, res) => {
  try {
    const userId = actorUserId(req);
    if (!userId) return res.status(401).json({ error: '请先登录' });
    const saved = await store.upsertUserBinding(pool, userId, req.body || {});
    logAction({
      userId,
      username: req.authUser?.username || req.session?.user?.username || '用户',
      isAdmin: false,
      action: ACTIONS.API_KEY_UPDATE || 'user.github_actions_bind',
      resourceType: 'github_actions_binding',
      resourceId: String(saved.id),
      description: `绑定 GitHub Actions 仓库 ${saved.repository} 到本人模型额度`,
      details: { repository: saved.repository, apiKeyId: saved.api_key_id, workflowPath: saved.workflow_path },
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      status: 200,
    }).catch(() => {});
    const data = await store.listUserBindings(pool, userId);
    const binding = data.bindings.find(item => item.id === Number(saved.id)) || null;
    res.json({ binding, bindings: data.bindings });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
    Logger.error('[GitHub Actions 绑定] 保存失败:', error.message);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.delete('/github-actions-bindings/:id', requireAuth, async (req, res) => {
  try {
    const userId = actorUserId(req);
    if (!userId) return res.status(401).json({ error: '请先登录' });
    const removed = await store.deleteUserBinding(pool, userId, req.params.id);
    if (!removed) return res.status(404).json({ error: '绑定不存在' });
    logAction({
      userId,
      username: req.authUser?.username || req.session?.user?.username || '用户',
      isAdmin: false,
      action: ACTIONS.API_KEY_UPDATE || 'user.github_actions_unbind',
      resourceType: 'github_actions_binding',
      resourceId: String(req.params.id),
      description: '删除 GitHub Actions 仓库模型绑定',
      details: { bindingId: Number(req.params.id) },
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      status: 200,
    }).catch(() => {});
    res.json({ success: true });
  } catch (error) {
    Logger.error('[GitHub Actions 绑定] 删除失败:', error.message);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
