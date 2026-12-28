/**
 * 管理端自动更新 API
 *
 * GET  /check  — 检查 GitHub Releases 是否有新版本
 * GET  /status — 当前更新任务状态
 * GET  /config — 获取自动更新配置
 * PUT  /config — 修改自动更新配置（autoInstall / channel / checkIntervalHours）
 * POST /apply  — 一键下载安装并重启
 */

const express = require('express');
const router = express.Router();
const { requireAuth, requireAdmin } = require('../middleware/auth');
const Logger = require('../logger');
const updater = require('../utils/updater');

// 检查更新
router.get('/check', requireAuth, requireAdmin, async (req, res) => {
  try {
    Logger.info(
      `[update/api] 管理员检查更新: user=${req.session?.user?.username || req.session?.user?.id}`
    );
    const result = await updater.checkForUpdate();
    res.json(result);
  } catch (err) {
    Logger.warn('[update/api] check 失败:', err.message);
    if (req.query.silent === '1' && err.statusCode === 502) {
      return res.json({ unavailable: true, error: err.message || '检查更新失败' });
    }
    const status = err.statusCode || 500;
    res.status(status).json({
      error: err.message || '检查更新失败',
      status: updater.getStatus(),
    });
  }
});

// 当前状态（不触发网络检查）
router.get('/status', requireAuth, requireAdmin, (req, res) => {
  res.json(updater.getStatus());
});

// 运行环境信息（不请求 GitHub）
router.get('/runtime', requireAuth, requireAdmin, (req, res) => {
  const runtime = updater.getRuntimeInfo();
  res.json({
    ...runtime,
    status: updater.getStatus(),
    versionUrl: updater.versionUrl,
    packageUrl: updater.getStatus().htmlUrl || '',
  });
});

// 自动更新配置查询与修改
router.get('/config', requireAuth, requireAdmin, (req, res) => {
  try {
    res.json(updater.getConfig());
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || '读取自动更新配置失败' });
  }
});

router.put('/config', requireAuth, requireAdmin, (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const allowedKeys = new Set(['autoInstall', 'channel', 'checkIntervalHours']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        return res.status(400).json({ error: `不支持的配置字段: ${key}` });
      }
    }
    const next = updater.updateConfig(body);
    Logger.info(`[update/api] 自动更新配置已更新: user=${req.session?.user?.username || req.session?.user?.id} autoInstall=${next.autoInstall} channel=${next.channel} interval=${next.checkIntervalHours}h`);
    res.json(next);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || '保存自动更新配置失败' });
  }
});

// 一键更新
router.post('/apply', requireAuth, requireAdmin, async (req, res) => {
  try {
    Logger.info(
      `[update/api] 管理员触发一键更新: user=${req.session?.user?.username || req.session?.user?.id}`
    );
    const result = await updater.applyUpdate();
    res.json(result);
  } catch (err) {
    Logger.error('[update/api] apply 失败:', err.message);
    const status = err.statusCode || 500;
    res.status(status).json({
      error: err.message || '应用更新失败',
      status: updater.getStatus(),
    });
  }
});

module.exports = router;
