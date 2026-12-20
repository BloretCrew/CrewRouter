'use strict';

// 管理端 子路由：云端 Agent Worker 宿主配置向导。
// 仅管理员可用，写操作写入审计；响应不包含连接器令牌或模型密钥。

const express = require('express');
const router = express.Router();

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const { ACTIONS, logAction } = require('../../utils/audit-log');
const {
  loadCloudAgentHostConfig,
  saveCloudAgentHostConfig,
  validateCloudAgentHostConfig,
  findBloraBinaryCandidates,
} = require('../../utils/cloud-agent-host-config');
const {
  probeHost,
  trustHostKey,
  verifyWorkerRuntime,
  buildImageJob,
  reprovisionJob,
  getHostSetupJob,
} = require('../../utils/cloud-agent-host-setup');

function actorOf(req) {
  return req.authUser || req.session?.user || {};
}

function audit(req, { action = ACTIONS.ADMIN_SETTINGS, description, details = {}, status = 200 }) {
  const actor = actorOf(req);
  logAction({
    userId: actor.id ?? null,
    username: actor.username || '系统',
    isAdmin: true,
    action,
    resourceType: 'settings',
    resourceId: 'cloud_agent_host',
    description,
    details,
    ip: req.ip,
    userAgent: req.get('user-agent'),
    status,
  }).catch(() => {});
}

async function listCloudWorkers() {
  const result = await pool.query(
    `SELECT u.id AS user_id, u.username, u.cloud_agent_enabled, u.cloud_agent_mode,
            u.cloud_agent_workspace_quota_mb,
            w.status, w.mode AS worker_mode, w.workspace_quota_mb AS worker_quota_mb,
            w.host, w.container_name, w.root_dir, w.error, w.updated_at
       FROM users u
       LEFT JOIN agent_cloud_workers w ON w.user_id = u.id
      WHERE u.cloud_agent_enabled = TRUE
      ORDER BY u.id`
  );
  return result.rows.map(row => ({
    userId: Number(row.user_id),
    username: row.username,
    enabled: row.cloud_agent_enabled === true,
    mode: row.cloud_agent_mode || 'light',
    quotaMb: row.cloud_agent_workspace_quota_mb ?? 512,
    status: row.status || 'pending',
    workerMode: row.worker_mode || '',
    workerQuotaMb: row.worker_quota_mb ?? null,
    host: row.host || '',
    containerName: row.container_name || '',
    rootDir: row.root_dir || '',
    error: row.error || '',
    updatedAt: row.updated_at || null,
  }));
}

