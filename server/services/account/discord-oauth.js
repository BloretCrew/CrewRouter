'use strict';

// Discord OAuth2 外部 HTTP 边界。access token 只在本模块内短暂使用，调用方不得落库。
const AUTHORIZATION_ENDPOINT = 'https://discord.com/oauth2/authorize';
const TOKEN_ENDPOINT = 'https://discord.com/api/oauth2/token';
const USER_ENDPOINT = 'https://discord.com/api/users/@me';
const REQUEST_TIMEOUT_MS = 10_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function discordConfig(source = {}) {
  const cfg = source.discord || source;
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
  url.searchParams.set('scope', 'identify email');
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
    throw Object.assign(new Error(`Discord 令牌交换失败 (${response.status})`), { code: 'discord_token_failed' });
  }
  return body.access_token;
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 255 && EMAIL_PATTERN.test(email) ? email : null;
}

async function fetchUser(accessToken, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const response = await fetch(USER_ENDPOINT, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const user = await response.json().catch(() => null);
  if (!response.ok || !user || typeof user.id !== 'string' || !user.id || user.id.length > 128) {
    throw Object.assign(new Error(`Discord 用户信息请求失败 (${response.status})`), { code: 'discord_userinfo_failed' });
  }
  const username = typeof user.username === 'string' ? user.username.trim().slice(0, 100) : '';
  const globalName = typeof user.global_name === 'string' ? user.global_name.trim().slice(0, 255) : '';
  const email = user.verified === true ? normalizeEmail(user.email) : null;
  const avatarHash = typeof user.avatar === 'string' && /^[A-Za-z0-9_]+$/.test(user.avatar)
    ? user.avatar.slice(0, 128)
    : null;
  const avatar = avatarHash
    ? `https://cdn.discordapp.com/avatars/${encodeURIComponent(user.id)}/${avatarHash}.${avatarHash.startsWith('a_') ? 'gif' : 'png'}`.slice(0, 500)
    : null;
  return {
    id: user.id,
    username,
    globalName,
    discriminator: typeof user.discriminator === 'string' ? user.discriminator.slice(0, 16) : null,
    displayName: (globalName || username || `Discord ${user.id}`).slice(0, 255),
    email,
    emailVerified: Boolean(email && user.verified === true),
    avatar,
  };
}

module.exports = {
  discordConfig, configured, authorizeUrl, exchangeCode, fetchUser, normalizeEmail,
  AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, USER_ENDPOINT,
};
