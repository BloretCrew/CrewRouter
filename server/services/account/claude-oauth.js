'use strict';

// Claude OIDC 外部 HTTP 边界。access token 仅短暂使用，绝不落库或写日志。
const { decryptSecret } = require('../../utils/secret-crypto');
const oidc = require('./claude-oidc');

const AUTHORIZATION_ENDPOINT = 'https://auth.claude.com/oauth/authorize';
const TOKEN_ENDPOINT = 'https://auth.claude.com/v1/oauth/token';
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_SCOPES = 'openid email profile';

function resolveFetch(fetchImpl) {
  const impl = fetchImpl || globalThis.fetch;
  if (typeof impl !== 'function') throw new Error('当前运行环境不支持 fetch');
  return impl;
}

function claudeConfig(config) {
  const clientId = String(config?.claude?.clientId || '').trim();
  const rawSecret = String(config?.claude?.clientSecret || '').trim();
  let clientSecret = rawSecret;
  try { clientSecret = rawSecret ? decryptSecret(rawSecret) : ''; } catch { clientSecret = ''; }
  const redirectUri = String(config?.claude?.redirectUri || '').trim();
  return { clientId, clientSecret, redirectUri, issuer: oidc.ISSUER, jwksUri: oidc.DEFAULT_JWKS_URI };
}

function configured(config) {
  return Boolean(config?.clientId && config?.clientSecret && config?.redirectUri);
}

function authorizeUrl({ clientId }, { redirectUri, state, nonce, challenge, scopes = DEFAULT_SCOPES }) {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', scopes);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function exchangeCode(config, code, codeVerifier, fetchImpl) {
  const fetch = resolveFetch(fetchImpl);
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      redirect_uri: config.redirectUri,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* 非 JSON 响应按错误处理 */ }
  if (!response.ok) {
    const error = new Error(body?.error_description || `Claude token 请求失败 (${response.status})`);
    error.status = response.status;
    error.code = 'claude_token_failed';
    throw error;
  }
  if (!body || typeof body !== 'object' || typeof body.id_token !== 'string' || !body.id_token) {
    throw Object.assign(new Error('Claude 未返回 ID token'), { code: 'claude_token_failed' });
  }
  return body.id_token;
}

async function verifyIdToken(idToken, { clientId, nonce, now, fetchImpl } = {}) {
  const result = await oidc.verifyClaudeIdToken(idToken, { clientId, nonce, now, fetchImpl });
  if (result.error) {
    throw Object.assign(new Error(`Claude ID token 校验失败: ${result.error}`), { code: 'claude_id_token_invalid' });
  }
  return result.claims;
}

module.exports = {
  AUTHORIZATION_ENDPOINT,
  TOKEN_ENDPOINT,
  DEFAULT_SCOPES,
  claudeConfig,
  configured,
  authorizeUrl,
  exchangeCode,
  verifyIdToken,
};
