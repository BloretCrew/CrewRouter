'use strict';

const express = require('express');

const router = express.Router();
const { pool } = require('../../models/database');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, auditMiddleware } = require('../../utils/audit-log');
const {
  getBankStatus,
  writeSyncConfig,
  syncOnce,
  activateVersionRow,
  writeSyncStatus,
  BUNDLED_VERSION,
} = require('../../utils/model-trace-bank-sync');
const { loadBank } = require('../../utils/model-trace-core');

async function loadBankStatus() {
  let bundled = null;
  try {
    const { bank, metadata } = await loadBank('bundled');
    bundled = {
      version: BUNDLED_VERSION,
      built_at: bank.built_at || null,
      source: 'bundled',
      candidate_count: bank.models.length,
      bank_hash: metadata.bank_hash,
      detector_hash: metadata.detector_hash,
      algorithm_version: metadata.algorithm_version,
    };
  } catch (_) { /* 内置资源缺失时仅展示数据库版本 */ }
  return getBankStatus(pool, { bundled });
}

router.get('/model-trace/bank/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const status = await loadBankStatus();
    res.json(status);
  } catch (error) {
    Logger.error('[模型指纹库] 状态读取失败:', error.message);
    res.status(500).json({ error: '模型指纹库状态读取失败' });
  }
});

router.post('/model-trace/bank/check', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'model_trace_bank',
  descriptionFrom: () => '立即检查模型指纹库更新',
}), async (req, res) => {
  try {
    const result = await syncOnce({ pool });
    const status = await loadBankStatus();
    res.json({ ...result, bank: status });
  } catch (error) {
    Logger.error('[模型指纹库] 检查失败:', error.message);
    res.status(500).json({ ok: false, error: error.message || '模型指纹库检查失败' });
  }
});

router.put('/model-trace/bank/config', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'model_trace_bank',
  descriptionFrom: () => '更新模型指纹库自动更新配置',
}), async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  try {
    const input = {};
    if (Object.prototype.hasOwnProperty.call(body, 'enabled')) {
      if (typeof body.enabled !== 'boolean') return res.status(400).json({ error: 'enabled 必须是布尔值', code: 'invalid_config' });
      input.enabled = body.enabled;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'intervalMinutes')) {
      input.intervalMinutes = body.intervalMinutes;
    }
    const config = await writeSyncConfig(pool, input);
    const status = await loadBankStatus();
    res.json({ success: true, config, bank: status });
  } catch (error) {
    const statusCode = error.status || 500;
    if (statusCode === 400) return res.status(400).json({ error: error.message, code: error.code || 'invalid_config' });
    Logger.error('[模型指纹库] 配置保存失败:', error.message);
    res.status(500).json({ error: '模型指纹库配置保存失败' });
  }
});

router.post('/model-trace/bank/activate', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'model_trace_bank',
  descriptionFrom: (req) => `激活模型指纹库版本 ${String(req.body?.version || '').slice(0, 80)}`,
}), async (req, res) => {
  const version = req.body?.version;
  if (typeof version !== 'string' || !/^(?:bundled|[a-zA-Z0-9._-]{1,80})$/.test(version)) {
    return res.status(400).json({ error: '版本号无效', code: 'invalid_version' });
  }
  try {
    await activateVersionRow(pool, version);
    await writeSyncStatus(pool, { lastActivatedAt: new Date().toISOString(), lastVersion: version === BUNDLED_VERSION ? null : version }).catch(() => {});
    const status = await loadBankStatus();
    res.json({ success: true, version, bank: status });
  } catch (error) {
    const statusCode = error.status || 500;
    if (statusCode === 404) return res.status(404).json({ error: error.message, code: 'version_not_found' });
    Logger.error('[模型指纹库] 版本激活失败:', error.message);
    res.status(500).json({ error: '模型指纹库版本激活失败' });
  }
});

module.exports = router;
