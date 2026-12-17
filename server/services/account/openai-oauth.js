'use strict';

const oidc = require('./oidc-verify');

const DISCOVERY_URL = 'https://auth.openai.com/.well-known/openid-configuration';
const ISSUER = 'https://auth.openai.com';
const DEFAULT_AUTHORIZATION_ENDPOINT = 'https://auth.openai.com/api/accounts/authorize';
const DEFAULT_TOKEN_ENDPOINT = 'https://auth.openai.com/api/accounts/oauth/token';
const DEFAULT_JWKS_URI = 'https://auth.openai.com/.well-known/jwks.json';
let discoveryCache;

function openaiConfig(source = {}) {
  const cfg = source.openai || source;
  return {
    clientId: String(cfg?.clientId || '').trim(),
    clientSecret: String(cfg?.clientSecret || '').trim(),
    redirectUri: String(cfg?.redirectUri || '').trim(),
  };
}

function configured(cfg) { return Boolean(cfg.clientId && cfg.redirectUri); }

async function getDiscovery({ fetchImpl, now = Date.now(), refresh = false } = {}) {
  if (!refresh && discoveryCache && discoveryCache.expiresAt > now) return discoveryCache.value;
  const doc = await oidc.fetchJson(DISCOVERY_URL, 'ChatGPT discovery', fetchImpl);
  let tokenUrl;
  let jwksUrl;
  let authorizeUrl;
  try {
    tokenUrl = new URL(doc.token_endpoint);
    jwksUrl = new URL(doc.jwks_uri);
    authorizeUrl = new URL(doc.authorization_endpoint);
  } catch {
    throw Object.assign(new Error('ChatGPT discovery 文档缺少有效端点'), { code: 'openai_discovery_invalid' });
  }
  if (doc.issuer !== ISSUER || tokenUrl.protocol !== 'https:' || jwksUrl.protocol !== 'https:' || authorizeUrl.protocol !== 'https:') {
    throw Object.assign(new Error('ChatGPT discovery 文档无效'), { code: 'openai_discovery_invalid' });
  }
  discoveryCache = { value: doc, expiresAt: now + 60 * 60 * 1000 };
  return doc;
}

async function authorizeUrl(cfg, { state, nonce, challenge, redirectUri = cfg.redirectUri, fetchImpl }) {
  const doc = await getDiscovery({ fetchImpl });
  const url = new URL(doc.authorization_endpoint || DEFAULT_AUTHORIZATION_ENDPOINT);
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
    grant_type: 'authorization_code', code, redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId, code_verifier: codeVerifier,
  });
  const headers = { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' };
  if (cfg.clientSecret) {
    const encodeFormComponent = value => new URLSearchParams({ value }).toString().slice('value='.length);
    headers.authorization = `Basic ${Buffer.from(`${encodeFormComponent(cfg.clientId)}:${encodeFormComponent(cfg.clientSecret)}`).toString('base64')}`;
  }
  const response = await fetch(doc.token_endpoint || DEFAULT_TOKEN_ENDPOINT, { method: 'POST', headers, body: form.toString(), signal: AbortSignal.timeout(oidc.REQUEST_TIMEOUT_MS) });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body.id_token !== 'string') {
    throw Object.assign(new Error(`ChatGPT 令牌交换失败 (${response.status})`), { code: 'openai_token_failed' });
  }
  return body.id_token;
}

async function verifyIdToken(token, { clientId, nonce, now, fetchImpl }) {
  const doc = await getDiscovery({ fetchImpl, now });
  const result = await oidc.verifyWithJwks(token, doc.jwks_uri || DEFAULT_JWKS_URI, {
    clientId, nonce, now, fetchImpl, issuer: doc.issuer, cacheKey: doc.jwks_uri || DEFAULT_JWKS_URI,
    requireIat: true, requireSessionId: true,
  });
  if (result.error) throw Object.assign(new Error(`ChatGPT ID Token 校验失败: ${result.error}`), { code: 'openai_id_token_invalid' });
  return result.claims;
}

function resetCacheForTests() { discoveryCache = null; oidc.resetCacheForTests(); }

module.exports = { openaiConfig, configured, authorizeUrl, exchangeCode, verifyIdToken, getDiscovery, resetCacheForTests, DISCOVERY_URL, ISSUER };
