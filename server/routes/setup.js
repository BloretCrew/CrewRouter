const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const { getAuthMode, setAuthMode, decodeMode } = require('../utils/auth-mode');
const { normalizeEmail, isUniqueViolation } = require('../utils/user-identity');
const { normalizeEdition, initializeEdition, loadPersistedEdition, metadata, inspectLegacyData } = require('../utils/instance-edition');
const { requireAuth, requireAdmin } = require('../middleware/auth');

/**
 * OOBE：飞书模式创建管理员；PassPort 模式由首次管理员授权完成初始化。
 * 供应商 / 模型 / Team 等在管理后台配置，避免多步向导与 schema 竞态。
 * 数据库建表与迁移必须在服务启动时完成（见 server/index.js startServer）。
 */

// 检查是否需要 OOBE
router.get('/setup/status', async (req, res) => {
  if (process.env.CR_RUNTIME === 'desktop-local') {
    return res.json({
      needsSetup: false,
      needsEdition: false,
      dbReady: true,
      authMode: 'passport',
      ...metadata('personal', { runtime: 'desktop-local', authMode: 'passport' }),
    });
  }
  try {
    // 轻量探活：settings 可查且无 setup_complete → 需要初始化账号
    const result = await pool.query("SELECT value FROM settings WHERE key = 'setup_complete'");
    const needsSetup = result.rows.length === 0;
    Logger.info(`[OOBE] status 查询: needsSetup=${needsSetup}`);
    const authModeResult = await pool.query("SELECT value FROM settings WHERE key = 'auth_mode'");
    const authMode = authModeResult.rows[0] ? decodeMode(authModeResult.rows[0].value) : null;
    const edition = await loadPersistedEdition(pool);
    res.json({ needsSetup: needsSetup || !edition, needsEdition: !edition, dbReady: true, authMode, ...(edition ? metadata(edition, { runtime: process.env.CR_RUNTIME || 'server', authMode }) : { edition: null, capabilities: null }) });
  } catch (error) {
    // settings 表不存在 = 数据库尚未初始化完成
    Logger.warn(`[OOBE] status 失败（数据库可能未就绪）: ${error.message}`);
    res.status(503).json({
      needsSetup: true,
      dbReady: false,
      error: '数据库尚未就绪，请等待服务完成初始化后刷新',
    });
  }
});

// 中间件：仅在 OOBE 未完成时允许访问
async function requireSetupMode(req, res, next) {
  if (process.env.CR_RUNTIME === 'desktop-local') return res.status(403).json({ error: 'Local 实例仅支持 PassPort 授权' });
  try {
    const result = await pool.query("SELECT value FROM settings WHERE key = 'setup_complete'");
    if (result.rows.length > 0) {
      return res.status(403).json({ error: '系统已初始化，无法再次执行 OOBE' });
    }
    next();
  } catch (error) {
    Logger.warn(`[OOBE] requireSetupMode: 数据库未就绪: ${error.message}`);
    return res.status(503).json({ error: '数据库尚未就绪，请稍后重试' });
  }
}

// Edition 迁移可在旧实例 setup_complete 后执行，但只能显式选择一次。
async function requireEditionSetup(req, res, next) {
  if (process.env.CR_RUNTIME === 'desktop-local') return res.status(403).json({ error: 'Local 实例 edition 不可修改' });
  try {
    if (await loadPersistedEdition(pool)) return res.status(403).json({ error: '实例 edition 已初始化，无法修改', type: 'edition_immutable' });
    const setup = await pool.query("SELECT 1 FROM settings WHERE key = 'setup_complete' LIMIT 1");
    if (setup.rows.length > 0) {
      if (!req.session?.user) return res.status(401).json({ error: '旧实例 edition 迁移需要管理员登录', type: 'admin_auth_required' });
      await requireAdmin(req, res, () => next());
      return;
    }
    next();
  } catch (error) {
    res.status(503).json({ error: '数据库尚未就绪，请稍后重试', type: 'edition_unavailable' });
  }
}

