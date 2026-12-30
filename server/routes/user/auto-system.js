'use strict';

// 用户端自动系统：状态/开关/偏好/刷新/复制。系统托管快捷指令由 utils/auto-group 管理。

const express = require('express');
const router = express.Router();
const { pool } = require('../../models/database');
const { requireAuth } = require('../../middleware/auth');
const Logger = require('../../logger');
const {
  AUTO_STRATEGIES,
  AUTO_VARIANT_KINDS,
  normalizeVariant,
  getAutoGroupState,
  updateAutoPreferences,
  refreshAutoGroup,
  copyAutoGroup,
} = require('../../utils/auto-group');

function validStrategy(value) {
  return AUTO_STRATEGIES.includes(String(value || '').trim().toLowerCase());
}

function validVariant(value) {
  if (value === undefined || value === null || value === '') return true;
  return AUTO_VARIANT_KINDS.includes(String(value).trim().toLowerCase());
}

router.get('/auto-system', requireAuth, async (req, res) => {
  try {
    const force = req.query.force === '1' || req.query.force === 'true';
    const state = await getAutoGroupState(pool, req.authUser.id, { refresh: true, force });
    res.json({ success: true, auto_system: state });
  } catch (error) {
    Logger.error('[自动系统] 获取状态错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.patch('/auto-system', requireAuth, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.variant !== undefined && !validVariant(body.variant)) {
      return res.status(400).json({ error: `自动组合类型必须是 ${AUTO_VARIANT_KINDS.join(' / ')} 之一` });
    }
    if (body.strategy !== undefined && !validStrategy(body.strategy)) {
      return res.status(400).json({ error: `路由策略必须是 ${AUTO_STRATEGIES.join(' / ')} 之一` });
    }
    const patch = {};
    if (body.variant !== undefined) patch.variant = normalizeVariant(body.variant);
    if (body.enabled !== undefined) patch.enabled = body.enabled !== false;
    if (body.strategy !== undefined) patch.strategy = String(body.strategy).trim().toLowerCase();
    if (body.rules_enabled !== undefined) patch.rules_enabled = body.rules_enabled !== false;
    if (body.rulesEnabled !== undefined) patch.rules_enabled = body.rulesEnabled !== false;
    if (body.stays !== undefined) patch.stays = body.stays === 'session' || body.stays === true;
    const state = await updateAutoPreferences(pool, req.authUser.id, patch, { variant: patch.variant || 'main' });
    res.json({ success: true, auto_system: state });
  } catch (error) {
    Logger.error('[自动系统] 更新设置错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/auto-system/refresh', requireAuth, async (req, res) => {
  try {
    const state = await refreshAutoGroup(pool, req.authUser.id, { force: true });
    res.json({ success: true, auto_system: state });
  } catch (error) {
    Logger.error('[自动系统] 刷新错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/auto-system/copy', requireAuth, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.variant !== undefined && !validVariant(body.variant)) {
      return res.status(400).json({ error: `自动组合类型必须是 ${AUTO_VARIANT_KINDS.join(' / ')} 之一` });
    }
    const result = await copyAutoGroup(pool, req.authUser.id, { variant: body.variant ? normalizeVariant(body.variant) : 'main' });
    if (result.status && result.status !== 200) {
      return res.status(result.status).json({ error: result.error || '复制失败' });
    }
    res.json({ success: true, id: result.id, ref: result.ref, name: result.name, members: result.members, variant: result.variant });
  } catch (error) {
    Logger.error('[自动系统] 复制错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