router.get('/cloud-agent/host', requireAuth, requireAdmin, async (req, res) => {
  try {
    const loaded = await loadCloudAgentHostConfig({ force: true });
    const config = loaded && loaded.config ? loaded.config : loaded;
    const source = loaded && loaded.source ? loaded.source : 'env';
    let workers = [];
    try { workers = await listCloudWorkers(); } catch (error) {
      Logger.warn(`[云端 Worker 向导] 读取 Worker 列表失败：${error.message}`);
    }
    return res.json({
      config: {
        host: config?.host || '',
        rootDir: config?.rootDir || '',
        image: config?.image || 'cr-cloud-agent:local',
        rootless: config?.rootless === true,
        bloraBinPath: config?.bloraBinPath || '',
      },
      source,
      bloraBins: findBloraBinaryCandidates(config?.bloraBinPath || ''),
      workers,
    });
  } catch (error) {
    Logger.error('[云端 Worker 向导] 读取配置失败:', error);
    return res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/cloud-agent/host/probe', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await probeHost(req.body || {});
    audit(req, {
      description: '探测云端 Worker 宿主',
      details: { host: String(req.body?.host || '').slice(0, 200), ok: result.ok === true, hostKeyRequired: result.hostKeyRequired === true },
      status: result.ok ? 200 : 400,
    });
    return res.json(result);
  } catch (error) {
    Logger.error('[云端 Worker 向导] 探测宿主失败:', error);
    return res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/cloud-agent/host/trust-key', requireAuth, requireAdmin, async (req, res) => {
  const host = String(req.body?.host || '').trim();
  const fingerprint = String(req.body?.fingerprint || '').trim();
  const validation = validateCloudAgentHostConfig({
    host,
    rootDir: String(req.body?.rootDir || '/tmp/cr-cloud-agent-probe'),
    image: String(req.body?.image || 'cr-cloud-agent:local'),
    rootless: req.body?.rootless === true,
    bloraBinPath: '',
  });
  if (!validation.ok) return res.status(400).json({ ok: false, error: validation.error });
  try {
    const result = await trustHostKey(host, fingerprint);
    audit(req, {
      description: '确认云端 Worker 宿主 SSH 主机密钥',
      details: { host, fingerprint, ok: result.ok === true },
      status: result.ok ? 200 : 400,
    });
    if (!result.ok) return res.status(400).json(result);
    return res.json({ ok: true, keys: (result.keys || []).map(({ publicKey, ...rest }) => rest) });
  } catch (error) {
    Logger.error('[云端 Worker 向导] 信任主机密钥失败:', error);
    return res.status(500).json({ ok: false, error: '服务器错误' });
  }
});

router.post('/cloud-agent/host/save', requireAuth, requireAdmin, async (req, res) => {
  try {
    const validation = validateCloudAgentHostConfig(req.body || {});
    if (!validation.ok) return res.status(400).json({ ok: false, error: validation.error });
    const saved = await saveCloudAgentHostConfig(validation.value);
    audit(req, {
      description: '保存云端 Worker 宿主配置',
      details: { host: saved.host, rootDir: saved.rootDir, image: saved.image, rootless: saved.rootless },
    });
    return res.json({ ok: true, config: saved });
  } catch (error) {
    if (error.code === 'invalid_cloud_agent_host_config') return res.status(400).json({ ok: false, error: error.message });
    Logger.error('[云端 Worker 向导] 保存宿主配置失败:', error);
    return res.status(500).json({ ok: false, error: '服务器错误' });
  }
});

router.post('/cloud-agent/host/verify', requireAuth, requireAdmin, async (req, res) => {
  try {
    const saved = await loadCloudAgentHostConfig();
    const config = saved && saved.config ? saved.config : saved;
    const input = {
      host: req.body?.host || config?.host,
      rootDir: req.body?.rootDir || config?.rootDir,
      image: req.body?.image || config?.image,
      rootless: req.body?.rootless !== undefined ? req.body.rootless === true : config?.rootless === true,
      bloraBinPath: req.body?.bloraBinPath || config?.bloraBinPath || '',
    };
    const result = await verifyWorkerRuntime(input);
    audit(req, {
      description: '验证云端 Worker 容器运行环境',
      details: { host: input.host, image: input.image, ok: result.ok === true },
      status: result.ok ? 200 : 400,
    });
    return res.json(result);
  } catch (error) {
    Logger.error('[云端 Worker 向导] 验证运行环境失败:', error);
    return res.status(500).json({ ok: false, error: '服务器错误' });
  }
});

router.post('/cloud-agent/host/build-image', requireAuth, requireAdmin, async (req, res) => {
  try {
    const started = buildImageJob(req.body || {}, actorOf(req));
    audit(req, {
      description: '构建云端 Worker 镜像',
      details: { host: req.body?.host, image: req.body?.image, bloraBinPath: req.body?.bloraBinPath, jobId: started.job?.id },
      status: started.ok ? 200 : 400,
    });
    if (!started.ok) return res.status(400).json(started);
    return res.json(started);
  } catch (error) {
    Logger.error('[云端 Worker 向导] 启动镜像构建失败:', error);
    return res.status(500).json({ ok: false, error: '服务器错误' });
  }
});

router.get('/cloud-agent/host/jobs/:id', requireAuth, requireAdmin, async (req, res) => {
  const job = getHostSetupJob(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  return res.json({ job });
});

router.post('/cloud-agent/host/reprovision', requireAuth, requireAdmin, async (req, res) => {
  try {
    const started = reprovisionJob(req.body || {}, actorOf(req));
    audit(req, {
      description: '重建云端 Worker',
      details: { userIds: Array.isArray(req.body?.userIds) ? req.body.userIds.slice(0, 100) : null, jobId: started.job?.id },
    });
    return res.json(started);
  } catch (error) {
    Logger.error('[云端 Worker 向导] 启动重建任务失败:', error);
    return res.status(500).json({ ok: false, error: '服务器错误' });
  }
});

module.exports = router;
