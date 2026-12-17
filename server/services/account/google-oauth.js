'use strict';

const oidc = require('./oidc-verify');

const AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

function googleConfig(source = {}) {
  const cfg = source.google || source;
  return {
    clientId: String(cfg?.clientId || '').trim(),
    clientSecret: String(cfg?.clientSecret || '').trim(),
    redirectUri: String(cfg?.redirectUri || '').trim(),
  };
}

function configured(cfg) {
  return Boolean(cfg.clientId && cfg.clientSecret && cfg.redirectUri);
}

function authorizeUrl(cfg, { state, nonce, challenge, redirectUri = cfg.redirectUri }) {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function exchangeCode(cfg, code, codeVerifier, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code,
      client_id: cfg.clientId, client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri, code_verifier: codeVerifier,
    }).toString(),
    signal: AbortSignal.timeout(oidc.REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body.id_token !== 'string') {
    throw Object.assign(new Error(`Google 令牌交换失败 (${response.status})`), { code: 'google_token_failed' });
  }
  return body.id_token;
}

async function verifyIdToken(token, { clientId, nonce, now, fetchImpl }) {
  const result = await oidc.verifyWithJwks(token, JWKS_URI, {
    clientId, nonce, now, fetchImpl, issuers: ISSUERS, cacheKey: JWKS_URI,
  });
  if (result.error) throw Object.assign(new Error(`Google ID Token 校验失败: ${result.error}`), { code: 'google_id_token_invalid' });
  return result.claims;
}

module.exports = { googleConfig, configured, authorizeUrl, exchangeCode, verifyIdToken, AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, JWKS_URI };
