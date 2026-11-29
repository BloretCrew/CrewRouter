'use strict';

// 管理端 子路由：feishu

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const {
  getFeishuConfig,
  saveFeishuConfig,
  toPublicAdminView,
  MASKED_SECRET,
} = require('../../utils/feishu-config');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');

// 更新飞书登录配置
router.put('/feishu-login', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_FEISHU, {
  resourceType: 'system',
  descriptionFrom: (req) => '更新飞书登录配置',
}), async (req, res) => {
  try {
    const { enabled, appId, appSecret, tenantKey } = req.body || {};
    const wantEnabled = enabled === true;
    const nextAppId = (appId || '').trim();
    const secretProvided = !!(appSecret && appSecret !== MASKED_SECRET);

    if (wantEnabled) {
      if (!nextAppId) {
        return res.status(400).json({ error: '启用飞书登录时必须填写 App ID' });
      }
      const current = await getFeishuConfig();
      if (!secretProvided && !current.appSecret) {
        return res.status(400).json({ error: '启用飞书登录时必须填写 App Secret' });
      }
    }

    const saved = await saveFeishuConfig({
      enabled: wantEnabled,
      appId: nextAppId,
      appSecret: secretProvided ? appSecret : MASKED_SECRET,
      tenantKey: (tenantKey || '').trim(),
    });

    Logger.info(
      `[飞书配置] 管理员 ${req.authUser?.username} 更新飞书登录配置: ` +
      `enabled=${saved.enabled}, appId=${saved.appId ? saved.appId.slice(0, 8) + '…' : '(空)'}, ` +
      `secretUpdated=${secretProvided}, tenantKey=${saved.tenantKey ? '已设置' : '未设置'}`
    );

    res.json({ success: true, ...toPublicAdminView({ ...saved, source: 'settings' }, req) });
  } catch (error) {
    Logger.error('[飞书配置] 更新失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ========== 兑换码管理 ==========
// 获取兑换码列表
router.get('/redemption-codes', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT rc.*, u.username AS created_by_name,
              (SELECT COUNT(*) FROM redemption_code_uses rcu WHERE rcu.code_id = rc.id) AS actual_uses
       FROM redemption_codes rc
       LEFT JOIN users u ON u.id = rc.created_by
       ORDER BY rc.created_at DESC`
    );
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取兑换码列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
