'use strict';

// 管理端 子路由：stats-quota

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');

const { requireTeamAdminEdition } = require('./shared');

router.get('/stats/provider-quota/history', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { queryProviderQuotaHistory } = require('../../utils/provider-quota-stats');
    res.json(await queryProviderQuotaHistory(pool, req.query, 'admin'));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    Logger.error('[供应商额度统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/stats/multi-dimension', requireAuth, requireAdmin, requireTeamAdminEdition, async (req, res) => {
  try {
    const { queryMultiDimensionStats } = require('../../utils/multi-dimension-stats');
    res.json(await queryMultiDimensionStats(pool, req.query, 'admin'));
  } catch (error) {
    if (error.status === 400 || error.message.startsWith('请选择') || error.message.startsWith('无效') || error.message.startsWith('时间范围')) {
      return res.status(400).json({ error: error.message });
    }
    Logger.error('[管理多维分析] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
