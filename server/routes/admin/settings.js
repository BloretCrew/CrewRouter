'use strict';

// 管理端 子路由：settings

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { normalizeModelSyncInterval } = require('../../utils/provider-model-sync');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const {
  loadAgentWebConfig,
  maskAgentWebConfig,
  mergeAgentWebConfig,
  searchWeb
} = require('../../utils/web-search');

// 统计上报开关更新后立即失效缓存，避免 60s TTL 延迟
function invalidateStatsReporter(keys) {
  const list = typeof keys === 'string' ? [keys] : keys;
  if (list && list.some(k => k === 'stats_report_enabled')) {
    try {
      require('../../utils/stats-reporter').invalidateEnabledCache();
    } catch { /* 上报模块可选 */ }
  }
}

// 更新系统设置（支持单个或批量）
router.put('/settings', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'system',
  descriptionFrom: (req) => '更新系统设置',
}), async (req, res) => {
  const body = req.body;
  try {
    // 批量更新：body 是 { key1: value1, key2: value2, ... }
    if (typeof body === 'object' && !body.key && !body.value) {
      const entries = Object.entries(body);
      if (entries.length === 0) {
        return res.status(400).json({ error: '设置不能为空' });
      }
      if (entries.some(([key]) => key === 'agent_web')) {
        return res.status(400).json({ error: '请使用 /api/admin/agent-web 更新 Agent 资料设置', code: 'use_agent_web_endpoint' });
      }
      for (const [key, value] of entries) {
        if (key === 'autoAddNewModelsToFrontier') {
          return res.status(400).json({ error: '前沿 Team 自动启用不支持关闭' });
        }
        if (key === 'agent_web') {
          return res.status(400).json({ error: '请使用 /api/admin/agent-web 更新 Agent 资料设置', code: 'use_agent_web_endpoint' });
        }
        // model_list 校验：必须保留至少一个非 fusion 模型（除非只配了 fusion）
        if (key === 'model_list' && Array.isArray(value)) {
          const nonFusionModels = value.filter(m => m !== 'fusion');
          if (value.length > 0 && nonFusionModels.length === 0) {
            return res.status(400).json({ error: '必须保留至少一个非 fusion 的模型 ID，否则将无法使用正常模型' });
          }
        }
        await pool.query(
          'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
          [key, JSON.stringify(key === 'model_sync_interval_sec' ? normalizeModelSyncInterval(value) : value)]
        );
      }
      invalidateStatsReporter(entries.map(e => e[0]));
      return res.json({ success: true });
    }

    // 单个更新：body 是 { key: 'xxx', value: 'yyy' }
    const { key, value } = body;
    if (!key) {
      return res.status(400).json({ error: '设置键不能为空' });
    }
    if (key === 'autoAddNewModelsToFrontier') {
      return res.status(400).json({ error: '前沿 Team 自动启用不支持关闭' });
    }
    if (key === 'agent_web') {
      return res.status(400).json({ error: '请使用 /api/admin/agent-web 更新 Agent 资料设置', code: 'use_agent_web_endpoint' });
    }
    // model_list 校验：必须保留至少一个非 fusion 模型（除非只配了 fusion）
    if (key === 'model_list' && Array.isArray(value)) {
      const nonFusionModels = value.filter(m => m !== 'fusion');
      if (value.length > 0 && nonFusionModels.length === 0) {
        return res.status(400).json({ error: '必须保留至少一个非 fusion 的模型 ID，否则将无法使用正常模型' });
      }
    }
    await pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
      [key, JSON.stringify(key === 'model_sync_interval_sec' ? normalizeModelSyncInterval(value) : value)]
    );
    invalidateStatsReporter(key);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[更新系统设置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// Blora Agent 资料获取设置（联网搜索 / 链接抓取）
router.get('/agent-web', requireAuth, requireAdmin, async (req, res) => {
  try {
    const config = await loadAgentWebConfig(pool);
    res.json(maskAgentWebConfig(config));
  } catch (error) {
    Logger.error('[Agent 资料设置] 读取失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
