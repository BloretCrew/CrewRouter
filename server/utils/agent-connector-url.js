'use strict';

// 连接器服务地址推导。配对接口与 OAuth 自助注册共用同一套规则，
// 避免两处对 publicOrigin / 回环地址 / HTTPS 的处理发生漂移。

const config = require('../config-loader');

function originFor(req, cfg = config) {
  const configured = String(cfg?.app?.publicOrigin || '').trim();
  if (configured) {
    const parsed = new URL(configured);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw Object.assign(new Error('publicOrigin 必须使用 http 或 https'), { status: 500 });
    }
    return parsed.origin;
  }
  return `${req.protocol}://${req.get('host')}`.replace(/\/$/, '');
}

function websocketUrl(req, cfg = config) {
  const origin = originFor(req, cfg);
  let parsed;
  try { parsed = new URL(origin); } catch (_) {
    const error = new Error('无法确定连接器地址');
    error.status = 500;
    throw error;
  }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
    || parsed.hostname === '[::1]' || parsed.hostname === '::1';
  if (parsed.protocol === 'http:' && !loopback) {
    throw Object.assign(new Error('非本机连接器地址必须使用 HTTPS'), { status: 500 });
  }
  const protocol = parsed.protocol === 'http:' ? 'ws:' : 'wss:';
  const host = parsed.hostname === 'localhost' ? `127.0.0.1${parsed.port ? `:${parsed.port}` : ''}` : parsed.host;
  return `${protocol}//${host}/api/connectors/ws`;
}

module.exports = { originFor, websocketUrl };