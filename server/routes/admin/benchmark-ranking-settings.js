'use strict';

const express = require('express');

const router = express.Router();
const { pool } = require('../../models/database');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, auditMiddleware } = require('../../utils/audit-log');
const {
  getBenchmarkRankingConfig,
  saveBenchmarkRankingConfig,
  toPublicBenchmarkRankingConfig,
} = require('../../utils/benchmark-ranking-config');

router.get('/benchmark-rankings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const cfg = await getBenchmarkRankingConfig(pool);
    res.json(toPublicBenchmarkRankingConfig(cfg));
  } catch (error) {
    Logger.error('[榜单同步配置] 读取失败:', error.message);
    res.status(500).json({ error: '榜单同步配置读取失败' });
  }
});

router.put('/benchmark-rankings', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'settings',
  resourceIdFrom: () => 'benchmark_rankings',
  descriptionFrom: () => '更新外部榜单同步配置',
}), async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const input = {};
  if (Object.prototype.hasOwnProperty.call(body, 'apiKey')) {
    if (typeof body.apiKey !== 'string') return res.status(400).json({ error: 'API Key 必须是字符串', code: 'invalid_api_key' });
    input.apiKey = body.apiKey;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'clearApiKey')) {
    if (typeof body.clearApiKey !== 'boolean') return res.status(400).json({ error: 'clearApiKey 必须是布尔值', code: 'invalid_clear_api_key' });
    input.clearApiKey = body.clearApiKey;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'baseUrl')) {
    if (typeof body.baseUrl !== 'string') return res.status(400).json({ error: '榜单地址必须是字符串', code: 'invalid_base_url' });
    input.baseUrl = body.baseUrl;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'dataset')) {
    if (typeof body.dataset !== 'string') return res.status(400).json({ error: '数据集必须是字符串', code: 'invalid_dataset' });
    input.dataset = body.dataset;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'arenaConfigs')) {
    if (!Array.isArray(body.arenaConfigs) && typeof body.arenaConfigs !== 'string') {
      return res.status(400).json({ error: 'Arena 分类格式无效', code: 'invalid_arena_configs' });
    }
    input.arenaConfigs = body.arenaConfigs;
  }
  try {
    const saved = await saveBenchmarkRankingConfig(input, pool);
    Logger.info(`[榜单同步配置] 已保存，hasApiKey=${Boolean(saved.apiKey)}，baseUrl=${saved.baseUrl}，arenaConfigs=${saved.arenaConfigs.join(',')}`);
    res.json(toPublicBenchmarkRankingConfig(saved));
  } catch (error) {
    if (error.code === 'invalid_base_url' || error.code === 'invalid_dataset' || error.code === 'invalid_arena_configs') {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    Logger.error('[榜单同步配置] 保存失败:', error.message);
    res.status(500).json({ error: '榜单同步配置保存失败' });
  }
});

module.exports = router;
