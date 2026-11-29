'use strict';

// 管理端 子路由：retention

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const {
  getFeishuConfig,
  saveFeishuConfig,
  toPublicAdminView,
  MASKED_SECRET,
} = require('../../utils/feishu-config');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const { getRetentionConfig, invalidateRetentionConfigCache } = require('../../utils/usage-agg');
const { runCompressOnce } = require('../../utils/usage-compress');
const { runPurgeOnce } = require('../../utils/usage-purge');
const retentionRunner = require('../../utils/retention-runner');

// ========== 数据保留配置与任务 ==========
const RETENTION_LIMITS = {
  compressDays: 3650,
  purgeDays: 3650,
  compressSizeGb: 1024,
  purgeSizeGb: 1024,
};

function parseRetentionInt(value, name, max) {
  if (typeof value === 'string' && value.trim() === '') throw new Error(`${name} 必须是非负整数`);
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${name} 必须是 0 到 ${max} 的整数`);
  return n;
}

function normalizeRetentionPayload(body = {}) {
  const config = {
    compressDays: parseRetentionInt(body.compress_days, 'compress_days', RETENTION_LIMITS.compressDays),
    purgeDays: parseRetentionInt(body.purge_days, 'purge_days', RETENTION_LIMITS.purgeDays),
    compressSizeGb: parseRetentionInt(body.compress_size_gb, 'compress_size_gb', RETENTION_LIMITS.compressSizeGb),
    purgeSizeGb: parseRetentionInt(body.purge_size_gb, 'purge_size_gb', RETENTION_LIMITS.purgeSizeGb),
    aggEnabled: body.agg_enabled === true,
    providerQuotaDays: body.provider_quota_days === undefined ? undefined : parseRetentionInt(body.provider_quota_days, 'provider_quota_days', 3650),
  };
  if (config.compressDays && config.purgeDays && config.compressDays >= config.purgeDays) {
    const error = new Error('compress_days must be less than purge_days when both are non-zero');
    error.code = 'RETENTION_DAYS_ORDER';
    throw error;
  }
  if (config.compressSizeGb && config.purgeSizeGb && config.compressSizeGb >= config.purgeSizeGb) {
    const error = new Error('compress_size_gb must be less than purge_size_gb when both are non-zero');
    error.code = 'RETENTION_SIZE_ORDER';
    throw error;
  }
  return config;
}

function runRetentionTask(task, kind, req, res) {
  const started = retentionRunner.startTask(kind, task, { dryRun: Boolean(req.body?.dry_run) });
  if (started.conflict) return res.status(409).json({ code: 'RETENTION_TASK_BUSY', error: '数据保留任务正在执行' });
  return res.status(202).json({ taskId: started.taskId, status: 'queued' });
}

router.put('/request-quota-config', requireAuth, requireAdmin, async (req, res) => {
  let config;
  try { config = require('../../utils/request-quota-config').normalizeRequestQuotaConfig(req.body); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  try {
    await pool.query("INSERT INTO settings(key,value) VALUES('quota.request_capture_config',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify(config)]);
    require('../../utils/request-quota-capture').invalidateCaptureConfig?.();
    res.json({ success: true, config });
  } catch (_) { res.status(500).json({ error: '请求额度配置保存失败' }); }
});

router.get('/retention-config', requireAuth, requireAdmin, async (req, res) => {
  try {
    const cfg = await getRetentionConfig({ fresh: true });
    const quotaSetting = await pool.query("SELECT value FROM settings WHERE key='retention.provider_quota_days'");
    const quotaDays = quotaSetting.rows.length ? Number(quotaSetting.rows[0].value) : 90;
    res.json({
      provider_quota_days: Number.isInteger(quotaDays) && quotaDays >= 0 && quotaDays <= 3650 ? quotaDays : 90,
      compress_days: cfg.compressDays,
      purge_days: cfg.purgeDays,
      compress_size_gb: cfg.compressSizeGb,
      purge_size_gb: cfg.purgeSizeGb,
      agg_enabled: cfg.aggEnabled,
    });
  } catch (error) {
    Logger.error('[数据保留] 获取配置失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/retention-config', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'retention',
  descriptionFrom: () => '更新数据保留配置',
}), async (req, res) => {
  try {
    const cfg = normalizeRetentionPayload(req.body);
    const values = {
      'retention.compress_days': cfg.compressDays,
      'retention.purge_days': cfg.purgeDays,
      'retention.compress_size_gb': cfg.compressSizeGb,
      'retention.purge_size_gb': cfg.purgeSizeGb,
      'retention.agg_enabled': cfg.aggEnabled,
    };
    if (cfg.providerQuotaDays !== undefined) values['retention.provider_quota_days'] = cfg.providerQuotaDays;
    for (const [key, value] of Object.entries(values)) {
      await pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify(value)]);
    }
    invalidateRetentionConfigCache();
    res.json({ success: true, ...req.body });
  } catch (error) {
    res.status(400).json({ code: error.code || 'RETENTION_INVALID_VALUE', error: error.message });
  }
});

router.get('/retention/tasks/:taskId', requireAuth, requireAdmin, (req, res) => {
  const task = retentionRunner.getTask(req.params.taskId);
  if (!task) return res.status(404).json({ code: 'RETENTION_TASK_NOT_FOUND', error: '任务不存在' });
  res.json(task);
});

router.post('/retention/run-compress', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, { resourceType: 'retention', descriptionFrom: () => '立即执行数据压缩' }), (req, res) => runRetentionTask(runCompressOnce, 'compress', req, res));

router.post('/retention/run-purge', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, { resourceType: 'retention', descriptionFrom: () => '立即执行数据清除' }), (req, res) => runRetentionTask(runPurgeOnce, 'purge', req, res));

// ========== 飞书登录配置 ==========
// 获取飞书登录配置（密钥脱敏）
router.get('/feishu-login', requireAuth, requireAdmin, async (req, res) => {
  try {
    const cfg = await getFeishuConfig();
    const view = toPublicAdminView(cfg, req);
    Logger.info(
      `[飞书配置] 管理员 ${req.authUser?.username} 读取配置: ` +
      `enabled=${view.enabled}, hasAppId=${!!view.appId}, hasSecret=${view.hasAppSecret}, source=${view.source}`
    );
    res.json(view);
  } catch (error) {
    Logger.error('[飞书配置] 获取失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
