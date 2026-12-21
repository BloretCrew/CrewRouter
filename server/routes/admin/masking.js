'use strict';

// 管理端 子路由：隐私脱敏（masking）
// GET  /api/admin/masking           读取配置
// PUT  /api/admin/masking           保存配置（校验自定义规则等）
// POST /api/admin/masking/preview   预览一段文本会如何被脱敏（不写入内存值表）

const express = require('express');

const router = express.Router();
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, auditMiddleware } = require('../../utils/audit-log');
const {
  getMaskingConfig,
  validateConfig,
  saveMaskingConfig,
  invalidateMaskingConfigCache,
  DEFAULT_CONFIG,
} = require('../../utils/masking/config');
const { previewText, resolveEffective } = require('../../utils/masking/mask');
const { SECRET_KINDS, PERSONAL_CATEGORIES } = require('../../utils/masking/rules');
const { hint } = require('../../utils/masking/placeholders');

// 配置元数据供前端渲染（类型、分类、上限）
const MASKING_META = {
  maxRules: 32,
  maxRulePrefix: 64,
  minRulePrefix: 3,
  maxRuleRegex: 300,
  secretKinds: SECRET_KINDS,
  personalCategories: PERSONAL_CATEGORIES,
  defaults: DEFAULT_CONFIG,
};

router.get('/masking', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { config, stale, error } = await getMaskingConfig();
    res.json({
      success: true,
      config,
      stale: !!stale,
      error: error ? '配置读取异常，当前沿用上次成功读取的值' : null,
      meta: MASKING_META,
    });
  } catch (error) {
    Logger.error('[隐私脱敏] 读取配置失败:', error);
    res.status(500).json({ error: '读取隐私脱敏配置失败' });
  }
});

router.put('/masking', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_MASKING, {
  resourceType: 'system',
  descriptionFrom: () => '更新隐私脱敏设置',
}), async (req, res) => {
  try {
    const result = await saveMaskingConfig(req.body?.config ?? req.body);
    if (!result.ok) {
      return res.status(400).json({ error: '隐私脱敏配置校验失败', errors: result.errors });
    }
    invalidateMaskingConfigCache();
    res.json({ success: true, config: result.config });
  } catch (error) {
    Logger.error('[隐私脱敏] 保存配置失败:', error);
    res.status(500).json({ error: '保存隐私脱敏配置失败' });
  }
});

router.post('/masking/preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    if (text.length > 200000) {
      return res.status(400).json({ error: '预览文本过长（最多 200000 字符）' });
    }
    let effectiveConfig = req.body?.config;
    if (!effectiveConfig || typeof effectiveConfig !== 'object') {
      const { config } = await getMaskingConfig();
      effectiveConfig = config;
    }
    const { config, errors } = validateConfig(effectiveConfig);
    if (errors.length) {
      // 预览按宽松处理：使用已规范化的部分
    }
    const effective = resolveEffective({ ...config, enabled: true }, 'inherit');
    const result = previewText(text, effective.config);
    const hits = (result.hits || []).map((hit) => ({
      kind: hit.kind,
      action: hit.action,
      head: hit.head,
      len: hit.len,
      placeholder: hit.placeholder || null,
    }));
    res.json({ success: true, masked: result.masked, hits });
  } catch (error) {
    Logger.error('[隐私脱敏] 预览失败:', error);
    res.status(500).json({ error: '预览失败' });
  }
});

module.exports = router;
module.exports.hint = hint;
