'use strict';

// OIDC ID Token 与 JWKS 校验：仅接受 RS256/ES256，严格校验签名、issuer、audience、时间与 nonce。
const crypto = require('node:crypto');

const MAX_TOKEN_LENGTH = 32_768;
const CLOCK_SKEW_SEC = 60;
const REQUEST_TIMEOUT_MS = 10_000;
const ALLOWED_ALG = new Set(['RS256', 'ES256']);
const MAX_JWKS_AGE_MS = 60 * 60 * 1000;
const caches = new Map();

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
  const issuers = Array.isArray(options.issuers) ? options.issuers : [options.issuer];
  if (!issuers.filter(Boolean).includes(claims.iss)) return { error: 'invalid_claims' };
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!options.clientId || !audience.includes(options.clientId)) return { error: 'invalid_claims' };
  if (audience.length > 1 && claims.azp !== options.clientId) return { error: 'invalid_claims' };
  if (claims.azp !== undefined && claims.azp !== options.clientId) return { error: 'invalid_claims' };
  if (!Number.isFinite(claims.exp) || claims.exp + CLOCK_SKEW_SEC <= now) return { error: 'invalid_time' };
  if (options.requireIat && !Number.isFinite(claims.iat)) return { error: 'invalid_time' };
  if (claims.iat !== undefined && (!Number.isFinite(claims.iat) || claims.iat > now + CLOCK_SKEW_SEC)) {
    return { error: 'invalid_time' };
  }
  if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + CLOCK_SKEW_SEC)) {
    return { error: 'invalid_time' };
  }
  if (options.nonce !== undefined && (typeof options.nonce !== 'string' || !options.nonce || claims.nonce !== options.nonce)) {
    return { error: 'invalid_nonce' };
  }
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255 || !/^[\x21-\x7e]+$/.test(claims.sub)) {
    return { error: 'invalid_subject' };
  }
  if (options.requireSessionId && claims.sid !== undefined
      && (typeof claims.sid !== 'string' || !claims.sid.trim())) {
    return { error: 'invalid_claims' };
  }
  return {
    claims: {
      sub: claims.sub,
      email: typeof claims.email === 'string' && claims.email.trim() ? claims.email.trim().toLowerCase() : null,
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
      name: typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : null,
      picture: typeof claims.picture === 'string' && claims.picture.trim() ? claims.picture.trim() : null,
      username: typeof claims.username === 'string' && claims.username.trim() ? claims.username.trim() : null,
      login: typeof claims.login === 'string' && claims.login.trim() ? claims.login.trim() : null,
      avatarUrl: typeof claims.avatar_url === 'string' && claims.avatar_url.trim() ? claims.avatar_url.trim() : null,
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
    const error = new Error(`${label} 请求失败 (${response.status})`);
    error.status = response.status;
    error.code = 'oauth_request_failed';
    throw error;
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    throw Object.assign(new Error(`${label} 返回了无法解析的响应`), { code: 'oauth_request_failed' });
  }
  return body;
}

async function getJwks(jwksUri, { now = Date.now(), fetchImpl, cacheKey = jwksUri } = {}) {
  const cached = caches.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.value;
  const value = await fetchJson(jwksUri, 'JWKS', fetchImpl);
  if (!Array.isArray(value.keys) || value.keys.length === 0) {
    throw Object.assign(new Error('JWKS 缺少密钥'), { code: 'oauth_jwks_invalid' });
  }
  caches.set(cacheKey, { value, expiresAt: now + MAX_JWKS_AGE_MS });
  return value;
}

async function verifyWithJwks(token, jwksUri, options = {}) {
  let jwks = await getJwks(jwksUri, options);
  let result;
  try { result = verifyIdToken(token, jwks, options); } catch { return { error: 'invalid_token' }; }
  if (result.error === 'unknown_key') {
    caches.delete(options.cacheKey || jwksUri);
    jwks = await getJwks(jwksUri, options);
    try { result = verifyIdToken(token, jwks, options); } catch { return { error: 'invalid_token' }; }
  }
  return result;
}

function resetCacheForTests() { caches.clear(); }

module.exports = { verifyIdToken, getJwks, verifyWithJwks, fetchJson, resetCacheForTests, REQUEST_TIMEOUT_MS };
