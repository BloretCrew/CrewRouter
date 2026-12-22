const axios = require('axios');
const config = require('../config-loader');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { validateUrl, normalizeAllowlistOrigin } = require('./url-validator');
const { createPinnedHttpAgents } = require('./pinned-http-agents');

const NOTIFICATION_TYPES = {
  QUOTA_INSUFFICIENT: 'quota_insufficient',
  REQUEST_ERROR: 'request_error',
};

const NOTIFICATION_TITLES = {
  [NOTIFICATION_TYPES.QUOTA_INSUFFICIENT]: '额度不足',
  [NOTIFICATION_TYPES.REQUEST_ERROR]: '请求异常',
};

// 插件通知渠道注册表：插件经 ctx.registerNotificationChannel({ name, label, send }) 注册。
// 渠道在站内信 + Bark 之后 best-effort 调用，失败不影响通知主流程。
const pluginChannels = new Map();
const MAX_CHANNELS_PER_PLUGIN = 10;

function registerPluginChannel(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerNotificationChannel 需要插件 ID');
  const name = String(definition.name || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(name)) throw new Error(`通知渠道名称无效: ${definition.name || ''}`);
  if (typeof definition.send !== 'function') throw new Error(`通知渠道 ${name} 需要 send 函数`);
  if (pluginChannels.has(name)) throw new Error(`通知渠道 ${name} 已被占用`);
  const ownCount = [...pluginChannels.values()].filter(item => item.pluginId === pluginId).length;
  if (ownCount >= MAX_CHANNELS_PER_PLUGIN) throw new Error(`每个插件最多注册 ${MAX_CHANNELS_PER_PLUGIN} 个通知渠道`);
  const entry = {
    pluginId,
    name,
    label: typeof definition.label === 'string' && definition.label.trim() ? definition.label.trim().slice(0, 100) : name,
    description: typeof definition.description === 'string' ? definition.description.trim().slice(0, 300) : '',
    send: definition.send,
  };
  pluginChannels.set(name, entry);
  return { name: entry.name, label: entry.label, description: entry.description };
}

function unregisterPluginChannels(pluginId) {
  let removed = 0;
  for (const [name, entry] of pluginChannels.entries()) {
    if (entry.pluginId === pluginId) { pluginChannels.delete(name); removed++; }
  }
  return removed;
}

function listPluginChannels() {
  return [...pluginChannels.values()].map(entry => ({
    name: entry.name, label: entry.label, description: entry.description, pluginId: entry.pluginId,
  }));
}

async function dispatchPluginChannels({ userId, type, title, body, metadata = {}, event = 'user.notification' }) {
  if (!pluginChannels.size) return;
  const payload = {
    userId: userId ?? null,
    type: String(type || '').slice(0, 64),
    title: truncate(title, 200),
    body: truncate(body, 4000),
    metadata: metadata && typeof metadata === 'object' ? JSON.parse(JSON.stringify(metadata)) : {},
    timestamp: new Date().toISOString(),
  };
  for (const entry of pluginChannels.values()) {
    try {
      Promise.resolve(entry.send(payload, { event })).catch(error => {
        Logger.warn(`[通知] 插件渠道 ${entry.name} 发送失败: ${error.message}`);
      });
    } catch (error) {
      Logger.warn(`[通知] 插件渠道 ${entry.name} 发送失败: ${error.message}`);
    }
  }
}

