'use strict';

// CR-6：关闭 bloraConnectorEnrollment 后，OAuth 令牌访问自助注册端点
// 应落到路由层返回 404，而不是在鉴权层报 insufficient_scope。

const assert = require('node:assert/strict');
const { test } = require('node:test');

function stub(modulePath, exports) {
  const filename = require.resolve(modulePath);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
  return exports;
}

const configMock = stub('../config-loader', { oauth: { bloraConnectorEnrollment: false } });
stub('../models/database', { pool: { query: async () => ({ rows: [] }) } });
stub('../logger', { debug() {}, info() {}, warn() {}, error() {} });
stub('../utils/api-key-identity', {
  extractApiKey: () => null,
  isOAuthBearer: req => String(req.headers?.authorization || '').startsWith('Bearer crh_'),
  loadApiKeyIdentity: async () => ({ actor: null }),
});
stub('../middleware/oauth-bearer', {
  loadOAuthToken: async () => null,
  touchOAuthToken: () => {},
});

const { resolveRequestAuth } = require('../middleware/request-auth');

function request(path, method) {
  return {
    path,
    method,
    headers: { authorization: 'Bearer crh_stub_token' },
    session: null,
  };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
}

async function run(path, method = 'POST') {
  const req = request(path, method);
  const res = response();
  let advanced = false;
  await resolveRequestAuth(req, res, () => { advanced = true; });
  return { req, res, advanced };
}

test('disabled enrollment passes connector paths through to the route layer', async () => {
  configMock.oauth = { bloraConnectorEnrollment: false };
  for (const path of ['/api/user/connectors/enroll', '/api/user/connectors', '/api/user/connectors/conn_1']) {
    const { req, res, advanced } = await run(path);
    assert.equal(advanced, true, `${path} must reach the route layer`);
    assert.equal(res.statusCode, 200, `${path} must not be rejected in auth`);
    assert.equal(req.authActor, null);
  }
});

test('enabled enrollment still requires a valid OAuth token', async () => {
  configMock.oauth = {};
  const { res, advanced } = await run('/api/user/connectors/enroll');
  assert.equal(advanced, false, 'auth must not bypass when enrollment is enabled');
  assert.equal(res.statusCode, 401, JSON.stringify(res.body));
  assert.equal(res.body.code, 'invalid_token');
});

test('the switch bypass is limited to connector enrollment paths', async () => {
  configMock.oauth = { bloraConnectorEnrollment: false };
  const { res, advanced } = await run('/api/user/balance', 'GET');
  assert.equal(advanced, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'invalid_token');
});