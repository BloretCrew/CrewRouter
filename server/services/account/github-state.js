'use strict';

// GitHub OAuth state：服务端保存、短 TTL、绑定会话与配置哈希，并拒绝重放。
const crypto = require('node:crypto');

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_CONSUMED_STATES = 10_000;
const consumedStates = new Map();

function stateError(message = 'GitHub 登录状态无效或已过期，请重新发起登录。') {
  return Object.assign(new Error(message), { code: 'GITHUB_STATE_INVALID' });
}

function configurationHash({ clientId, clientSecret, redirectUri, baseUrl, apiBaseUrl, allowedOrganizations }) {
  return crypto.createHash('sha256').update(JSON.stringify([
    clientId || '',
    clientSecret || '',
    redirectUri || '',
    baseUrl || '',
    apiBaseUrl || '',
    Array.isArray(allowedOrganizations) ? allowedOrganizations : [],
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

function issueState(req, {
  configurationHash: configHash,
  codeVerifier,
  invite = '',
  publicDevice = false,
  bindUserId = null,
  now = Date.now(),
}) {
  if (!req.session || typeof req.sessionID !== 'string' || !req.sessionID) throw stateError('缺少登录会话');
  const state = crypto.randomBytes(32).toString('hex');
  req.session.githubLogin = {
    state,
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

function consumeState(req, { configurationHash: configHash, now = Date.now() } = {}) {
  const state = req.query?.state;
  const code = req.query?.code;
  const pending = req.session?.githubLogin;
  if (typeof req.sessionID !== 'string' || !req.sessionID
      || typeof state !== 'string' || !/^[a-f0-9]{64}$/.test(state)
      || typeof code !== 'string' || !code.trim() || code.length > 4096
      || !pending || pending.state !== state || pending.sessionId !== req.sessionID
      || !Number.isFinite(pending.expiresAt) || pending.expiresAt <= now
      || pending.expiresAt > now + STATE_TTL_MS
      || !configHash || pending.configurationHash !== configHash) {
    throw stateError();
  }
  prune(now);
  const key = stateKey(req.sessionID, state);
  if (consumedStates.has(key) || consumedStates.size >= MAX_CONSUMED_STATES) throw stateError();
  consumedStates.set(key, pending.expiresAt);
  delete req.session.githubLogin;
  return {
    code,
    invite: typeof pending.invite === 'string' ? pending.invite : '',
    publicDevice: pending.publicDevice === true,
    codeVerifier: pending.codeVerifier,
    bindUserId: Number.isSafeInteger(pending.bindUserId) && pending.bindUserId > 0
      ? pending.bindUserId
      : null,
  };
}

function createPkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

module.exports = {
  STATE_TTL_MS,
  configurationHash,
  issueState,
  consumeState,
  createPkce,
};
