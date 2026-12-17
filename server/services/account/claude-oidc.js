'use strict';

// Claude ID token 验证：ES256/RS256 + JWKS(kid/alg)，校验 iss/aud/exp/nonce。
const crypto = require('node:crypto');

const ISSUER = 'https://identity.anthropic.com/users';
const DISCOVERY_URL = 'https://identity.anthropic.com/users/.well-known/openid-configuration';
const DEFAULT_JWKS_URI = 'https://identity.anthropic.com/users/jwks.json';
const MAX_TOKEN_LENGTH = 16_384;
const CLOCK_SKEW_SEC = 60;
const MAX_TOKEN_TTL_SEC = 15 * 60;
const MAX_JWKS_AGE_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const ALLOWED_ALG = new Set(['ES256', 'RS256']);

let jwksCache;

function resolveFetch(fetchImpl) {
  const impl = fetchImpl || globalThis.fetch;
  if (typeof impl !== 'function') throw new Error('当前运行环境不支持 fetch');
  return impl;
}

function decodeSegment(segment) {
  if (typeof segment !== 'string' || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const bytes = Buffer.from(segment, 'base64url');
    if (!bytes.length || bytes.toString('base64url') !== segment) return null;
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

function verifySignature(alg, signingInput, publicKey, signature) {
  if (alg === 'RS256') return crypto.verify('RSA-SHA256', signingInput, publicKey, signature);
  if (alg === 'ES256') {
    if (signature.length !== 64) return false;
    return crypto.verify('SHA256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
  }
  return false;
}

function verifyIdToken(token, jwks, options = {}) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return { error: 'invalid_token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { error: 'invalid_token' };
  const header = decodeSegment(parts[0]);
  const claims = decodeSegment(parts[1]);
  if (!header || !claims || !ALLOWED_ALG.has(header.alg) || typeof header.kid !== 'string' || !header.kid) {
    return { error: 'invalid_token' };
  }
  const expectedKeyType = header.alg === 'ES256' ? 'EC' : 'RSA';
  const key = jwks?.keys?.find(item => item.kid === header.kid
    && item.kty === expectedKeyType
    && (!item.use || item.use === 'sig')
    && (!item.alg || item.alg === header.alg));
  if (!key) return { error: 'unknown_key' };
  let publicKey;
  try { publicKey = crypto.createPublicKey({ key, format: 'jwk' }); } catch { return { error: 'unknown_key' }; }
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
  if (!/^[A-Za-z0-9_-]+$/.test(parts[2])) return { error: 'invalid_token' };
  const signature = Buffer.from(parts[2], 'base64url');
  if (!signature.length || signature.toString('base64url') !== parts[2]
      || !verifySignature(header.alg, signingInput, publicKey, signature)) {
    return { error: 'invalid_signature' };
  }

  const now = Math.floor((options.now ?? Date.now()) / 1000);
  if (claims.iss !== ISSUER) return { error: 'invalid_claims' };
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!options.clientId || !audience.includes(options.clientId)) return { error: 'invalid_claims' };
  if (!Number.isFinite(claims.iat) || !Number.isFinite(claims.exp)
      || claims.exp <= now - CLOCK_SKEW_SEC || claims.iat > now + CLOCK_SKEW_SEC
      || claims.exp <= claims.iat || claims.exp - claims.iat > MAX_TOKEN_TTL_SEC) {
    return { error: 'invalid_time' };
  }
  if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + CLOCK_SKEW_SEC)) {
    return { error: 'invalid_time' };
  }
  if (typeof options.nonce !== 'string' || !options.nonce || claims.nonce !== options.nonce) {
    return { error: 'invalid_nonce' };
  }
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255 || !/^[\x21-\x7e]+$/.test(claims.sub)) {
    return { error: 'invalid_subject' };
  }
  return {
    claims: {
      sub: claims.sub,
      email: typeof claims.email === 'string' && claims.email.trim() ? claims.email.trim().toLowerCase() : null,
      emailVerified: claims.email_verified === true,
      name: typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : null,
    },
  };
}

async function fetchJson(url, label, fetchImpl) {
  const fetch = resolveFetch(fetchImpl);
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = new Error(`Claude ${label} 请求失败 (${response.status})`);
    error.status = response.status;
    error.code = 'claude_request_failed';
    throw error;
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    throw Object.assign(new Error(`Claude ${label} 返回了无法解析的响应`), { code: 'claude_request_failed' });
  }
  return body;
}

async function getDiscovery(fetchImpl) {
  const doc = await fetchJson(DISCOVERY_URL, 'discovery', fetchImpl);
  if (doc.issuer !== ISSUER || typeof doc.jwks_uri !== 'string' || new URL(doc.jwks_uri).protocol !== 'https:') {
    throw Object.assign(new Error('Claude discovery 文档无效'), { code: 'claude_discovery_invalid' });
  }
  return doc;
}

async function getJwks(now = Date.now(), fetchImpl) {
  if (jwksCache && jwksCache.expiresAt > now) return jwksCache.value;
  const value = await fetchJson(DEFAULT_JWKS_URI, 'JWKS', fetchImpl);
  if (!Array.isArray(value.keys) || value.keys.length === 0) {
    throw Object.assign(new Error('Claude JWKS 缺少密钥'), { code: 'claude_jwks_invalid' });
  }
  jwksCache = { value, expiresAt: now + MAX_JWKS_AGE_MS };
  return value;
}

async function verifyClaudeIdToken(token, { clientId, nonce, now = Date.now(), fetchImpl } = {}) {
  let jwks = await getJwks(now, fetchImpl);
  let result;
  try { result = verifyIdToken(token, jwks, { clientId, nonce, now }); } catch { return { error: 'invalid_token' }; }
  if (result.error === 'unknown_key') {
    jwksCache = null;
    jwks = await getJwks(now, fetchImpl);
    try { result = verifyIdToken(token, jwks, { clientId, nonce, now }); } catch { return { error: 'invalid_token' }; }
  }
  return result;
}

function resetCacheForTests() {
  jwksCache = null;
}

module.exports = {
  ISSUER,
  DISCOVERY_URL,
  DEFAULT_JWKS_URI,
  verifyIdToken,
  verifyClaudeIdToken,
  getDiscovery,
  getJwks,
  resetCacheForTests,
};
