'use strict';

// 管理端 子路由：uptime

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');

router.get('/models/:id/uptime', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { getModelUptimeDetail, DEFAULT_DAYS } = require('../../utils/model-uptime');
    const days = parseInt(req.query.days, 10) || DEFAULT_DAYS;
    const providerId = typeof req.query.provider_id === 'string' ? req.query.provider_id : '';
    const data = await getModelUptimeDetail(req.params.id, days, { providerId });
    res.json(data);
  } catch (error) {
    Logger.error('[管理员模型 uptime 详情] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 模型测试：测试单个模型
router.post('/models/:id/test', requireProviderManager, async (req, res) => {
  try {
    const { testModel } = require('../../utils/model-test');
    const result = await testModel(req.params.id, req.authUser.id);
    res.json(result);
  } catch (error) {
    Logger.error('[管理员模型测试] 错误:', error);
    res.status(500).json({ ok: false, error: '服务器错误' });
  }
});

// 模型测试：批量测试
router.post('/models/test-batch', requireProviderManager, async (req, res) => {
  try {
    const { testModelsBatch } = require('../../utils/model-test');
    const { modelIds } = req.body;
    if (!Array.isArray(modelIds) || modelIds.length === 0) {
      return res.status(400).json({ ok: false, error: '请提供 modelIds 数组' });
    }
    const results = await testModelsBatch(modelIds, req.authUser.id);
    res.json({ results });
  } catch (error) {
    Logger.error('[管理员批量测试] 错误:', error);
    res.status(500).json({ ok: false, error: '服务器错误' });
  }
});

// ========== 供应商标签管理 ==========
// 获取所有供应商标签
router.get('/provider-tags', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, name, color, sort_order, created_at FROM provider_tags ORDER BY sort_order ASC, id ASC');
    res.json(result.rows);
  } catch (error) {
    if (error.code === '42P01') return res.json([]); // 表不存在时返回空数组
    Logger.error('[获取供应商标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
