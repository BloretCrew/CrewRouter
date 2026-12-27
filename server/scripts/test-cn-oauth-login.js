'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const qq = require('../services/account/qq-oauth');
const wechat = require('../services/account/wechat-oauth');
const dingtalk = require('../services/account/dingtalk-oauth');
const qqState = require('../services/account/qq-state');
const wechatState = require('../services/account/wechat-state');
const dingtalkState = require('../services/account/dingtalk-state');
const { providerAvailable } = require('../services/account/signup-policy');
const { DEFAULT_AUTH_PROVIDERS } = require('../services/account/config');

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
function textResponse(text, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

const baseCfg = { clientId: 'cid-1', clientSecret: 'sec-1', redirectUri: 'https://router.example/auth/x/callback' };

test('authorizeUrl builds expected endpoints and scopes', () => {
  const q = new URL(qq.authorizeUrl(baseCfg, { state: 'st1' }));
  assert.equal(q.origin + q.pathname, qq.AUTHORIZATION_ENDPOINT);
  assert.equal(q.searchParams.get('client_id'), 'cid-1');
  assert.equal(q.searchParams.get('state'), 'st1');

  const w = wechat.authorizeUrl(baseCfg, { state: 'st2' });
  const wu = new URL(w);
  assert.equal(wu.searchParams.get('appid'), 'cid-1');
  assert.equal(wu.searchParams.get('scope'), 'snsapi_login');
  assert.equal(wu.hash, '#wechat_redirect');

  const d = new URL(dingtalk.authorizeUrl(baseCfg, { state: 'st3' }));
  assert.equal(d.searchParams.get('client_id'), 'cid-1');
  assert.equal(d.searchParams.get('prompt'), 'consent');
  for (const mod of [qq, wechat, dingtalk]) assert.equal(mod.configured(mod.qqConfig ? {} : {}), false);
  assert.equal(qq.configured(baseCfg), true);
});

test('QQ exchangeCode accepts form and json bodies and surfaces failures', async () => {
  const formTok = await qq.exchangeCode(baseCfg, 'code', null, async () => textResponse('access_token=tok1&expires_in=7770'));
  assert.equal(formTok.accessToken, 'tok1');
  await assert.rejects(
    qq.exchangeCode(baseCfg, 'bad', null, async () => textResponse('access_token=&error=invalid_grant')),
    err => err.code === 'qq_token_failed',
  );
  const open = await qq.fetchOpenId('tok1', async () => textResponse('callback({"openid":"o-123","unionid":"u-9"});'));
  assert.deepEqual(open, { openid: 'o-123', unionid: 'u-9' });
  const user = await qq.fetchUser('tok1', { clientId: 'cid-1', openid: open.openid }, async (url) => {
    assert.equal(new URL(url).searchParams.get('oauth_consumer_key'), 'cid-1');
    return jsonResponse({ ret: 0, nickname: '测试用户', figureurl_qq_2: 'https://qpic.cn/a.png' });
  });
  assert.equal(user.id, 'o-123');
  assert.equal(user.displayName, '测试用户');
  await assert.rejects(qq.fetchUser('tok1', { clientId: 'cid-1', openid: 'o' }, async () => jsonResponse({ ret: 100 })), err => err.code === 'qq_userinfo_failed');
});

test('WeChat exchangeCode rejects HTTP-200 errcode and fetchUser prefers unionid', async () => {
  await assert.rejects(wechat.exchangeCode(baseCfg, 'bad', null, async () => jsonResponse({ errcode: 40029, errmsg: 'invalid code' })), err => err.code === 'wechat_token_failed');
  const tok = await wechat.exchangeCode(baseCfg, 'ok', null, async () => jsonResponse({ access_token: 'w-tok', openid: 'wo-1' }));
  assert.deepEqual(tok, { accessToken: 'w-tok', openid: 'wo-1' });
  const p = await wechat.fetchUser('w-tok', 'wo-1', async () => jsonResponse({ openid: 'wo-1', unionid: 'wu-1', nickname: '小明', headimgurl: 'https://wx.qlogo.cn/a' }));
  assert.equal(p.id, 'wu-1');
  assert.equal(p.email, null);
  await assert.rejects(wechat.fetchUser('w-tok', 'wo-1', async () => jsonResponse({ errcode: 42001 })), err => err.code === 'wechat_userinfo_failed');
});

test('DingTalk exchangeCode posts JSON and fetchUser passes access token header', async () => {
  let seenBody;
  const tok = await dingtalk.exchangeCode(baseCfg, 'd-code', null, async (_url, opts) => { seenBody = JSON.parse(opts.body); return jsonResponse({ accessToken: 'd-at' }); });
  assert.equal(tok, 'd-at');
  assert.equal(seenBody.grantType, 'authorization_code');
  assert.equal(seenBody.clientSecret, 'sec-1');
  const u = await dingtalk.fetchUser(tok, async (_url, opts) => {
    assert.equal(opts.headers['x-acs-dingtalk-access-token'], 'd-at');
    return jsonResponse({ unionId: 'du-1', openId: 'do-1', nick: '张三' });
  });
  assert.equal(u.id, 'du-1');
  assert.equal(u.displayName, '张三');
  await assert.rejects(dingtalk.fetchUser(tok, async () => jsonResponse({ nick: '无ID' })), err => err.code === 'dingtalk_userinfo_failed');
});

test('state helpers round-trip and reject wrong provider or config hash', () => {
  const cfgHash = qqState.configurationHash(baseCfg);
  const req = { session: {}, sessionID: 'sess-cn-1' };
  const token = qqState.issueState(req, { configurationHash: cfgHash, codeVerifier: 'v' });
  assert.throws(() => dingtalkState.consumeState({ session: req.session, sessionID: 'sess-cn-1', query: { state: token, code: 'c' } }, { configurationHash: cfgHash }), /状态无效/);
  const consumed = qqState.consumeState({ session: req.session, sessionID: 'sess-cn-1', query: { state: token, code: 'c' } }, { configurationHash: cfgHash });
  assert.equal(consumed.code, 'c');
  assert.equal(consumed.codeVerifier, 'v');
  assert.equal(wechatState.configurationHash(baseCfg) !== cfgHash, true);
});

test('providers are available in team edition and default-disabled with unverified email allowed', () => {
  for (const p of ['qq', 'wechat', 'dingtalk']) {
    assert.equal(providerAvailable(p, { edition: 'team', runtime: 'server', authMode: 'passport' }), true);
    assert.equal(providerAvailable(p, { edition: 'personal', runtime: 'server', authMode: 'passport' }), false);
    assert.equal(DEFAULT_AUTH_PROVIDERS[p].enabled, false);
    assert.equal(DEFAULT_AUTH_PROVIDERS[p].require_verified_email, false);
  }
});
