'use strict';

// 用户端 子路由：登录设备。列出当前账号所有未过期会话，并支持退出指定设备或其他设备。

const express = require('express');
const crypto = require('crypto');

const router = express.Router();

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { requireAuth } = require('../../middleware/auth');
const { ACTIONS, logAction } = require('../../utils/audit-log');
const { clearSessionCookies } = require('../../middleware/session-cookie');
const { describeUserAgent, ensureSessionDevice } = require('../../utils/session-device');

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

function hashSessionId(sid) {
  return crypto.createHash('sha256').update(String(sid)).digest('base64url').slice(0, 32);
}

function parseSession(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function toIso(value) {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toIsoFromMs(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return toIso(new Date(numeric));
}

function sessionBelongsTo(sess, userId) {
  return Number(sess?.user?.id) === Number(userId);
}

function storeAll(store) {
  return new Promise((resolve, reject) => {
    try {
      store.all((error, sessions) => error ? reject(error) : resolve(sessions || {}));
    } catch (error) {
      reject(error);
    }
  });
}

async function listRawUserSessions(req, userId) {
  const store = req.sessionStore;
  if (typeof store?.all === 'function') {
    const sessions = await storeAll(store);
    return Object.entries(sessions)
      .map(([sid, value]) => ({ sid, sess: parseSession(value), expire: null }))
      .filter(item => item.sess && sessionBelongsTo(item.sess, userId));
  }
  try {
    const result = await pool.query(
      `SELECT sid, sess, expire
         FROM user_sessions
        WHERE expire > NOW()
          AND sess->'user'->>'id' = $1`,
      [String(userId)]
    );
    return result.rows
      .map(row => ({ sid: row.sid, sess: parseSession(row.sess), expire: row.expire }))
      .filter(item => item.sess);
  } catch (error) {
    // 内存会话模式下 user_sessions 表可能不存在；此时仍返回当前会话。
    if (error?.code === '42P01') {
      const current = parseSession(req.session);
      return current && sessionBelongsTo(current, userId)
        ? [{ sid: req.sessionID, sess: current, expire: null }]
        : [];
    }
    throw error;
  }
}

function inferExpire(sess) {
  const expires = sess?.cookie?.expires;
  if (expires) return expires;
  const maxAge = Number(sess?.cookie?.originalMaxAge);
  return Number.isFinite(maxAge) && maxAge > 0 ? new Date(Date.now() + maxAge) : null;
}

function formatDevice(sid, sess, expire, currentSid) {
  const device = sess.device && typeof sess.device === 'object' ? sess.device : {};
  const described = describeUserAgent(device.userAgent);
  return {
    id: hashSessionId(sid),
    current: sid === currentSid,
    deviceName: described.deviceName || '',
    browser: described.browser || '',
    os: described.os || '',
    ip: typeof device.ip === 'string' ? device.ip.slice(0, 45) : '',
    userAgent: typeof device.userAgent === 'string' ? device.userAgent.slice(0, 500) : '',
    loginAt: toIsoFromMs(device.loginAt),
    lastActiveAt: toIsoFromMs(device.lastSeenAt) || toIsoFromMs(device.loginAt),
    expiresAt: toIso(expire) || toIso(inferExpire(sess)),
  };
}

function sortDevices(devices) {
  const timeOf = (value) => {
    const time = value ? new Date(value).getTime() : 0;
    return Number.isFinite(time) ? time : 0;
  };
  return devices.sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    const active = timeOf(b.lastActiveAt) - timeOf(a.lastActiveAt);
    if (active !== 0) return active;
    return timeOf(b.loginAt) - timeOf(a.loginAt);
  });
}

function destroySession(req, sid) {
  return new Promise((resolve, reject) => {
    if (typeof req.sessionStore?.destroy !== 'function') {
      return reject(new Error('会话存储不可用'));
    }
    req.sessionStore.destroy(sid, error => error ? reject(error) : resolve());
  });
}

function destroyCurrentSession(req) {
  return new Promise((resolve, reject) => {
    if (typeof req.session?.destroy === 'function') {
      return req.session.destroy(error => error ? reject(error) : resolve());
    }
    destroySession(req, req.sessionID).then(resolve, reject);
  });
}

function auditRevoke(req, description, details) {
  logAction({
    userId: req.authUser.id,
    username: req.authUser.username,
    isAdmin: req.authUser.isAdmin === true,
    action: ACTIONS.USER_SESSION_REVOKE,
    resourceType: 'session',
    resourceId: details?.targetId || null,
    description,
    details,
    ip: req.ip,
    userAgent: req.headers?.['user-agent'],
    status: 200,
  });
}

router.get('/login-devices', requireAuth, async (req, res) => {
  try {
    ensureSessionDevice(req);
    const userId = req.authUser.id;
    const currentSid = typeof req.sessionID === 'string' ? req.sessionID : '';
    const rows = await listRawUserSessions(req, userId);
    const bySid = new Map(rows.map(row => [row.sid, row]));
    if (currentSid && !bySid.has(currentSid) && sessionBelongsTo(req.session, userId)) {
      bySid.set(currentSid, { sid: currentSid, sess: req.session, expire: inferExpire(req.session) });
    }
    const devices = sortDevices([...bySid.values()].map((row) => {
      const sess = row.sid === currentSid && req.session ? req.session : row.sess;
      return formatDevice(row.sid, sess, row.expire, currentSid);
    }));
    res.set('Cache-Control', 'no-store');
    res.json({ devices });
  } catch (error) {
    Logger.error('[登录设备] 列表读取失败:', error);
    res.status(500).json({ error: '读取登录设备失败' });
  }
});

router.post('/login-devices/revoke-others', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const currentSid = typeof req.sessionID === 'string' ? req.sessionID : '';
    const rows = await listRawUserSessions(req, userId);
    const targets = rows.filter(row => row.sid !== currentSid);
    for (const target of targets) {
      await destroySession(req, target.sid);
    }
    auditRevoke(req, `退出其他登录设备（${targets.length} 台）`, { count: targets.length });
    res.json({ success: true, revokedCount: targets.length });
  } catch (error) {
    Logger.error('[登录设备] 批量退出失败:', error);
    res.status(500).json({ error: '退出其他设备失败' });
  }
});

router.delete('/login-devices/:id', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (!DEVICE_ID_PATTERN.test(id)) {
      return res.status(400).json({ error: '设备标识无效' });
    }
    const userId = req.authUser.id;
    const currentSid = typeof req.sessionID === 'string' ? req.sessionID : '';
    const rows = await listRawUserSessions(req, userId);
    const target = rows.find(row => hashSessionId(row.sid) === id);
    if (!target) {
      return res.status(404).json({ error: '该设备已退出或不存在' });
    }
    const isCurrent = target.sid === currentSid;
    if (isCurrent) {
      await destroyCurrentSession(req);
      clearSessionCookies(res);
    } else {
      await destroySession(req, target.sid);
    }
    auditRevoke(req, isCurrent ? '退出当前登录设备' : '退出登录设备', { self: isCurrent, targetId: id });
    res.json({ success: true, revokedCurrent: isCurrent });
  } catch (error) {
    Logger.error('[登录设备] 退出设备失败:', error);
    res.status(500).json({ error: '退出设备失败' });
  }
});

module.exports = router;
