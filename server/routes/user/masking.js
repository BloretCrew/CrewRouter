'use strict';

// 用户端 子路由：masking
// 每个用户都可以为自己的 API Key 保存个人隐私脱敏设置；未保存时跟随管理员全局设置。
// 单 Key 的强制启用 / 强制关闭仍由 PUT /api-keys/:id/mask-mode 控制。

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, auditMiddleware } = require('../../utils/audit-log');
const {
  getMaskingConfig,
  validateConfig,
  parseUserConfig,
  MASKING_META,
} = require('../../utils/masking/config');
const { previewText } = require('../../utils/masking/mask');
const { invalidateUserApiKeyCache } = require('../gateway/api-key-cache');

const MAX_PREVIEW_TEXT = 200000;

async function readUserMaskingConfig(userId) {
  const result = await pool.query('SELECT masking_config FROM users WHERE id = $1', [userId]);
  if (!result.rows.length) return null;
  return parseUserConfig(result.rows[0].masking_config);
}

async function loadUserAndGlobal(userId) {
  const [{ config: globalConfig }, userConfig] = await Promise.all([
    getMaskingConfig(),
    readUserMaskingConfig(userId),
  ]);
  return { globalConfig, userConfig };
}

function maskingPayload({ globalConfig, userConfig }) {
  const baseConfig = userConfig || globalConfig;
  return {
    success: true,
    personalized: userConfig != null,
    config: baseConfig,
    global: { enabled: globalConfig.enabled === true },
    effectiveEnabled: baseConfig.enabled === true,
    meta: MASKING_META,
  };
}

function invalidateUserMaskingCache(userId) {
  try { invalidateUserApiKeyCache(userId); } catch (error) {
    Logger.warn('[用户隐私脱敏] 刷新 Key 缓存失败:', error.message);
  }
}

// 读取个人隐私脱敏设置（未保存个人设置时返回管理员全局设置作为编辑起点）
router.get('/masking', requireAuth, async (req, res) => {
  try {
    const data = await loadUserAndGlobal(req.authUser.id);
    res.json(maskingPayload(data));
  } catch (error) {
    Logger.error('[用户隐私脱敏] 读取设置失败:', error);
    res.status(500).json({ error: '读取隐私脱敏设置失败' });
  }
});

// 保存个人隐私脱敏设置（仅影响当前用户自己的 API Key）
router.put('/masking', requireAuth, auditMiddleware(ACTIONS.USER_MASKING, {
  resourceType: 'user',
  descriptionFrom: (req) => `更新个人隐私脱敏设置（${(req.body?.config ?? req.body)?.enabled === true ? '开启' : '关闭'}）`,
  detailsFrom: (req) => ({ enabled: (req.body?.config ?? req.body)?.enabled === true }),
}), async (req, res) => {
  try {
    const raw = req.body?.config ?? req.body;
    const { config, errors } = validateConfig(raw);
    if (errors.length) {
      return res.status(400).json({ error: '隐私脱敏配置校验失败', errors });
    }
    await pool.query(
      'UPDATE users SET masking_config = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
      [req.authUser.id, JSON.stringify(config)]
    );
    invalidateUserMaskingCache(req.authUser.id);
    const { config: globalConfig } = await getMaskingConfig();
    res.json({
      success: true,
      personalized: true,
      config,
      global: { enabled: globalConfig.enabled === true },
      effectiveEnabled: config.enabled === true,
      meta: MASKING_META,
    });
  } catch (error) {
    Logger.error('[用户隐私脱敏] 保存设置失败:', error);
    res.status(500).json({ error: '保存隐私脱敏设置失败' });
  }
});

// 清除个人设置，恢复跟随管理员全局设置
router.delete('/masking', requireAuth, auditMiddleware(ACTIONS.USER_MASKING, {
  resourceType: 'user',
  descriptionFrom: () => '恢复个人隐私脱敏为跟随管理员全局设置',
}), async (req, res) => {
  try {
    await pool.query(
      'UPDATE users SET masking_config = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
      [req.authUser.id]
    );
    invalidateUserMaskingCache(req.authUser.id);
    const { config: globalConfig } = await getMaskingConfig();
    res.json({
      success: true,
      personalized: false,
      config: globalConfig,
      global: { enabled: globalConfig.enabled === true },
      effectiveEnabled: globalConfig.enabled === true,
      meta: MASKING_META,
    });
  } catch (error) {
    Logger.error('[用户隐私脱敏] 重置设置失败:', error);
    res.status(500).json({ error: '重置隐私脱敏设置失败' });
  }
});

// 预览一段文本会如何被脱敏（不写入内存值表，不影响线上请求）
router.post('/masking/preview', requireAuth, async (req, res) => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    if (text.length > MAX_PREVIEW_TEXT) {
      return res.status(400).json({ error: '预览文本过长（最多 200000 字符）' });
    }
    let effectiveConfig = req.body?.config;
    if (!effectiveConfig || typeof effectiveConfig !== 'object') {
      const data = await loadUserAndGlobal(req.authUser.id);
      effectiveConfig = data.userConfig || data.globalConfig;
    }
    const { config } = validateConfig(effectiveConfig);
    const result = previewText(text, { ...config, enabled: true });
    const hits = (result.hits || []).map((hit) => ({
      kind: hit.kind,
      action: hit.action,
      head: hit.head,
      len: hit.len,
      placeholder: hit.placeholder || null,
      start: hit.start,
      end: hit.end,
    }));
    res.json({ success: true, masked: result.masked, hits });
  } catch (error) {
    Logger.error('[用户隐私脱敏] 预览失败:', error);
    res.status(500).json({ error: '预览失败' });
  }
});

module.exports = router;
