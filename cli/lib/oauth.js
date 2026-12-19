'use strict';

const os = require('node:os');
const { request } = require('./http');
const { isLoopbackBase } = require('./config');

const CLIENT_ID = 'crewrouter-cli';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const LOW_SCOPE = 'gateway:invoke';
const CLI_SCOPE = `${LOW_SCOPE} events:report console:read console:write keys:manage providers:manage authorizations:manage admin:manage`;

function sameOrigin(value, base) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== new URL(base).origin || url.username || url.password || url.hash) {
    throw new Error('OAuth 地址必须与当前实例同源');
  }
  return url.toString();
}

async function discoverOAuth(base, timeoutMs) {
  const target = new URL(base);
  if (target.protocol !== 'https:' && !isLoopbackBase(base)) throw new Error('远程 OAuth 实例需要 HTTPS');
  const response = await request(`${target.origin}/.well-known/oauth-authorization-server`, { timeoutMs });
  const data = response.json;
  if (response.statusCode !== 200 || !data?.grant_types_supported?.includes?.(DEVICE_GRANT)) {
    throw new Error('该实例未公布 OAuth 设备授权支持');
  }
  if (sameOrigin(data.issuer, base) !== `${target.origin}/`) throw new Error('OAuth issuer 与当前实例地址不一致');
  return {
    deviceEndpoint: sameOrigin(data.device_authorization_endpoint, base),
    tokenEndpoint: sameOrigin(data.token_endpoint, base),
    revokeEndpoint: data.revocation_endpoint ? sameOrigin(data.revocation_endpoint, base) : `${target.origin}/oauth/revoke`,
    account: data.account_oauth_supported === true,
  };
}

function requestOAuthForm(url, fields, timeoutMs) {
  return request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(), timeoutMs });
}

function localDevice() {
  return { device_name: String(os.hostname() || 'unknown').slice(0, 120), device_id: '' };
}

module.exports = { CLIENT_ID, DEVICE_GRANT, LOW_SCOPE, CLI_SCOPE, discoverOAuth, sameOrigin, requestOAuthForm, localDevice };
