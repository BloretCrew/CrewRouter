'use strict';

// 外部登录 state 与 PKCE/nonce：短 TTL、会话绑定、配置哈希与一次性消费。
const crypto = require('node:crypto');

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_CONSUMED_STATES = 10_000;
const consumedStates = new Map();
const PROVIDER_LABELS = {
  google: 'Google',
  apple: 'Apple',
  x: 'X',
  openai: 'ChatGPT',
  linuxdo: 'LinuxDo',
  discord: 'Discord',
  microsoft: 'Microsoft',
  qq: 'QQ',
  wechat: '微信',
  dingtalk: '钉钉',
};

function providerLabel(provider) {
  return PROVIDER_LABELS[provider] || '第三方';
}

function stateError(provider, message) {
  const label = providerLabel(provider);
  return Object.assign(new Error(message || `${label} 登录状态无效或已过期，请重新发起登录。`), {
    code: `${provider.toUpperCase()}_STATE_INVALID`,
  });
}

function configurationHash(provider, values) {
  return crypto.createHash('sha256').update(JSON.stringify([provider, ...values.map(value => value || '')])).digest('hex');
}

function prune(now) {
  for (const [key, expiresAt] of consumedStates) {
    if (expiresAt <= now) consumedStates.delete(key);
  }
}

function stateKey(sessionId, state) {
  return crypto.createHash('sha256').update(`${sessionId}\0${state}`).digest('hex');
}

function createNonce() {
  return crypto.randomBytes(32).toString('base64url');
}

function createPkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function issueState(req, provider, {
  configurationHash: configHash,
  codeVerifier,
  nonce,
  invite = '',
  publicDevice = false,
  bindUserId = null,
  now = Date.now(),
} = {}) {
  if (!req.session || typeof req.sessionID !== 'string' || !req.sessionID) throw stateError(provider, '缺少登录会话');
  const state = crypto.randomBytes(32).toString('hex');
  req.session[`${provider}Login`] = {
    state,
    nonce: typeof nonce === 'string' ? nonce : createNonce(),
    sessionId: req.sessionID,
    configurationHash: configHash,
    codeVerifier,
    invite: typeof invite === 'string' ? invite.slice(0, 512) : '',
    publicDevice: publicDevice === true,
    bindUserId: Number.isSafeInteger(bindUserId) && bindUserId > 0 ? bindUserId : null,
    expiresAt: now + STATE_TTL_MS,
  };
  return state;
}

function consumeState(req, provider, { configurationHash: configHash, source = 'query', extraQuery = {}, now = Date.now() } = {}) {
  const input = source === 'body' ? (req.body || {}) : (req.query || {});
  const state = typeof input.state === 'string' ? input.state : '';
  const pending = req.session?.[`${provider}Login`];
  if (typeof req.sessionID !== 'string' || !req.sessionID
      || !/^[a-f0-9]{64}$/.test(state)
      || !pending || pending.state !== state || pending.sessionId !== req.sessionID
      || !Number.isFinite(pending.expiresAt) || pending.expiresAt <= now
      || pending.expiresAt > now + STATE_TTL_MS
      || !configHash || pending.configurationHash !== configHash) {
    throw stateError(provider);
  }
  if (typeof input.error === 'string' && input.error) {
    delete req.session[`${provider}Login`];
    throw Object.assign(new Error(input.error_description || `${providerLabel(provider)} 登录未完成`), {
      code: `${provider.toUpperCase()}_AUTHORIZATION_ERROR`,
      oauthError: input.error,
    });
  }
  const code = typeof input.code === 'string' ? input.code : '';
  if (!code.trim() || code.length > 8192 || Object.values(extraQuery).some(value => typeof value === 'string' && value.length > 8192)) {
    throw stateError(provider, '回调缺少授权码');
  }
  prune(now);
  const key = stateKey(req.sessionID, state);
  if (consumedStates.has(key) || consumedStates.size >= MAX_CONSUMED_STATES) throw stateError(provider);
  consumedStates.set(key, pending.expiresAt);
  delete req.session[`${provider}Login`];
  return {
    code,
    nonce: pending.nonce,
    invite: typeof pending.invite === 'string' ? pending.invite : '',
    publicDevice: pending.publicDevice === true,
    codeVerifier: pending.codeVerifier,
    bindUserId: Number.isSafeInteger(pending.bindUserId) && pending.bindUserId > 0 ? pending.bindUserId : null,
    // Apple form_post 的 user 字段由浏览器随首次授权直接提交，不能跨重定向保存。
    appleUser: provider === 'apple' ? (typeof input.user === 'string' ? input.user : '') : undefined,
  };
}

module.exports = {
  STATE_TTL_MS,
  configurationHash,
  issueState,
  consumeState,
  createPkce,
  createNonce,
};
