'use strict';

// CR-4：历史已绑定 Key 的 OAuth token 仍透传 apiUser.keyId（兼容归因/治理）；
// 新设备授权与账户级 OAuth 则令 keyId 为 null。依赖通过 require.cache 替换，避免连接应用数据库。

const assert = require('node:assert/strict');
const { test } = require('node:test');

function stub(modulePath, exports) {
  const filename = require.resolve(modulePath);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
  return filename;
}

function installStubs() {
  stub('../models/database', { pool: { query: async () => ({ rows: [] }) } });
  stub('../logger', { debug() {}, info() {}, warn() {}, error() {}, request() {} });
  stub('../routes/gateway/errors', {
    buildApiErrorBody: () => ({ error: 'stub' }),
    isAnthropicApiPath: () => false,
    isGeminiApiPath: () => false,
  });
  stub('../routes/gateway/api-key-cache', { getCachedApiKey: () => null, setCachedApiKey: () => {} });
  stub('../routes/gateway/model-queue', {
    ApiKeyLifecycleError: class ApiKeyLifecycleError extends Error {},
    refreshApiUserModelAuthorization: async () => {},
  });
  stub('../utils/error-records', { captureCallError: () => {}, clientIp: () => '127.0.0.1' });
  stub('../utils/notifications', { notifyUser: async () => {}, NOTIFICATION_TYPES: {} });
  stub('../utils/request-source', {
    clientMetaFromReq: () => ({}),
    isHarnessSource: () => false,
    normalizeRequestSource: () => null,
  });
  stub('../utils/inject-prompt', {
    buildInjectedPrompt: async () => null,
    openaiAppend: () => {}, anthropicAppend: () => {}, anthropicMessageAppend: () => {}, responsesAppend: () => {},
  });
  stub('../utils/points-deduct', { canConsumePoints: async () => true });
  stub('../utils/policy/suspension', { suspensionState: () => ({ suspended: false }) });
  stub('../utils/policy/hit-recorder', { recordSuspensionHit: () => {} });
  stub('../plugins/hooks', { hasSubscribers: () => false, apply: async () => ({}) });
  stub('../utils/session-identity', { extractRequestIdentity: () => null });
  stub('../utils/api-signature', { resolveSignatureConfig: () => null });
  stub('../utils/responses-compat', { filterResponsesLiteHeader: headers => headers, sendResponsesFailure: () => {} });
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
}

const user = {
  id: 1, username: 'alice', team_id: null, balance: 1, is_admin: false, team_role: null,
  tags: [], timezone: null, policy_bypass: false, policy_bypass_until: null,
  rate_limit_rpm: 0, rate_limit_tpm: 0,
};

test('historical OAuth token keeps its bound API key id on apiUser', async () => {
  installStubs();
  const { validateOAuthGateway } = require('../routes/gateway/auth');
  const req = { body: {}, headers: {} };
  const res = response();
  let advanced = false;
  await validateOAuthGateway(req, res, () => { advanced = true; }, {
    row: { authorization_id: 5, client_id: 'blora-agent', api_key_id: 42, scope: 'gateway:invoke' },
    user,
  }, 'gateway:invoke');
  assert.equal(advanced, true);
  assert.equal(req.apiUser.keyId, 42);
  assert.equal(req.apiUser.oauthAuthorizationId, 5);
  assert.equal(req.apiUser.oauthClientId, 'blora-agent');
});

test('account-level OAuth keeps keyId null', async () => {
  installStubs();
  const { validateOAuthGateway } = require('../routes/gateway/auth');
  const req = { body: {}, headers: {} };
  const res = response();
  let advanced = false;
  await validateOAuthGateway(req, res, () => { advanced = true; }, {
    row: { authorization_id: 5, client_id: 'crewrouter-cli', api_key_id: null, scope: 'gateway:invoke' },
    user,
  }, 'gateway:invoke');
  assert.equal(advanced, true);
  assert.equal(req.apiUser.keyId, null);
});