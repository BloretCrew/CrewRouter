'use strict';

// 用户端 子路由：model-tests

const express = require('express');

const router = express.Router();

const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');

// 模型测试：测试单个模型
router.post('/models/:id/test', requireAuth, async (req, res) => {
  try {
    const { testModel } = require('../../utils/model-test');
    const result = await testModel(req.params.id, req.authUser.id);
    res.json(result);
  } catch (error) {
    Logger.error('[模型测试] 错误:', error);
    res.status(500).json({ ok: false, error: '服务器错误' });
  }
});

// 模型测试：批量测试
router.post('/models/test-batch', requireAuth, async (req, res) => {
  try {
    const { testModelsBatch } = require('../../utils/model-test');
    const { modelIds } = req.body;
    if (!Array.isArray(modelIds) || modelIds.length === 0) {
      return res.status(400).json({ ok: false, error: '请提供 modelIds 数组' });
    }
    const results = await testModelsBatch(modelIds, req.authUser.id);
    res.json({ results });
  } catch (error) {
    Logger.error('[模型批量测试] 错误:', error);
    res.status(500).json({ ok: false, error: '服务器错误' });
  }
});

module.exports = router;
