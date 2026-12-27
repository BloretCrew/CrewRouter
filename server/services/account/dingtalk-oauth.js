'use strict';

// 钉钉开放平台新版扫码登录 OAuth2 外部 HTTP 边界。access token 不落库。
const AUTHORIZATION_ENDPOINT = 'https://login.dingtalk.com/oauth2/auth';
const TOKEN_ENDPOINT = 'https://api.dingtalk.com/v1.0/oauth2/userAccessToken';
const USER_ENDPOINT = 'https://api.dingtalk.com/v1.0/contact/users/me';
const REQUEST_TIMEOUT_MS = 10_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function dingtalkConfig(source = {}) {
  const cfg = source.dingtalk || source;
  return {
    clientId: String(cfg?.clientId || '').trim(),
    clientSecret: String(cfg?.clientSecret || '').trim(),
    redirectUri: String(cfg?.redirectUri || '').trim(),
  };
}

function configured(cfg) { return Boolean(cfg.clientId && cfg.clientSecret && cfg.redirectUri); }

function authorizeUrl(cfg, { state }) {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('scope', 'openid');
  url.searchParams.set('state', state);
  url.searchParams.set('prompt', 'consent');
  return url.toString();
}

async function exchangeCode(cfg, code, _codeVerifier, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
      code,
      grantType: 'authorization_code',
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body.accessToken !== 'string' || !body.accessToken) {
    throw Object.assign(new Error(`钉钉令牌交换失败 (${response.status})`), { code: 'dingtalk_token_failed' });
  }
  return body.accessToken;
}

async function fetchUser(accessToken, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const response = await fetch(USER_ENDPOINT, {
    headers: { Accept: 'application/json', 'x-acs-dingtalk-access-token': accessToken },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const user = await response.json().catch(() => null);
  const subject = typeof user?.unionId === 'string' && user.unionId ? user.unionId : (typeof user?.openId === 'string' ? user.openId : '');
  if (!response.ok || !subject || subject.length > 128) {
    throw Object.assign(new Error(`钉钉用户信息请求失败 (${response.status})`), { code: 'dingtalk_userinfo_failed' });
  }
  const nickname = String(user.nick || user.name || '').trim().slice(0, 255);
  const email = typeof user.email === 'string' && EMAIL_PATTERN.test(user.email.trim().toLowerCase())
    ? user.email.trim().toLowerCase().slice(0, 255)
    : null;
  return {
    id: subject,
    displayName: nickname || `钉钉 ${subject.slice(0, 8)}`,
    avatar: typeof user.avatarUrl === 'string' && user.avatarUrl.startsWith('https://') ? user.avatarUrl : null,
    email,
    // 通讯录接口未给出邮箱验证标记，按未验证处理。
    emailVerified: false,
    openid: typeof user.openId === 'string' ? user.openId : null,
    unionid: typeof user.unionId === 'string' ? user.unionId : null,
  };
}

module.exports = {
  dingtalkConfig, configured, authorizeUrl, exchangeCode, fetchUser,
  AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, USER_ENDPOINT,
};
