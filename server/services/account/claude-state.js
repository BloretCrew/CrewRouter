'use strict';

// Claude OIDC state：服务端保存 state/nonce/PKCE 校验码，短 TTL、绑定会话与配置哈希，并拒绝重放。
const crypto = require('node:crypto');

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_CONSUMED_STATES = 10_000;
const consumedStates = new Map();

function stateError(message = 'Claude 登录状态无效或已过期，请重新发起登录。') {
  return Object.assign(new Error(message), { code: 'CLAUDE_STATE_INVALID' });
}

function configurationHash({ clientId, clientSecret, redirectUri, issuer, jwksUri }) {
  return crypto.createHash('sha256').update(JSON.stringify([
    clientId || '',
    clientSecret || '',
    redirectUri || '',
    issuer || '',
    jwksUri || '',
  ])).digest('hex');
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

function issueState(req, {
  configurationHash: configHash,
  codeVerifier,
  nonce,
  invite = '',
  publicDevice = false,
  bindUserId = null,
  now = Date.now(),
}) {
  if (!req.session || typeof req.sessionID !== 'string' || !req.sessionID) throw stateError('缺少登录会话');
  const state = crypto.randomBytes(32).toString('hex');
  req.session.claudeLogin = {
    state,
    nonce: typeof nonce === 'string' ? nonce : crypto.randomBytes(32).toString('base64url'),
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

// 按文档顺序先校验 state，再校验 iss，最后处理 error。
function consumeState(req, { configurationHash: configHash, now = Date.now() } = {}) {
  const query = req.query || {};
  const state = typeof query.state === 'string' ? query.state : '';
  const pending = req.session?.claudeLogin;
  if (typeof req.sessionID !== 'string' || !req.sessionID
      || !/^[a-f0-9]{64}$/.test(state)
      || !pending || pending.state !== state || pending.sessionId !== req.sessionID
      || !Number.isFinite(pending.expiresAt) || pending.expiresAt <= now
      || pending.expiresAt > now + STATE_TTL_MS
      || !configHash || pending.configurationHash !== configHash) {
    throw stateError();
  }
  if (query.iss !== 'https://identity.anthropic.com/users') throw stateError('Claude 回调签发方无效');
  if (typeof query.error === 'string' && query.error) {
    delete req.session.claudeLogin;
    throw Object.assign(new Error(query.error_description || 'Claude 登录未完成'), {
      code: 'CLAUDE_AUTHORIZATION_ERROR',
      oauthError: query.error,
    });
  }
  const code = typeof query.code === 'string' ? query.code : '';
  if (!code.trim() || code.length > 4096) throw stateError('Claude 回调缺少授权码');
  prune(now);
  const key = stateKey(req.sessionID, state);
  if (consumedStates.has(key) || consumedStates.size >= MAX_CONSUMED_STATES) throw stateError();
  consumedStates.set(key, pending.expiresAt);
  delete req.session.claudeLogin;
  return {
    code,
    nonce: pending.nonce,
    invite: typeof pending.invite === 'string' ? pending.invite : '',
    publicDevice: pending.publicDevice === true,
    codeVerifier: pending.codeVerifier,
    bindUserId: Number.isSafeInteger(pending.bindUserId) && pending.bindUserId > 0
      ? pending.bindUserId
      : null,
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
