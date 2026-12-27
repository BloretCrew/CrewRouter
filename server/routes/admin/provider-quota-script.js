'use strict';

// 管理端 子路由：provider-quota-script

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const {
  generateDefaultQuotaScript,
  queryProviderQuota,
  queryProviderQuotaPerKey,
  saveQuotaSnapshot,
  normalizeQuotaScheduleInterval
} = require('../../utils/provider-quota');

// 保存供应商额度查询脚本
router.post('/providers/:id/quota-script', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { script } = req.body;
    if (script !== undefined && typeof script !== 'string') {
      return res.status(400).json({ error: '额度配置必须是字符串' });
    }
    const providerResult = await pool.query('SELECT quota_mode FROM providers WHERE id = $1', [req.params.id]);
    if (!providerResult.rows.length) return res.status(404).json({ error: '供应商不存在' });
    const isCpa = providerResult.rows[0].quota_mode === 'cpa';
    const isPluginMode = !!require('../../utils/quota-mode-registry').getQuotaMode(providerResult.rows[0].quota_mode);
    // 验证脚本格式
    if (isCpa) {
      try {
        require('../../utils/cpa-usage').parseCpaQuotaConfig(script);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    } else if (isPluginMode) {
      try {
        const parsed = JSON.parse(script || '{}');
        if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') return res.status(400).json({ error: '插件额度配置必须是 JSON 对象' });
        const quotaModeEntry = require('../../utils/quota-mode-registry').getQuotaMode(providerResult.rows[0].quota_mode);
        const configError = require('../../utils/quota-mode-registry').validateConfig(parsed, quotaModeEntry?.configFields);
        if (configError) return res.status(400).json({ error: configError });
      } catch (e) {
        return res.status(400).json({ error: '插件额度配置格式错误: ' + e.message });
      }
    } else if (script && script.trim()) {
      try {
        const parsed = JSON.parse(script);
        if (!parsed || !parsed.request || !parsed.extractor) {
          return res.status(400).json({ error: '脚本必须包含 request 和 extractor 字段' });
        }
      } catch (e) {
        return res.status(400).json({ error: '脚本格式错误: ' + e.message });
      }
    }
    await pool.query('UPDATE providers SET quota_script = $1 WHERE id = $2', [script || '', req.params.id]);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[保存额度脚本] 错误:', error);
    res.status(500).json({ error: '保存脚本失败' });
  }
});

function safeParseQuotaSnapshot(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// 与用户控制台一致的快照结构，供管理端模型库额度卡片直接渲染。
async function quotaSnapshotResponse(provider, cached, history) {
  const snapshot = typeof provider.quota_last_result === 'string'
    ? safeParseQuotaSnapshot(provider.quota_last_result)
    : provider.quota_last_result;
  const valid = await pool.query(`SELECT MAX(last_valid_at) AS last_valid_at
    FROM provider_quota_account_providers WHERE provider_id = $1 AND active = TRUE AND legacy = FALSE`, [provider.id]);
  return {
    id: provider.id, name: provider.name, quota: snapshot || null,
    keys: Array.isArray(snapshot?.keys) ? snapshot.keys : [], aggregated: snapshot?.aggregated || null,
    cached, checked_at: provider.quota_last_checked_at, last_attempt_at: provider.quota_last_checked_at,
    last_valid_at: valid.rows[0]?.last_valid_at || snapshot?.last_valid_at || null,
    status: provider.quota_last_ok ? (snapshot?.status || 'success') : 'failed',
    coverage: snapshot?.coverage || null,
    stale: !provider.quota_last_ok, ...(provider.quota_last_ok ? {} : { error: '额度查询失败或尚未刷新' }),
    ...(history ? { history: { recorded: history.recorded === true, ...(history.recorded ? {} : { error: 'history_write_failed' }) } } : {})
  };
}

// 管理端模型库读取已保存的额度快照，不实时请求上游。
router.get('/providers/quota', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id, name, quota_last_ok, quota_last_result, quota_last_checked_at FROM providers WHERE enabled = TRUE AND quota_enabled = TRUE ORDER BY name');
    const results = [];
    for (const provider of rows) results.push(await quotaSnapshotResponse(provider, true));
    res.json({ providers: results });
  } catch (error) {
    Logger.error('[获取供应商额度] 错误:', error);
    res.status(500).json({ error: '获取供应商额度失败' });
  }
});

