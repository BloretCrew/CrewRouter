'use strict';

const AUTHORIZATION_ENDPOINT = 'https://x.com/i/oauth2/authorize';
const TOKEN_ENDPOINT = 'https://api.x.com/2/oauth2/token';
const USER_ENDPOINT = 'https://api.x.com/2/users/me';
const REQUEST_TIMEOUT_MS = 10_000;

function xConfig(source = {}) {
  const cfg = source.x || source;
  return {
    clientId: String(cfg?.clientId || '').trim(),
    clientSecret: String(cfg?.clientSecret || '').trim(),
    redirectUri: String(cfg?.redirectUri || '').trim(),
  };
}

function configured(cfg) { return Boolean(cfg.clientId && cfg.redirectUri); }

function authorizeUrl(cfg, { state, challenge, redirectUri = cfg.redirectUri }) {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  // X API v2 的 Users lookup（含 GET /2/users/me）要求同时授予 tweet.read 与 users.read。
  url.searchParams.set('scope', 'users.read tweet.read');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function exchangeCode(cfg, code, codeVerifier, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const form = new URLSearchParams({
    grant_type: 'authorization_code', code, redirect_uri: cfg.redirectUri, code_verifier: codeVerifier,
  });
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (cfg.clientSecret) {
    headers.authorization = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`;
  } else {
    form.set('client_id', cfg.clientId);
  }
  const response = await fetch(TOKEN_ENDPOINT, { method: 'POST', headers, body: form.toString(), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body.access_token !== 'string') {
    throw Object.assign(new Error(`X 令牌交换失败 (${response.status})`), { code: 'x_token_failed' });
  }
  return body.access_token;
}

async function fetchUser(accessToken, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const response = await fetch(`${USER_ENDPOINT}?user.fields=name,username,profile_image_url`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null);
  const user = body?.data;
  if (!response.ok || !user || typeof user.id !== 'string' || !user.id || typeof user.username !== 'string' || !user.username) {
    throw Object.assign(new Error(`X 用户信息请求失败 (${response.status})`), { code: 'x_userinfo_failed' });
  }
  return {
    id: user.id,
    username: user.username.slice(0, 100),
    name: typeof user.name === 'string' && user.name.trim() ? user.name.trim().slice(0, 255) : user.username.slice(0, 255),
    avatar: typeof user.profile_image_url === 'string' ? user.profile_image_url.slice(0, 500) : null,
  };
}

module.exports = { xConfig, configured, authorizeUrl, exchangeCode, fetchUser, AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, USER_ENDPOINT };
