'use strict';

const signature = require('cookie-signature');

const SESSION_COOKIE_NAME = 'connect.sid';

function decodeCookieValue(value) {
  try {
    return decodeURIComponent(value);
  } catch (_) {
    return value;
  }
}

function isSignedSessionValue(value, secrets) {
  const decoded = decodeCookieValue(value);
  if (!decoded.startsWith('s:')) return false;
  const payload = decoded.slice(2);
  return secrets.some(secret => signature.unsign(payload, secret) !== false);
}

function isSecureRequest(req) {
  return req.secure === true || req.protocol === 'https' || req.socket?.encrypted === true;
}

// 跨站 iframe 中，Lax 会话 Cookie 不会随子请求发送，未分区 Cookie 也会被
// 第三方 Cookie 策略丢弃。登录页在 iframe 内主动声明嵌入来源后，改为
// Partitioned + SameSite=None，让每个外层站点各自持有一份登录会话。
function applyEmbeddedSessionCookie(req) {
  if (!req.session?.cookie || String(req.get('x-crewrouter-embed') || '') !== '1') return;
  if (!isSecureRequest(req)) return;
  req.session.cookie.sameSite = 'none';
  req.session.cookie.secure = true;
  req.session.cookie.partitioned = true;
}

// Session cookies are keyed by path, so a stale `connect.sid` set for a longer
// path is not overwritten by the login cookie. Expire the known authenticated
// pages on logout so the browser cannot fall back to an older session there.
const SESSION_COOKIE_PATHS = ['/', '/console'];

function clearSessionCookies(res) {
  for (const path of SESSION_COOKIE_PATHS) {
    res.clearCookie(SESSION_COOKIE_NAME, { path });
  }
}

/**
 * Browsers may send multiple `connect.sid` cookies when an older cookie uses a
 * longer path or a different domain. HTTP cookie ordering puts longer paths
 * first, so express-session would read the stale cookie and ignore the cookie
 * issued by the login response. Reorder the header so the newest valid signed
 * cookie (the last one) is read first.
 */
function preferLatestSessionCookie(secret) {
  const secrets = (Array.isArray(secret) ? secret : [secret]).filter(Boolean);
  return function moveLatestSessionCookieFirst(req, res, next) {
    const header = req.headers?.cookie;
    if (typeof header !== 'string' || !header.includes(`${SESSION_COOKIE_NAME}=`) || !secrets.length) {
      return next();
    }

    const parts = header.split(';');
    const candidates = [];
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      const equals = part.indexOf('=');
      if (equals < 0 || part.slice(0, equals).trim() !== SESSION_COOKIE_NAME) continue;
      candidates.push({ index, value: part.slice(equals + 1).trim() });
    }
    if (candidates.length < 2) return next();

    let preferred = candidates[candidates.length - 1];
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      if (isSignedSessionValue(candidates[index].value, secrets)) {
        preferred = candidates[index];
        break;
      }
    }
    if (preferred.index === 0) return next();

    const [cookie] = parts.splice(preferred.index, 1);
    parts.unshift(cookie.trim());
    req.headers.cookie = parts.join(';');
    return next();
  };
}

module.exports = {
  SESSION_COOKIE_NAME,
  preferLatestSessionCookie,
  isSignedSessionValue,
  applyEmbeddedSessionCookie,
  clearSessionCookies,
};