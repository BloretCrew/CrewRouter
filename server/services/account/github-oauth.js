'use strict';

// GitHub OAuth App 外部 HTTP 边界。access token 只在本模块内短暂使用，调用方不得落库。
const { normalizeStringList } = require('./signup-policy');
const { decryptSecret } = require('../../utils/secret-crypto');

const DEFAULT_BASE_URL = 'https://github.com';
const DEFAULT_API_BASE_URL = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 10_000;

function resolveFetch(fetchImpl) {
  const impl = fetchImpl || globalThis.fetch;
  if (typeof impl !== 'function') throw new Error('当前运行环境不支持 fetch');
  return impl;
}

function githubConfig(config, policy = {}) {
  const clientId = String(config?.github?.clientId || '').trim();
  const rawSecret = String(config?.github?.clientSecret || '').trim();
  let clientSecret = rawSecret;
  try { clientSecret = rawSecret ? decryptSecret(rawSecret) : ''; } catch { clientSecret = ''; }
  const redirectUri = String(config?.github?.redirectUri || '').trim();
  const baseUrl = String(policy.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
  const apiBaseUrl = String(policy.apiBaseUrl || DEFAULT_API_BASE_URL).replace(/\/$/, '');
  return { clientId, clientSecret, redirectUri, baseUrl, apiBaseUrl };
}

function configured(config) {
  return Boolean(config?.clientId && config?.clientSecret && config?.redirectUri);
}

function authorizeUrl({ clientId, baseUrl }, { redirectUri, state, challenge, scopes }) {
  const url = new URL('/login/oauth/authorize', baseUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('scope', scopes);
  return url.toString();
}

function scopesFor(allowedOrganizations) {
  return normalizeStringList(allowedOrganizations).length
    ? 'read:user user:email read:org'
    : 'read:user user:email';
}

async function readJson(response, label) {
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* 非 JSON 响应按错误处理 */ }
  if (!response.ok) {
    const error = new Error(`GitHub ${label} 请求失败 (${response.status})`);
    error.status = response.status;
    error.code = 'github_request_failed';
    throw error;
  }
  if (body == null) {
    const error = new Error(`GitHub ${label} 返回了无法解析的响应`);
    error.code = 'github_request_failed';
    throw error;
  }
  return body;
}

async function exchangeCode(config, code, codeVerifier, fetchImpl) {
  const fetch = resolveFetch(fetchImpl);
  const response = await fetch(new URL('/login/oauth/access_token', config.baseUrl), {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      code_verifier: codeVerifier,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await readJson(response, 'access_token');
  if (!body.access_token) {
    const error = new Error(body.error_description || 'GitHub 未返回访问令牌');
    error.code = 'github_token_failed';
    throw error;
  }
  return body.access_token;
}

async function apiGet(config, pathname, token, fetchImpl) {
  const fetch = resolveFetch(fetchImpl);
  const response = await fetch(new URL(pathname, config.apiBaseUrl), {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return readJson(response, pathname);
}

async function fetchUser(config, token, fetchImpl) {
  const user = await apiGet(config, '/user', token, fetchImpl);
  if (!user || !Number.isSafeInteger(Number(user.id)) || Number(user.id) <= 0) {
    throw Object.assign(new Error('GitHub 用户信息缺少稳定的数字 ID'), { code: 'github_identity_invalid' });
  }
  return user;
}

async function fetchEmails(config, token, fetchImpl) {
  const emails = await apiGet(config, '/user/emails', token, fetchImpl);
  return Array.isArray(emails) ? emails : [];
}

async function fetchOrganizations(config, token, fetchImpl) {
  const organizations = await apiGet(config, '/user/orgs?per_page=100', token, fetchImpl);
  return Array.isArray(organizations) ? organizations : [];
}

function primaryVerifiedEmail(emails) {
  if (!Array.isArray(emails)) return null;
  const preferred = emails.find(item => item && item.primary === true && item.verified === true);
  if (preferred && typeof preferred.email === 'string' && preferred.email.trim()) return preferred.email.trim().toLowerCase();
  return null;
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_API_BASE_URL,
  githubConfig,
  configured,
  authorizeUrl,
  scopesFor,
  exchangeCode,
  fetchUser,
  fetchEmails,
  fetchOrganizations,
  primaryVerifiedEmail,
};
