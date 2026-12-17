'use strict';

// Google、Apple、X 与 ChatGPT 登录核心协议单元测试，不访问外部网络。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const oidc = require('../services/account/oidc-verify');
const google = require('../services/account/google-oauth');
const apple = require('../services/account/apple-oauth');
const x = require('../services/account/x-oauth');
const openai = require('../services/account/openai-oauth');
const state = require('../services/account/oauth-state');
const federated = require('../services/account/federated-login');
const { isValidAppleRedirectUri } = require('../utils/oauth-login-config');

function signJwt(payload, { alg = 'RS256', privateKey, kid = 'kid-1' }) {
  const header = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${body}`), {
    key: privateKey, dsaEncoding: alg === 'ES256' ? 'ieee-p1363' : undefined,
  });
  return `${header}.${body}.${signature.toString('base64url')}`;
}

async function publicJwk(privateKey) {
  const jwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
  return { ...jwk, kid: 'kid-1', use: 'sig' };
}

(async () => {
  // OIDC：签名、issuer、audience、nonce、exp 以及字符串 email_verified。
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const now = 1_800_000_000_000;
  const sec = Math.floor(now / 1000);
  const good = signJwt({ sub: 'user-1', email: 'User@Example.test', email_verified: 'true', iss: 'https://accounts.google.com', aud: 'client-1', iat: sec, exp: sec + 300, nonce: 'n-1' }, { privateKey: rsa.privateKey });
  let result = oidc.verifyIdToken(good, { keys: [await publicJwk(rsa.privateKey)] }, { issuer: 'https://accounts.google.com', clientId: 'client-1', nonce: 'n-1', now });
  assert.equal(result.error, undefined);
  assert.equal(result.claims.emailVerified, true);
  for (const [field, value] of [['iss', 'https://evil.test'], ['aud', 'other'], ['nonce', 'wrong'], ['exp', sec - 100]]) {
    const claims = { sub: 'user-1', iss: 'https://accounts.google.com', aud: 'client-1', iat: sec, exp: sec + 300, nonce: 'n-1' };
    claims[field] = value;
    const token = signJwt(claims, { privateKey: rsa.privateKey });
    const denied = oidc.verifyIdToken(token, { keys: [await publicJwk(rsa.privateKey)] }, { issuer: 'https://accounts.google.com', clientId: 'client-1', nonce: 'n-1', now });
    assert.ok(denied.error, `expected ${field} rejection`);
  }
  const es = signJwt({ sub: 'user-2', iss: 'https://appleid.apple.com', aud: 'services-1', iat: sec, exp: sec + 300, nonce: 'n-2' }, { alg: 'ES256', privateKey: ec.privateKey });
  result = oidc.verifyIdToken(es, { keys: [await publicJwk(ec.privateKey)] }, { issuer: 'https://appleid.apple.com', clientId: 'services-1', nonce: 'n-2', now });
  assert.equal(result.error, undefined);
  const multiAud = signJwt({ sub: 'user-3', iss: 'https://auth.openai.com', aud: ['client-1', 'client-2'], azp: 'client-2', iat: sec, exp: sec + 300, nonce: 'n-3' }, { privateKey: rsa.privateKey });
  assert.equal(oidc.verifyIdToken(multiAud, { keys: [await publicJwk(rsa.privateKey)] }, { issuer: 'https://auth.openai.com', clientId: 'client-1', nonce: 'n-3', now, requireIat: true }).error, 'invalid_claims');
  const missingIat = signJwt({ sub: 'user-4', iss: 'https://auth.openai.com', aud: 'client-1', exp: sec + 300, nonce: 'n-4' }, { privateKey: rsa.privateKey });
  assert.equal(oidc.verifyIdToken(missingIat, { keys: [await publicJwk(rsa.privateKey)] }, { issuer: 'https://auth.openai.com', clientId: 'client-1', nonce: 'n-4', now, requireIat: true }).error, 'invalid_time');
  const badSid = signJwt({ sub: 'user-5', iss: 'https://auth.openai.com', aud: 'client-1', iat: sec, exp: sec + 300, nonce: 'n-5', sid: '  ' }, { privateKey: rsa.privateKey });
  assert.equal(oidc.verifyIdToken(badSid, { keys: [await publicJwk(rsa.privateKey)] }, { issuer: 'https://auth.openai.com', clientId: 'client-1', nonce: 'n-5', now, requireIat: true, requireSessionId: true }).error, 'invalid_claims');

  // Apple 动态 client secret：ES256、kid、Team ID、Services ID 与短有效期。
  const appleSecret = apple.signClientSecret({ servicesId: 'services-1', teamId: 'TEAM1', keyId: 'KEY1', privateKey: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }) }, now);
  const [h, p, s] = appleSecret.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const payload = JSON.parse(Buffer.from(p, 'base64url'));
  assert.deepEqual(header, { alg: 'ES256', kid: 'KEY1' });
  assert.equal(payload.iss, 'TEAM1');
  assert.equal(payload.sub, 'services-1');
  assert.equal(payload.aud, 'https://appleid.apple.com');
  assert.ok(payload.exp - payload.iat <= 6 * 30 * 24 * 60 * 60);
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));

  // form_post 用户字段只保留清理后的姓名与邮箱。
  assert.deepEqual(apple.parseUserField(JSON.stringify({ name: { firstName: ' Ada ', lastName: ' Lovelace\u0000' }, email: 'a@example.test' })), { name: 'Ada Lovelace', email: 'a@example.test' });
  assert.equal(apple.parseUserField('not-json'), null);
  for (const invalid of ['http://example.com/auth/apple/callback', 'https://localhost/auth/apple/callback', 'https://localhost./auth/apple/callback', 'https://app.localhost/auth/apple/callback', 'https://127.0.0.1/auth/apple/callback', 'https://[::1]/auth/apple/callback']) {
    assert.equal(isValidAppleRedirectUri(invalid), false, `expected Apple redirect rejection: ${invalid}`);
  }
  assert.equal(isValidAppleRedirectUri('https://app.example.test/auth/apple/callback'), true);
  assert.equal(isValidAppleRedirectUri('https://app.example.test./auth/apple/callback'), true);

  // state：重放、过期与配置变化拒绝。
  const req = { sessionID: 'sid-1', session: {} };
  const configHash = state.configurationHash('google', ['c', 's', 'https://localhost/auth/google/callback']);
  const token = state.issueState(req, 'google', { configurationHash: configHash, nonce: 'n', codeVerifier: 'v' });
  req.query = { state: token, code: 'code-1' };
  const consumed = state.consumeState(req, 'google', { configurationHash: configHash });
  assert.equal(consumed.code, 'code-1');
  assert.throws(() => state.consumeState(req, 'google', { configurationHash: configHash }), /状态无效/);

  // Apple form_post：user 字段随回调体提交，在 state 一次性消费时保留。
  const appleReq = { sessionID: 'sid-apple-form-post', session: {} };
  const appleConfigHash = state.configurationHash('apple', ['services-1', 'TEAM1', 'KEY1', 'key', 'https://app.example.test/auth/apple/callback']);
  const appleState = state.issueState(appleReq, 'apple', { configurationHash: appleConfigHash, nonce: 'n-apple' });
  appleReq.body = {
    state: appleState,
    code: 'code-apple',
    user: JSON.stringify({ name: { firstName: 'Ada', lastName: 'Lovelace' }, email: 'ada@example.test' }),
  };
  const appleConsumed = state.consumeState(appleReq, 'apple', { configurationHash: appleConfigHash, source: 'body' });
  assert.equal(appleConsumed.code, 'code-apple');
  assert.match(appleConsumed.appleUser, /Ada/);
  assert.equal(appleConsumed.appleUser, appleReq.body.user);
  assert.throws(() => state.consumeState(appleReq, 'apple', { configurationHash: appleConfigHash, source: 'body' }), /状态无效/);

  // 回调错误码白名单：授权拒绝、state 失效、业务错误与未知内部错误。
  assert.equal(federated.callbackErrorCode('google', { code: 'GOOGLE_STATE_INVALID' }), 'google_state_invalid');
  assert.equal(federated.callbackErrorCode('google', { code: 'GOOGLE_AUTHORIZATION_ERROR' }), 'google_authorization_failed');
  assert.equal(federated.callbackErrorCode('x', { code: 'x_invite_exhausted' }), 'x_invite_exhausted');
  assert.equal(federated.callbackErrorCode('openai', { code: 'openai_discovery_invalid' }), 'openai_discovery_invalid');
  assert.equal(federated.callbackErrorCode('google', { code: 'unexpected_internal_code' }), null);
  assert.equal(federated.callbackErrorCode('google', { code: 'unexpected_internal_code' }, { bind: true }), null);
  assert.equal(federated.callbackErrorCode('x', { code: 'x_email_unverified' }, { bind: true }), null);
  assert.equal(federated.callbackErrorCode('apple', { code: 'apple_email_unverified' }, { bind: true }), 'apple_email_unverified');
  assert.equal(federated.entryErrorCode('google', { code: 'unexpected_internal_code' }), null);
  assert.equal(federated.entryErrorCode('openai', { code: 'openai_discovery_invalid' }), 'openai_discovery_invalid');

  // X：公开与机密客户端的 token 请求方式。
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url, options });
    if (String(url).includes('/2/oauth2/token')) return new Response(JSON.stringify({ access_token: 'token-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (String(url).includes('/2/users/me')) return new Response(JSON.stringify({ data: { id: '42', username: 'maya', name: 'Maya' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    throw new Error(`unexpected ${url}`);
  };
  await x.exchangeCode({ clientId: 'x-client', clientSecret: '', redirectUri: 'https://app.test/auth/x/callback' }, 'code', 'verifier', fakeFetch);
  assert.equal(new URLSearchParams(calls[0].options.body).get('client_id'), 'x-client');
  assert.equal(calls[0].options.headers.authorization, undefined);
  await x.exchangeCode({ clientId: 'x-client', clientSecret: 'x secret', redirectUri: 'https://app.test/auth/x/callback' }, 'code', 'verifier', fakeFetch);
  assert.equal(calls[1].options.headers.authorization, `Basic ${Buffer.from('x-client:x secret').toString('base64')}`);

  // ChatGPT：discovery 与公开客户端 token 请求。
  openai.resetCacheForTests();
  const openaiCalls = [];
  const openaiFetch = async (url, options = {}) => {
    openaiCalls.push({ url: String(url), options });
    if (String(url).includes('.well-known/openid-configuration')) return new Response(JSON.stringify({ issuer: 'https://auth.openai.com', authorization_endpoint: 'https://auth.openai.com/api/accounts/authorize', token_endpoint: 'https://auth.openai.com/api/accounts/oauth/token', jwks_uri: 'https://auth.openai.com/.well-known/jwks.json' }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (String(url).includes('/oauth/token')) return new Response(JSON.stringify({ id_token: 'id-token' }), { status: 200, headers: { 'content-type': 'application/json' } });
    throw new Error(`unexpected ${url}`);
  };
  const authUrl = await openai.authorizeUrl({ clientId: 'openai-client', clientSecret: '', redirectUri: 'https://app.test/auth/openai/callback' }, { state: 's', nonce: 'n', challenge: 'c', fetchImpl: openaiFetch });
  assert.equal(new URL(authUrl).searchParams.get('code_challenge_method'), 'S256');
  await openai.exchangeCode({ clientId: 'openai-client', clientSecret: '', redirectUri: 'https://app.test/auth/openai/callback' }, 'code', 'verifier', openaiFetch);
  assert.equal(new URLSearchParams(openaiCalls.at(-1).options.body).get('client_id'), 'openai-client');
  assert.equal(openaiCalls.at(-1).options.headers.accept, 'application/json');
  await openai.exchangeCode({ clientId: 'openai client', clientSecret: 'openai secret', redirectUri: 'https://app.test/auth/openai/callback' }, 'code', 'verifier', openaiFetch);
  assert.equal(new URLSearchParams(openaiCalls.at(-1).options.body).get('client_id'), 'openai client');
  assert.equal(openaiCalls.at(-1).options.headers.authorization,
    `Basic ${Buffer.from('openai+client:openai+secret').toString('base64')}`);

  // 静态契约：ChatGPT 官方要求的按钮属性与四个配置接口。
  const loginHtml = fs.readFileSync(path.join(__dirname, '../../public/pages/index.html'), 'utf8');
  assert.match(loginHtml, /data-oai-siwc-button/);
  const adminRoutes = fs.readFileSync(path.join(__dirname, '../routes/admin/federated-login.js'), 'utf8');
  for (const route of ['/google-login', '/apple-login', '/x-login', '/openai-login']) assert.match(adminRoutes, new RegExp(route.replace('/', '\\/')));
  const inviteRoutes = fs.readFileSync(path.join(__dirname, '../routes/auth-invites.js'), 'utf8');
  assert.match(inviteRoutes, /\$\{origin\}\/\?invite=/);
  const adminShell = fs.readFileSync(path.join(__dirname, '../../public/pages/admin.html'), 'utf8');
  for (const id of ['googleEnabled', 'applePrivateKey', 'xClientSecret', 'openaiClientId']) {
    assert.match(adminShell, new RegExp(`id="${id}"`));
  }

  console.log('PASS federated login: OIDC, Apple client secret, state replay, X PKCE, ChatGPT discovery');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
