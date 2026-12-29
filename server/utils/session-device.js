'use strict';

// 登录设备信息统一从会话中的 device 字段读取。旧会话没有该字段时，由
// 首次带登录态的请求补齐；lastSeenAt 按分钟节流，避免每个请求都写会话。

const MAX_USER_AGENT_LENGTH = 500;
const DEVICE_TOUCH_INTERVAL_MS = 60 * 1000;

function cleanUserAgent(value) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_USER_AGENT_LENGTH)
    : '';
}

function requestIp(req) {
  if (!req) return '';
  const headers = req.headers || {};
  const forwarded = headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 45);
  }
  const realIp = headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim().slice(0, 45);
  }
  const raw = req.ip || req.socket?.remoteAddress || '';
  return typeof raw === 'string' ? raw.replace(/^::ffff:/, '').slice(0, 45) : '';
}

function describeUserAgent(value) {
  const ua = cleanUserAgent(value);
  if (!ua) return { deviceName: '', browser: '', os: '' };
  const os = /iPhone|iPad|iPod/i.test(ua) ? 'iOS'
    : /Android/i.test(ua) ? 'Android'
      : /CrOS/i.test(ua) ? 'ChromeOS'
        : /Windows/i.test(ua) ? 'Windows'
          : /Mac OS X|Macintosh/i.test(ua) ? 'macOS'
            : /Linux/i.test(ua) ? 'Linux' : '';
  const browser = /crewrouter-cli/i.test(ua) ? 'CrewRouter CLI'
    : /crewrouter-helper/i.test(ua) ? 'CrewRouter Helper'
      : /CrewRouter[- ]Desktop/i.test(ua) ? 'CrewRouter Desktop'
        : /Edg\//i.test(ua) ? 'Edge'
          : /OPR\//i.test(ua) ? 'Opera'
            : /(?:Chrome|CriOS|Chromium)\//i.test(ua) ? 'Chrome'
              : /(?:Firefox|FxiOS)\//i.test(ua) ? 'Firefox'
                : /Safari\//i.test(ua) ? 'Safari' : '';
  return {
    deviceName: [browser, os].filter(Boolean).join(' · ') || ua.slice(0, 80),
    browser,
    os,
  };
}

function createDeviceSnapshot(req, options = {}) {
  const now = Date.now();
  const loginAt = Number.isFinite(Number(options.loginAt)) && Number(options.loginAt) > 0
    ? Number(options.loginAt)
    : now;
  return {
    ip: requestIp(req),
    userAgent: cleanUserAgent(req?.headers?.['user-agent']),
    loginAt,
    lastSeenAt: now,
  };
}

function ensureSessionDevice(req) {
  const session = req?.session;
  if (!session?.user || session.user.id == null) return null;
  const now = Date.now();
  if (!session.device || typeof session.device !== 'object') {
    session.device = createDeviceSnapshot(req, { loginAt: now });
    return session.device;
  }
  const device = session.device;
  const lastSeenAt = Number(device.lastSeenAt);
  if (!Number.isFinite(lastSeenAt) || now - lastSeenAt >= DEVICE_TOUCH_INTERVAL_MS) {
    device.lastSeenAt = now;
    if (!device.ip) device.ip = requestIp(req);
    if (!device.userAgent) device.userAgent = cleanUserAgent(req?.headers?.['user-agent']);
    if (!Number.isFinite(Number(device.loginAt)) || Number(device.loginAt) <= 0) device.loginAt = now;
  }
  return device;
}

function sessionDeviceMiddleware(req, _res, next) {
  ensureSessionDevice(req);
  next();
}

module.exports = {
  DEVICE_TOUCH_INTERVAL_MS,
  cleanUserAgent,
  requestIp,
  describeUserAgent,
  createDeviceSnapshot,
  ensureSessionDevice,
  sessionDeviceMiddleware,
};
