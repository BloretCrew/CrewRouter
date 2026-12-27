'use strict';

// QQ 互联 OAuth2 外部 HTTP 边界：access_token 仅用于当次回调拉取用户信息，不落库。
const AUTHORIZATION_ENDPOINT = 'https://graph.qq.com/oauth2.0/authorize';
const TOKEN_ENDPOINT = 'https://graph.qq.com/oauth2.0/token';
const OPENID_ENDPOINT = 'https://graph.qq.com/oauth2.0/me';
const USER_ENDPOINT = 'https://graph.qq.com/user/get_user_info';
const REQUEST_TIMEOUT_MS = 10_000;

function qqConfig(source = {}) {
  const cfg = source.qq || source;
  return {
    clientId: String(cfg?.clientId || '').trim(),
    clientSecret: String(cfg?.clientSecret || '').trim(),
    redirectUri: String(cfg?.redirectUri || '').trim(),
  };
}

function configured(cfg) { return Boolean(cfg.clientId && cfg.clientSecret && cfg.redirectUri); }

function authorizeUrl(cfg, { state }) {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('scope', 'get_user_info');
  url.searchParams.set('state', state);
  return url.toString();
}

// QQ 部分接口会忽略 fmt=json 返回表单串或 JSONP，这里统一做兼容解析。
function parseLooseBody(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch {}
  const wrapped = raw.match(/^[A-Za-z_$][\w$]*\s*\(\s*([\s\S]*?)\s*\)\s*;?$/);
  if (wrapped) {
    try { return JSON.parse(wrapped[1]); } catch {}
  }
  const params = new URLSearchParams(raw);
  if (![...params.keys()].length) return null;
  return Object.fromEntries(params.entries());
}

async function exchangeCode(cfg, code, _codeVerifier, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const url = new URL(TOKEN_ENDPOINT);
  url.searchParams.set('grant_type', 'authorization_code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('client_secret', cfg.clientSecret);
  url.searchParams.set('code', code);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('fmt', 'json');
  const response = await fetch(url, {
    method: 'POST',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = parseLooseBody(await response.text().catch(() => ''));
  if (!response.ok || !body || typeof body.access_token !== 'string' || !body.access_token || body.error) {
    throw Object.assign(new Error(`QQ 令牌交换失败 (${response.status})`), { code: 'qq_token_failed' });
  }
  return { accessToken: body.access_token };
}

async function fetchOpenId(accessToken, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const url = new URL(OPENID_ENDPOINT);
  url.searchParams.set('access_token', accessToken);
  url.searchParams.set('fmt', 'json');
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = parseLooseBody(await response.text().catch(() => ''));
  if (!response.ok || !body || typeof body.openid !== 'string' || !body.openid || body.openid.length > 128) {
    throw Object.assign(new Error(`QQ OpenID 获取失败 (${response.status})`), { code: 'qq_openid_failed' });
  }
  return {
    openid: body.openid,
    unionid: typeof body.unionid === 'string' && body.unionid ? body.unionid.slice(0, 128) : null,
  };
}

async function fetchUser(accessToken, { clientId, openid }, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const url = new URL(USER_ENDPOINT);
  url.searchParams.set('access_token', accessToken);
  url.searchParams.set('oauth_consumer_key', clientId);
  url.searchParams.set('openid', openid);
  url.searchParams.set('format', 'json');
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = parseLooseBody(await response.text().catch(() => ''));
  if (!response.ok || !body || (body.ret !== undefined && Number(body.ret) !== 0)) {
    throw Object.assign(new Error(`QQ 用户信息请求失败 (${response.status})`), { code: 'qq_userinfo_failed' });
  }
  const nickname = String(body.nickname || '').trim().slice(0, 255);
  const avatar = body.figureurl_qq_2 || body.figureurl_2 || body.figureurl || null;
  return {
    id: openid,
    displayName: nickname || `QQ ${openid.slice(0, 8)}`,
    avatar: typeof avatar === 'string' && avatar.startsWith('https://') ? avatar : null,
    email: null,
    emailVerified: false,
  };
}

module.exports = {
  qqConfig, configured, authorizeUrl, exchangeCode, fetchOpenId, fetchUser, parseLooseBody,
  AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, OPENID_ENDPOINT, USER_ENDPOINT,
};