// 首步：选择安装 edition；实例初始化后不可修改
router.post('/setup/edition', requireEditionSetup, async (req, res) => {
  const requested = normalizeEdition(req.body?.edition);
  if (!requested) return res.status(400).json({ error: 'edition 只能是 personal 或 team', type: 'edition_invalid' });
  try {
    const setupState = await pool.query("SELECT 1 FROM settings WHERE key = 'setup_complete' LIMIT 1");
    const existingInstallation = setupState.rows.length > 0;
    const legacy = await inspectLegacyData(pool);
    if (legacy.hasLegacyData && req.body?.confirmExisting !== true) {
      return res.status(409).json({ error: '检测到历史安装数据。请确认兼容迁移，不会删除或转换现有数据。', type: 'existing_installation_confirmation_required' });
    }
    const edition = await initializeEdition(pool, requested, { confirmLegacy: legacy.hasLegacyData && req.body?.confirmExisting === true });
    res.json({ success: true, existingInstallation, setupComplete: existingInstallation, ...metadata(edition) });
  } catch (error) {
    const status = error.code === 'EDITION_CONFLICT' ? 409 : 400;
    res.status(status).json({ error: error.message, type: error.code === 'EDITION_CONFLICT' ? 'edition_conflict' : 'edition_invalid' });
  }
});

// 首步：选择账号系统模式；setup_complete 写入后不可修改
router.post('/setup/mode', requireSetupMode, async (req, res) => {
  try {
    const mode = await setAuthMode(req.body?.mode);
    res.json({ success: true, authMode: mode });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

// 飞书模式：创建管理员并完成 OOBE
router.post('/setup/admin', requireSetupMode, async (req, res) => {
  const { username, email, password } = req.body;
  let normalizedEmail;
  try { normalizedEmail = normalizeEmail(email); } catch (error) { return res.status(400).json({ error: error.message }); }
  const selectedMode = await getAuthMode();
  if (!selectedMode || !['feishu', 'passport'].includes(selectedMode)) {
    return res.status(400).json({ error: '请先选择账号系统模式' });
  }

  if (!username || !username.trim()) {
    return res.status(400).json({ error: '用户名不能为空' });
  }
  if (!password || password.length < 6) {
    return res.status(400).json({ error: '密码至少 6 位' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [731946]);
    // 中间件检查发生在事务外；并发请求必须在取得锁后重新确认初始化状态。
    const initialized = await client.query("SELECT 1 FROM settings WHERE key = 'setup_complete'");
    if (initialized.rows.length) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '系统已初始化，无法再次执行 OOBE' });
    }

    const { hashPassword } = require('../services/account/password');
    const { provisionAccount } = require('../services/account/provision');
    const passwordHash = await hashPassword(password);

    const provisioned = await provisionAccount(client, {
      provider: 'password',
      username: username.trim(),
      email: normalizedEmail,
      passwordHash,
      isAdmin: true,
      emailVerified: true,
      role: 'owner',
    });
    const adminUser = provisioned.user;

    Logger.info(`[OOBE] 管理员账号已创建: ${username}`);
    Logger.info(`[OOBE] 已为管理员分配 Team id=${provisioned.teamId}`);

    // 标记 OOBE 完成；模式必须先存在且为合法值
    const selected = await client.query("SELECT value FROM settings WHERE key = 'auth_mode' FOR UPDATE");
    if (!selected.rows.length || !decodeMode(selected.rows[0].value)) {
      throw Object.assign(new Error('请先选择账号系统模式'), { code: 'AUTH_MODE_REQUIRED' });
    }
    await client.query(
      "INSERT INTO settings (key, value) VALUES ('setup_complete', $1::jsonb) ON CONFLICT (key) DO NOTHING",
      [JSON.stringify({ completed_at: new Date().toISOString(), method: 'admin-created' })]
    );
    Logger.info('[OOBE] 初始化完成（仅管理员一步）');

    await client.query('COMMIT');
    const edition = await loadPersistedEdition(pool);
    res.json({ success: true, user: adminUser, ...(edition ? metadata(edition) : {}) });
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (_) { /* ignore */ }
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: '用户名或邮箱已存在' });
    }
    Logger.error('[OOBE] 创建管理员失败:', error);
    res.status(500).json({ error: '服务器错误: ' + (error.message || '未知') });
  } finally {
    client.release();
  }
});

module.exports = router;
