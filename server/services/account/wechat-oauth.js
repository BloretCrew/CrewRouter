'use strict';

// 微信开放平台网站应用扫码登录（qrconnect）外部 HTTP 边界。access_token 不落库。
const AUTHORIZATION_ENDPOINT = 'https://open.weixin.qq.com/connect/qrconnect';
const TOKEN_ENDPOINT = 'https://api.weixin.qq.com/sns/oauth2/access_token';
const USER_ENDPOINT = 'https://api.weixin.qq.com/sns/userinfo';
const REQUEST_TIMEOUT_MS = 10_000;

function wechatConfig(source = {}) {
  const cfg = source.wechat || source;
  return {
    clientId: String(cfg?.clientId || '').trim(),
    clientSecret: String(cfg?.clientSecret || '').trim(),
    redirectUri: String(cfg?.redirectUri || '').trim(),
  };
}

function configured(cfg) { return Boolean(cfg.clientId && cfg.clientSecret && cfg.redirectUri); }

function authorizeUrl(cfg, { state }) {
  const url = new URL(AUTHORIZATION_ENDPOINT);
  url.searchParams.set('appid', cfg.clientId);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'snsapi_login');
  url.searchParams.set('state', state);
  url.hash = 'wechat_redirect';
  return url.toString();
}

async function exchangeCode(cfg, code, _codeVerifier, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const url = new URL(TOKEN_ENDPOINT);
  url.searchParams.set('appid', cfg.clientId);
  url.searchParams.set('secret', cfg.clientSecret);
  url.searchParams.set('code', code);
  url.searchParams.set('grant_type', 'authorization_code');
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = await response.json().catch(() => null);
  // 微信接口常以 HTTP 200 携带 errcode 返回错误。
  if (!response.ok || !body || body.errcode || typeof body.access_token !== 'string' || !body.access_token) {
    throw Object.assign(new Error(`微信令牌交换失败 (${body?.errcode || response.status})`), { code: 'wechat_token_failed' });
  }
  return { accessToken: body.access_token, openid: typeof body.openid === 'string' ? body.openid : '' };
}

async function fetchUser(accessToken, openid, fetchImpl) {
  const fetch = fetchImpl || globalThis.fetch;
  const url = new URL(USER_ENDPOINT);
  url.searchParams.set('access_token', accessToken);
  url.searchParams.set('openid', openid);
  url.searchParams.set('lang', 'zh_CN');
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.errcode || typeof body.openid !== 'string' || !body.openid) {
    throw Object.assign(new Error(`微信用户信息请求失败 (${body?.errcode || response.status})`), { code: 'wechat_userinfo_failed' });
  }
  const unionid = typeof body.unionid === 'string' && body.unionid ? body.unionid.slice(0, 128) : null;
  const nickname = String(body.nickname || '').trim().slice(0, 255);
  return {
    id: unionid || body.openid,
    displayName: nickname || `微信 ${body.openid.slice(0, 8)}`,
    avatar: typeof body.headimgurl === 'string' && body.headimgurl.startsWith('https://') ? body.headimgurl : null,
    email: null,
    emailVerified: false,
    openid: body.openid,
    unionid,
  };
}

module.exports = {
  wechatConfig, configured, authorizeUrl, exchangeCode, fetchUser,
  AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, USER_ENDPOINT,
};
