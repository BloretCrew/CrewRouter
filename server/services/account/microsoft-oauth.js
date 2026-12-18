'use strict';

// Microsoft identity platform OAuth2 + Microsoft Graph 外部 HTTP 边界。access token 不得落库。
const AUTHORIZATION_ENDPOINT = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
const TOKEN_ENDPOINT = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const USER_ENDPOINT = 'https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName,otherMails';
const REQUEST_TIMEOUT_MS = 10_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function microsoftConfig(source = {}) {
  const cfg = source.microsoft || source;
  return {
    clientId: String(cfg?.clientId || '').trim(),
    clientSecret: String(cfg?.clientSecret || '').trim(),
    redirectUri: String(cfg?.redirectUri || '').trim(),
  };
}

function configured(cfg) { return Boolean(cfg.clientId && cfg.clientSecret && cfg.redirectUri); }

function authorizeUrl(cfg, { state, challenge, redirectUri = cfg.redirectUri }) {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_mode', 'query');
  url.searchParams.set('scope', 'openid profile email User.Read');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function exchangeCode(cfg, code, codeVerifier, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const form = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: codeVerifier,
  });
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body.access_token !== 'string' || !body.access_token) {
    throw Object.assign(new Error(`Microsoft 令牌交换失败 (${response.status})`), { code: 'microsoft_token_failed' });
  }
  return body.access_token;
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 255 && EMAIL_PATTERN.test(email) ? email : null;
}

function pickEmail(user) {
  const preferred = normalizeEmail(user?.mail);
  if (preferred) return preferred;
  const upn = normalizeEmail(user?.userPrincipalName);
  if (upn) return upn;
  if (Array.isArray(user?.otherMails)) {
    for (const item of user.otherMails) {
      const email = normalizeEmail(item);
      if (email) return email;
    }
  }
  return null;
}

async function fetchUser(accessToken, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const response = await fetch(USER_ENDPOINT, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const user = await response.json().catch(() => null);
  if (!response.ok || !user || typeof user.id !== 'string' || !user.id || user.id.length > 128) {
    throw Object.assign(new Error(`Microsoft 用户信息请求失败 (${response.status})`), { code: 'microsoft_userinfo_failed' });
  }
  const displayName = String(user.displayName || user.mail || user.userPrincipalName || `Microsoft ${user.id}`).trim().slice(0, 255);
  return {
    id: user.id,
    displayName,
    email: pickEmail(user),
    // Graph /me 不提供明确的邮箱验证标记，按未验证处理，由账号碰撞策略决定是否允许自动关联。
    emailVerified: false,
    userPrincipalName: typeof user.userPrincipalName === 'string' ? user.userPrincipalName.slice(0, 255) : null,
  };
}

module.exports = {
  microsoftConfig, configured, authorizeUrl, exchangeCode, fetchUser, normalizeEmail, pickEmail,
  AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, USER_ENDPOINT,
};
