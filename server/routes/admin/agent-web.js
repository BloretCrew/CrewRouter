'use strict';

// 管理端 子路由：agent-web

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const {
  loadAgentWebConfig,
  maskAgentWebConfig,
  mergeAgentWebConfig,
  searchWeb
} = require('../../utils/web-search');

router.put('/agent-web', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'system',
  descriptionFrom: () => '更新 Blora Agent 资料获取设置'
}), async (req, res) => {
  try {
    const current = await loadAgentWebConfig(pool);
    const next = mergeAgentWebConfig(current, req.body || {});
    if (next.search.enabled && !next.search.apiKey) {
      return res.status(400).json({ error: '启用联网搜索前请填写搜索服务 API Key', code: 'search_key_required' });
    }
    await pool.query(
      "INSERT INTO settings (key, value) VALUES ('agent_web', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
      [JSON.stringify(next)]
    );
    Logger.info(`[Agent 资料设置] 搜索 ${next.search.enabled ? '开启' : '关闭'}，provider=${next.search.provider}，密钥${next.search.apiKey ? '已设置' : '未设置'}`);
    res.json(maskAgentWebConfig(next));
  } catch (error) {
    if (error.code === 'invalid_provider') return res.status(400).json({ error: error.message, code: error.code });
    Logger.error('[Agent 资料设置] 保存失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/agent-web/test', requireAuth, requireAdmin, async (req, res) => {
  try {
    const query = String(req.body?.query || '').trim();
    if (!query) return res.status(400).json({ error: '请输入测试查询词', code: 'query_required' });
    const result = await searchWeb(pool, {
      query,
      maxResults: 3,
      userId: req.authUser.id
    });
    if (result.error) return res.status(400).json(result);
    res.json({ provider: result.provider, query: result.query, results: result.results.slice(0, 3) });
  } catch (error) {
    Logger.error('[Agent 资料设置] 搜索测试失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 请求采集配置独立保存，避免更改原有明细保留设置。
router.get('/request-quota-config', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query("SELECT value FROM settings WHERE key='quota.request_capture_config'");
    const { normalizeRequestQuotaConfig } = require('../../utils/request-quota-config');
    res.json(normalizeRequestQuotaConfig(result.rows[0]?.value || {}));
  } catch (_) { res.status(500).json({ error: '请求额度配置加载失败' }); }
});

module.exports = router;