// 按需刷新，不依赖供应商管理列表的筛选和分页；同时返回最新快照供模型库卡片直接渲染。
router.post('/providers/quota/refresh', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM providers WHERE enabled = TRUE AND quota_enabled = TRUE ORDER BY name');
    let failed = 0;
    const results = [];
    for (const provider of rows) {
      try {
        const result = await queryProviderQuotaPerKey(provider);
        const history = await saveQuotaSnapshot(provider.id, result);
        if (!result.ok || !history.recorded) failed++;
        const latest = await pool.query('SELECT id, name, quota_last_ok, quota_last_result, quota_last_checked_at FROM providers WHERE id = $1', [provider.id]);
        results.push(await quotaSnapshotResponse(latest.rows[0] || provider, false, history));
      } catch (_) {
        failed++;
        results.push(await quotaSnapshotResponse({ ...provider, quota_last_ok: false }, false));
      }
    }
    res.json({ total: rows.length, failed, providers: results });
  } catch (error) {
    Logger.error('[刷新供应商额度] 查询失败:', error.code || 'quota_refresh_failed');
    res.status(500).json({ error: '刷新失败' });
  }
});

// 查询供应商额度（执行脚本）
router.get('/providers/:id/check-quota', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const providerResult = await pool.query('SELECT * FROM providers WHERE id = $1', [req.params.id]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }
    const provider = providerResult.rows[0];
    const result = await queryProviderQuotaPerKey(provider);
    const recording = await saveQuotaSnapshot(provider.id, result);
    const { serializeSafeResult, safeText } = require('../../utils/provider-quota-history');
    const payload = serializeSafeResult(result, provider);
    const history = { recorded: (result.history || recording)?.recorded === true };
    if (!history.recorded) history.error = 'history_write_failed';
    const publicProvider = { id: provider.id, name: safeText(provider.name, provider) };
    if (!result.ok) {
      return res.status(Number.isInteger(result.status) && result.status >= 400 && result.status <= 599 ? result.status : 502).json({
        error: '额度查询失败',
        provider: publicProvider, history
      });
    }
    res.json({
      success: true,
      provider: publicProvider,
      quota: payload,
      keys: payload.keys || [],
      keyCount: Array.isArray(result.keys) ? result.keys.length : 1,
      aggregated: payload.aggregated || null,
      history
    });
  } catch (error) {
    Logger.error('[查询供应商额度] 查询失败');
    res.status(500).json({ error: '查询额度失败' });
  }
});

// ========== 代理池管理 API ==========
// 更新供应商代理配置
router.post('/providers/:id/proxy-pool', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { proxy_enabled, proxy_pool, proxy_subscription_url, proxy_mode, proxy_url, proxy_use_system } = req.body;

    const providerResult = await pool.query('SELECT * FROM providers WHERE id = $1', [req.params.id]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }

    const updates = [];
    const values = [];
    let paramIdx = 1;

    if (proxy_enabled !== undefined) {
      updates.push(`proxy_enabled = $${paramIdx++}`);
      values.push(proxy_enabled);
    }
    if (proxy_pool !== undefined) {
      updates.push(`proxy_pool = $${paramIdx++}`);
      values.push(JSON.stringify(proxy_pool));
    }
    if (proxy_subscription_url !== undefined) {
      updates.push(`proxy_subscription_url = $${paramIdx++}`);
      values.push(proxy_subscription_url);
    }
    if (proxy_mode !== undefined) {
      updates.push(`proxy_mode = $${paramIdx++}`);
      values.push(String(proxy_mode).toLowerCase() === 'single' ? 'single' : 'pool');
    }
    if (proxy_url !== undefined) {
      updates.push(`proxy_url = $${paramIdx++}`);
      values.push(typeof proxy_url === 'string' ? proxy_url.trim() : '');
    }
    if (proxy_use_system !== undefined) {
      updates.push(`proxy_use_system = $${paramIdx++}`);
      values.push(proxy_use_system === true || proxy_use_system === 'true');
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: '没有要更新的字段' });
    }

    values.push(req.params.id);
    await pool.query(
      `UPDATE providers SET ${updates.join(', ')} WHERE id = $${paramIdx}`,
      values
    );

    Logger.info(`[ProxyPool] 供应商 ${req.params.id} 代理配置已更新`);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[ProxyPool] 更新代理配置失败:', error);
    res.status(500).json({ error: '更新失败: ' + error.message });
  }
});

module.exports = router;
