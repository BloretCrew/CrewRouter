'use strict';

// 管理端子路由：账号与开户配置（account_onboarding）。
// GET 返回当前配置，PUT 校验并保存规范化后的初始余额配置，变更写入审计。

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const { ACTIONS, logAction } = require('../../utils/audit-log');
const { getAccountOnboarding, validateAccountOnboarding } = require('../../services/account/config');

function currentActor(req) {
  return req.authUser || req.session?.user || {};
}

function audit(req, { status, description, details }) {
  const actor = currentActor(req);
  logAction({
    userId: actor.id ?? null,
    username: actor.username || '系统',
    isAdmin: true,
    action: ACTIONS.ADMIN_ACCOUNT_SETTINGS,
    resourceType: 'settings',
    resourceId: 'account_onboarding',
    description,
    details,
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    status,
  }).catch(() => {});
}

router.get('/account-settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json(await getAccountOnboarding(pool));
  } catch (error) {
    Logger.error('[账号开户设置] 读取失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/account-settings', requireAuth, requireAdmin, async (req, res) => {
  const validation = validateAccountOnboarding(req.body);
  if (!validation.ok) {
    audit(req, {
      status: 400,
      description: '账号开户设置校验失败',
      details: { error: validation.error },
    });
    return res.status(400).json({ error: validation.error, code: 'invalid_account_settings' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const previousResult = await client.query('SELECT value FROM settings WHERE key = $1 FOR UPDATE', ['account_onboarding']);
    const previous = previousResult.rows[0]?.value ?? null;
    await client.query(
      `INSERT INTO settings (key, value) VALUES ('account_onboarding', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = CURRENT_TIMESTAMP`,
      [JSON.stringify(validation.value)]
    );
    await client.query('COMMIT');
    audit(req, {
      status: 200,
      description: '更新账号开户设置',
      details: { previous, next: validation.value },
    });
    res.json(validation.value);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[账号开户设置] 保存失败:', error);
    res.status(500).json({ error: '服务器错误' });
  } finally {
    client.release();
  }
});

module.exports = router;