function normalizeEndpoint(endpoint) {
  const value = String(endpoint || 'https://api.day.app').trim().replace(/\/+$/, '');
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function barkPrivateOriginAllowlist() {
  return String(process.env.CR_BARK_PRIVATE_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean);
}

function isExplicitlyAllowedPrivateOrigin(url) {
  return barkPrivateOriginAllowlist().some(value => normalizeAllowlistOrigin(value) === url.origin.toLowerCase());
}

async function validateBarkEndpoint(endpoint) {
  const normalized = normalizeEndpoint(endpoint);
  if (!normalized) return { ok: false, error: 'Bark 服务地址无效' };
  const url = new URL(normalized);
  if (url.protocol === 'http:' && !isExplicitlyAllowedPrivateOrigin(url)) {
    return { ok: false, error: '公网 Bark 服务地址必须使用 HTTPS' };
  }
  return validateUrl(url.toString(), { allowedPrivateOrigins: barkPrivateOriginAllowlist() });
}

function truncate(value, max = 4000) {
  const text = String(value == null ? '' : value);
  return text.length > max ? text.slice(0, max) : text;
}

/** Bark 图标必须能被手机公网访问，未配置 publicOrigin 时不传，避免推送到错误地址。 */
function barkIconUrl() {
  const origin = String(config.app?.publicOrigin || '').trim().replace(/\/$/, '');
  if (!origin) return '';
  try {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    return `${url.origin}/icon-192.png`;
  } catch {
    return '';
  }
}

async function getNotificationSettings(userId) {
  const result = await pool.query(
    `SELECT bark_enabled, bark_server_key, bark_endpoint,
            notify_quota_enabled, notify_error_enabled
     FROM users WHERE id = $1`,
    [userId]
  );
  const row = result.rows[0] || {};
  return {
    barkEnabled: row.bark_enabled === true,
    barkServerKey: row.bark_server_key || '',
    barkEndpoint: row.bark_endpoint || 'https://api.day.app',
    notifyQuota: row.notify_quota_enabled !== false,
    notifyErrors: row.notify_error_enabled !== false,
  };
}

async function updateNotificationSettings(userId, settings) {
  const endpointCheck = await validateBarkEndpoint(settings.barkEndpoint || 'https://api.day.app');
  if (!endpointCheck.ok) throw new Error(`Bark 服务地址安全校验失败: ${endpointCheck.error}`);
  const endpoint = endpointCheck.url.toString().replace(/\/$/, '');
  const serverKey = String(settings.barkServerKey || '').trim();
  if (settings.barkEnabled && !serverKey) throw new Error('启用 Bark 通知前请输入 Server Key');

  await pool.query(
    `UPDATE users SET bark_enabled = $2, bark_server_key = $3, bark_endpoint = $4,
      notify_quota_enabled = $5, notify_error_enabled = $6,
      updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [userId, !!settings.barkEnabled, serverKey || null, endpoint,
      settings.notifyQuota !== false, settings.notifyErrors !== false]
  );
}

async function createNotification(userId, type, title, body, metadata = {}) {
  const result = await pool.query(
    `INSERT INTO user_notifications (user_id, type, title, body, metadata)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
    [userId, type, truncate(title, 200), truncate(body), JSON.stringify(metadata || {})]
  );
  return result.rows[0];
}

async function sendBark(userId, title, body) {
  const settings = await getNotificationSettings(userId);
  if (!settings.barkEnabled || !settings.barkServerKey) return { skipped: true };
  const endpointCheck = await validateBarkEndpoint(settings.barkEndpoint);
  if (!endpointCheck.ok) return { success: false, error: `Bark 服务地址安全校验失败: ${endpointCheck.error}` };
  const endpoint = endpointCheck.url.toString().replace(/\/$/, '');
  try {
    const agents = createPinnedHttpAgents(endpointCheck);
    const payload = {
      title: truncate(title, 200),
      body: truncate(body),
      group: 'CrewRouter',
    };
    const icon = barkIconUrl();
    if (icon) payload.icon = icon;
    try {
      await axios.post(`${endpoint}/${encodeURIComponent(settings.barkServerKey)}`, payload, {
        timeout: 10000, maxRedirects: 0, proxy: false, httpAgent: agents.httpAgent, httpsAgent: agents.httpsAgent,
        validateStatus: status => status >= 200 && status < 300 });
    } finally {
      agents.destroy();
    }
    return { success: true };
  } catch (error) {
    Logger.warn(`[通知] Bark 发送失败 userId=${userId}: ${error.message}`);
    return { success: false, error: error.message };
  }
}

async function notifyUser(userId, type, body, metadata = {}) {
  if (!userId) return;
  try {
    const settings = await getNotificationSettings(userId);
    if (type === NOTIFICATION_TYPES.QUOTA_INSUFFICIENT && !settings.notifyQuota) return;
    if (type === NOTIFICATION_TYPES.REQUEST_ERROR && !settings.notifyErrors) return;

    const title = NOTIFICATION_TITLES[type] || '系统通知';
    // 同一用户同一类型 5 分钟内只发送一次，避免重试/并发造成通知轰炸。
    const recent = await pool.query(
      `SELECT id FROM user_notifications
       WHERE user_id = $1 AND type = $2 AND created_at > NOW() - INTERVAL '5 minutes' LIMIT 1`,
      [userId, type]
    );
    if (recent.rows.length) return;

    await createNotification(userId, type, title, body, metadata);
    await sendBark(userId, title, body);
    dispatchPluginChannels({ userId, type, title, body, metadata });
  } catch (error) {
    Logger.warn(`[通知] 创建通知失败 userId=${userId}: ${error.message}`);
  }
}

async function listNotifications(userId, limit = 50, before = null) {
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
  const cursor = Number.parseInt(before, 10);
  const hasCursor = Number.isFinite(cursor) && cursor > 0;
  const result = hasCursor
    ? await pool.query(
      `SELECT id, type, title, body, metadata, read_at, created_at
       FROM user_notifications WHERE user_id = $1 AND id < $3
       ORDER BY id DESC LIMIT $2`,
      [userId, safeLimit, cursor]
    )
    : await pool.query(
      `SELECT id, type, title, body, metadata, read_at, created_at
       FROM user_notifications WHERE user_id = $1
       ORDER BY id DESC LIMIT $2`,
      [userId, safeLimit]
    );
  return result.rows;
}

async function markNotificationRead(userId, id) {
  const result = await pool.query(
    `UPDATE user_notifications SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
     WHERE id = $1 AND user_id = $2 RETURNING id`, [id, userId]
  );
  return result.rowCount > 0;
}

async function deleteNotification(userId, id) {
  const result = await pool.query(
    'DELETE FROM user_notifications WHERE id = $1 AND user_id = $2', [id, userId]
  );
  return result.rowCount > 0;
}

async function clearNotifications(userId) {
  await pool.query('DELETE FROM user_notifications WHERE user_id = $1', [userId]);
}

module.exports = {
  NOTIFICATION_TYPES,
  registerPluginChannel,
  unregisterPluginChannels,
  listPluginChannels,
  dispatchPluginChannels,
  getNotificationSettings,
  updateNotificationSettings,
  createNotification,
  notifyUser,
  sendBark,
  listNotifications,
  markNotificationRead,
  deleteNotification,
  clearNotifications,
};
