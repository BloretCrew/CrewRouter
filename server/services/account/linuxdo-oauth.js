'use strict';

const oidc = require('./oidc-verify');

const DISCOVERY_URL = 'https://connect.linux.do/.well-known/openid-configuration';
const ISSUER = 'https://connect.linux.do/';
const AUTHORIZATION_ENDPOINT = 'https://connect.linux.do/oauth2/authorize';
const TOKEN_ENDPOINT = 'https://connect.linux.do/oauth2/token';
const JWKS_URI = 'https://connect.linux.do/.well-known/jwks.json';
const EXPECTED_HOST = 'connect.linux.do';
let discoveryCache;

function linuxdoConfig(source = {}) {
  const cfg = source.linuxdo || source;
  return {
    clientId: String(cfg?.clientId || '').trim(),
    clientSecret: String(cfg?.clientSecret || '').trim(),
    redirectUri: String(cfg?.redirectUri || '').trim(),
  };
}

function configured(cfg) { return Boolean(cfg.clientId && cfg.clientSecret && cfg.redirectUri); }

function validHttpsEndpoint(value, expectedPath) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== EXPECTED_HOST || url.port || url.username || url.password) return null;
  if (expectedPath && url.pathname !== expectedPath) return null;
  return url;
}

function normalizedIssuer(value) {
  return typeof value === 'string' ? value.trim().replace(/\/$/, '') : '';
}

async function getDiscovery({ fetchImpl, now = Date.now(), refresh = false } = {}) {
  if (!refresh && discoveryCache && discoveryCache.expiresAt > now) return discoveryCache.value;
  const doc = await oidc.fetchJson(DISCOVERY_URL, 'LinuxDo discovery', fetchImpl);
  const authorize = validHttpsEndpoint(doc.authorization_endpoint, '/oauth2/authorize');
  const token = validHttpsEndpoint(doc.token_endpoint, '/oauth2/token');
  const jwks = validHttpsEndpoint(doc.jwks_uri, '/.well-known/jwks.json');
  if (normalizedIssuer(doc.issuer) !== normalizedIssuer(ISSUER) || !authorize || !token || !jwks) {
    throw Object.assign(new Error('LinuxDo discovery 文档无效'), { code: 'linuxdo_discovery_invalid' });
  }
  const value = {
    issuer: ISSUER,
    authorization_endpoint: authorize.href,
    token_endpoint: token.href,
    jwks_uri: jwks.href,
  };
  discoveryCache = { value, expiresAt: now + 60 * 60 * 1000 };
  return value;
}

async function authorizeUrl(cfg, { state, nonce, challenge, redirectUri = cfg.redirectUri, fetchImpl }) {
  const doc = await getDiscovery({ fetchImpl });
  const url = new URL(doc.authorization_endpoint || AUTHORIZATION_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', 'openid profile email');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function exchangeCode(cfg, code, codeVerifier, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const doc = await getDiscovery({ fetchImpl });
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    code_verifier: codeVerifier,
  });
  const response = await fetch(doc.token_endpoint || TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(oidc.REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body.id_token !== 'string') {
    throw Object.assign(new Error(`LinuxDo 令牌交换失败 (${response.status})`), { code: 'linuxdo_token_failed' });
  }
  return body.id_token;
}

async function verifyIdToken(token, { clientId, nonce, now, fetchImpl }) {
  const doc = await getDiscovery({ fetchImpl, now });
  const result = await oidc.verifyWithJwks(token, doc.jwks_uri || JWKS_URI, {
    clientId, nonce, now, fetchImpl, issuer: doc.issuer, cacheKey: doc.jwks_uri || JWKS_URI,
  });
  if (result.error) throw Object.assign(new Error(`LinuxDo ID Token 校验失败: ${result.error}`), { code: 'linuxdo_id_token_invalid' });
  return result.claims;
}

function resetCacheForTests() { discoveryCache = null; oidc.resetCacheForTests(); }

module.exports = {
  linuxdoConfig, configured, authorizeUrl, exchangeCode, verifyIdToken, getDiscovery,
  resetCacheForTests, DISCOVERY_URL, ISSUER, AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, JWKS_URI,
};
