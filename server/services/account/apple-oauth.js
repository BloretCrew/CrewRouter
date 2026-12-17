'use strict';

const crypto = require('node:crypto');
const oidc = require('./oidc-verify');

const AUTHORIZATION_ENDPOINT = 'https://appleid.apple.com/auth/authorize';
const TOKEN_ENDPOINT = 'https://appleid.apple.com/auth/token';
const JWKS_URI = 'https://appleid.apple.com/auth/keys';
const ISSUER = 'https://appleid.apple.com';

function appleConfig(source = {}) {
  const cfg = source.apple || source;
  return {
    servicesId: String(cfg?.servicesId || '').trim(),
    teamId: String(cfg?.teamId || '').trim(),
    keyId: String(cfg?.keyId || '').trim(),
    privateKey: String(cfg?.privateKey || '').replace(/\\n/g, '\n').trim(),
    redirectUri: String(cfg?.redirectUri || '').trim(),
  };
}

function configured(cfg) {
  return Boolean(cfg.servicesId && cfg.teamId && cfg.keyId && cfg.privateKey && cfg.redirectUri);
}

function authorizeUrl(cfg, { state, nonce, redirectUri = cfg.redirectUri }) {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('response_mode', 'form_post');
  url.searchParams.set('client_id', cfg.servicesId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', 'name email');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  return url.toString();
}

function signClientSecret(cfg, now = Date.now()) {
  const issuedAt = Math.floor(now / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: cfg.keyId })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: cfg.teamId,
    iat: issuedAt,
    exp: issuedAt + 300,
    aud: ISSUER,
    sub: cfg.servicesId,
  })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: cfg.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${signature.toString('base64url')}`;
}

async function exchangeCode(cfg, code, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: cfg.servicesId,
      client_secret: signClientSecret(cfg),
      redirect_uri: cfg.redirectUri,
    }).toString(),
    signal: AbortSignal.timeout(oidc.REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body.id_token !== 'string') {
    throw Object.assign(new Error(`Apple 令牌交换失败 (${response.status})`), { code: 'apple_token_failed' });
  }
  return body.id_token;
}

async function verifyIdToken(token, { clientId, nonce, now, fetchImpl }) {
  const result = await oidc.verifyWithJwks(token, JWKS_URI, {
    clientId, nonce, now, fetchImpl, issuer: ISSUER, cacheKey: JWKS_URI,
  });
  if (result.error) throw Object.assign(new Error(`Apple ID Token 校验失败: ${result.error}`), { code: 'apple_id_token_invalid' });
  return result.claims;
}

function parseUserField(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 8192) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const pick = (value, max = 255) => typeof value === 'string'
      ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) || null
      : null;
    return {
      email: pick(parsed.email, 255),
      name: [pick(parsed.name?.firstName, 100), pick(parsed.name?.lastName, 100)].filter(Boolean).join(' ').slice(0, 255) || null,
    };
  } catch { return null; }
}

module.exports = { appleConfig, configured, authorizeUrl, signClientSecret, exchangeCode, verifyIdToken, parseUserField, AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, JWKS_URI };
