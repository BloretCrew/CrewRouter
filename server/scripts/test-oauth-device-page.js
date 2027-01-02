'use strict';

// 无数据库的设备授权页路由渲染测试：直接执行 server/routes/oauth.js 中的真实处理器。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');
const realStepUp = require('../utils/oauth-step-up');

function loadOAuthRoute(state) {
  const routes = new Map();
  const router = {
    use() {},
    get(route, ...handlers) { routes.set(`GET ${route}`, handlers); },
    post(route, ...handlers) { routes.set(`POST ${route}`, handlers); },
  };

  function query(sql, params = []) {
    if (/FROM oauth_device_codes d\s+WHERE d\.user_code/.test(sql)) {
      const row = state.devices[params[0]];
      return Promise.resolve({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
    }
    if (/SELECT \* FROM oauth_device_codes/.test(sql) && /FOR UPDATE/.test(sql)) {
      const row = state.devices[params[0]];
      return Promise.resolve({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
    }
    if (/FROM users WHERE id =/.test(sql)) {
      return Promise.resolve({ rows: state.user ? [state.user] : [], rowCount: state.user ? 1 : 0 });
    }
    if (/SELECT id, name FROM api_keys/.test(sql)) {
      return Promise.resolve({ rows: state.keys || [], rowCount: (state.keys || []).length });
    }
    if (/SELECT id FROM api_keys WHERE id = \$1/.test(sql)) {
      const found = (state.keys || []).find(key => String(key.id) === String(params[0]));
      return Promise.resolve({ rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 });
    }
    if (/INSERT INTO oauth_authorizations/.test(sql)) {
      return Promise.resolve({ rows: [{ id: 77 }], rowCount: 1 });
    }
    if (/UPDATE oauth_device_codes/.test(sql)) {
      state.lastDeviceUpdate = { sql, params };
      const row = state.devices[params[0]];
      if (row) {
        row.status = params[1];
        row.user_id = params[2];
        row.authorization_id = params[3];
        row.scope = params[4];
        row.api_key_id = params[5];
      }
      return Promise.resolve({ rows: row ? [{ client_id: row.client_id }] : [], rowCount: row ? 1 : 0 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  const pool = {
    query,
    connect: async () => ({ query, release() {} }),
  };

  const stepUp = {
    ...realStepUp,
    methods: (user) => user?.testMethods || [],
  };

  const mocks = {
    express: { Router: () => router },
    '../models/database': { pool },
    '../logger': { info() {}, warn() {}, error() {} },
    '../config-loader': { oauth: { issuer: 'https://router.example.test' } },
    '../middleware/auth': { requireAuth(req, res, next) { next(); } },
    '../middleware/csrf': {
      ensureCsrfToken(req) { req.session.csrfToken ||= 'test-csrf-token'; return req.session.csrfToken; },
      csrfProtection(req, res, next) {
        if (req.body?._csrf === req.session?.csrfToken) return next();
        return res.status(403).json({ error: 'csrf_failed' });
      },
    },
    '../utils/oauth-step-up': stepUp,
  };

  const module = { exports: {} };
  const file = path.resolve(__dirname, '../routes/oauth.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module,
    exports: module.exports,
    Buffer,
    URL,
    __dirname: path.dirname(file),
    process: { env: {} },
    setTimeout,
    clearTimeout,
    require(name) {
      if (mocks[name]) return mocks[name];
      return name.startsWith('.') ? require(path.resolve(path.dirname(file), name)) : require(name);
    },
  }, { filename: file });
  return routes;
}

function makeRes() {
  const out = { statusCode: 200, headers: {}, body: '' };
  out.set = (k, v) => { out.headers[k.toLowerCase()] = v; return out; };
  out.status = code => { out.statusCode = code; return out; };
  out.json = obj => { out.body = JSON.stringify(obj); return out; };
  out.send = text => { out.body = String(text); return out; };
  out.redirect = (code, url) => { out.statusCode = code; out.headers.location = url; return out; };
  return out;
}

async function callRoute(routes, method, routePath, { query = {}, body = {}, session = {}, headers = {}, sessionID = 'test-session-id' } = {}) {
  const handlers = routes.get(`${method} ${routePath}`);
  assert.ok(handlers, `route ${method} ${routePath} registered`);
  const req = { method, path: routePath, query, body, session: { user: { id: 1, username: 'alice' }, csrfToken: 'test-csrf-token', ...session }, headers, sessionID };
  let idx = 0;
  const result = makeRes();
  function run() {
    if (idx >= handlers.length) return Promise.resolve();
    const handler = handlers[idx++];
    return new Promise((resolve, reject) => {
      let advanced = false;
      const next = (err) => {
        if (err) return reject(err);
        advanced = true;
        run().then(resolve, reject);
      };
      try {
        Promise.resolve(handler(req, result, next)).then(() => {
          if (!advanced) resolve();
        }, reject);
      } catch (err) {
        reject(err);
      }
    });
  }
  await run();
  return result;
}

(async () => {
  const code = 'YLUZ-D4SG';
  const state = {
    devices: {
      [code]: { user_code: code, client_id: 'crewrouter-cli', scope: 'gateway:invoke console:read connector:manage', device_name: 'node', device_id: 'cli-node-01' },
    },
    user: { id: 1, is_admin: false, two_factor_enabled: false, passkeys: [], testMethods: ['passkey', 'totp'] },
    keys: [{ id: 102, name: 'Detrital Server Grok Build' }],
  };
  const routes = loadOAuthRoute(state);

  // 1. 设备授权确认页：本地图标、结构清晰、无外部图片、无多余提示段落
  const page = await callRoute(routes, 'GET', '/oauth/device', { query: { user_code: code } });
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.body, /<img src="\/icon-192\.png"/);
  assert.doesNotMatch(page.body, /<img[^>]+src="https?:\/\//i);
  assert.doesNotMatch(page.body, /img\.bloret\.net/);
  assert.match(page.body, /\/css\/oauth-flow\.css/);
  assert.match(page.body, /data-copy-code="YLUZ-D4SG"/);
  assert.match(page.body, />node<\/span>/);
  assert.equal((page.body.match(/class="oc-scope-item"/g) || []).length, 3);
  assert.match(page.body, /gateway:invoke/);
  assert.doesNotMatch(page.body, /oc-scope-item__desc|oc-notice--warning|CrewRouter 安全授权/);
  assert.doesNotMatch(page.body, /非本人|请核对用户码|模型调用与/);
  assert.ok(state.keys.length > 0, '账户存在启用中的 Key');
  assert.doesNotMatch(page.body, /name="api_key_id"|id="odApiKey"|Detrital Server Grok Build/);
  assert.match(page.body, /name="_csrf" value="test-csrf-token"/);
  assert.match(page.body, /data-required="true" data-methods="passkey totp"/);
  assert.match(page.body, /value="approve"/);
  assert.match(page.body, /value="deny"/);
  assert.equal((page.body.match(/id="auth-title"/g) || []).length, 1);

  // 2. 账户有 Key 的普通 OAuth 客户端也不再渲染 Key 选择；GitHub Actions 客户端仍需要选择计费 Key
  state.devices[code].client_id = 'blora-github-actions';
  state.devices[code].scope = 'gateway:invoke github_actions:manage';
  const ghPage = await callRoute(routes, 'GET', '/oauth/device', { query: { user_code: code } });
  assert.match(ghPage.body, /name="api_key_id"/);
  state.devices[code].client_id = 'crewrouter-cli';
  state.keys = [];
  const noKeyPage = await callRoute(routes, 'GET', '/oauth/device', { query: { user_code: code } });
  assert.doesNotMatch(noKeyPage.body, /name="api_key_id"/);

  // 3. 低权限无需二次验证
  state.devices[code].scope = 'gateway:invoke';
  state.user.testMethods = [];
  const openPage = await callRoute(routes, 'GET', '/oauth/device', { query: { user_code: code } });
  assert.match(openPage.body, /data-required="false" data-methods=""/);

  // 4. 输入用户码页
  const entry = await callRoute(routes, 'GET', '/oauth/device');
  assert.equal(entry.statusCode, 200);
  assert.match(entry.body, /id="odUserCode"/);
  assert.match(entry.body, />继续<\/button>/);

  // 5. 无效用户码页
  const invalid = await callRoute(routes, 'GET', '/oauth/device', { query: { user_code: 'BAD' } });
  assert.match(invalid.body, /用户码无效/);
  assert.match(invalid.body, /href="\/oauth\/device"/);

  // 6. 批准结果页（?approved=1）只有一个主标题与返回入口
  const approved = await callRoute(routes, 'GET', '/oauth/device', { query: { approved: '1', user_code: code } });
  assert.match(approved.body, /已批准设备授权/);
  assert.match(approved.body, /href="\/console"/);
  assert.equal((approved.body.match(/id="auth-title"/g) || []).length, 1);

  // 7. 批准授权：有启用 Key 时不传 api_key_id 也批准成功，且写入 NULL；他人或不存在的 Key 参数被拒绝，
  //    旧缓存页面显式携带本人有效 Key 时沿用兼容绑定。
  state.devices[code].status = 'pending';
  state.devices[code].scope = 'gateway:invoke';
  state.user.testMethods = [];
  const missingCsrf = await callRoute(routes, 'POST', '/oauth/device/authorize', {
    body: { user_code: code, decision: 'approve' },
  });
  assert.equal(missingCsrf.statusCode, 403);

  const approvedNoKey = await callRoute(routes, 'POST', '/oauth/device/authorize', {
    body: { user_code: code, decision: 'approve', _csrf: 'test-csrf-token' },
    headers: { accept: 'application/json' },
  });
  assert.equal(approvedNoKey.statusCode, 200);
  assert.deepEqual(JSON.parse(approvedNoKey.body), { approved: true });
  assert.equal(state.lastDeviceUpdate.params[1], 'approved');
  assert.equal(state.lastDeviceUpdate.params[5], null);
  assert.equal(state.devices[code].api_key_id, null);
  assert.equal(state.devices[code].status, 'approved');

  state.devices[code].status = 'pending';
  state.keys = [{ id: 102, name: 'Detrital Server Grok Build' }];
  const foreignKeyApproval = await callRoute(routes, 'POST', '/oauth/device/authorize', {
    body: { user_code: code, decision: 'approve', api_key_id: '999', _csrf: 'test-csrf-token' },
  });
  assert.equal(foreignKeyApproval.statusCode, 400);
  assert.equal(state.devices[code].api_key_id, null);
  assert.equal(state.devices[code].status, 'pending');

  const ownKeyApproval = await callRoute(routes, 'POST', '/oauth/device/authorize', {
    body: { user_code: code, decision: 'approve', api_key_id: '102', _csrf: 'test-csrf-token' },
  });
  assert.equal(ownKeyApproval.statusCode, 200);
  assert.equal(state.devices[code].api_key_id, 102);
  assert.equal(state.devices[code].status, 'approved');
  state.devices[code].api_key_id = null;

  const invalidApprove = await callRoute(routes, 'POST', '/oauth/device/authorize', {
    body: { user_code: 'ABCD-2345', decision: 'approve', _csrf: 'test-csrf-token' },
  });
  assert.equal(invalidApprove.statusCode, 400);

  // 拒绝授权（非 JS 表单 POST）渲染一致的拒绝结果页
  state.devices[code].status = 'pending';
  const denied = await callRoute(routes, 'POST', '/oauth/device/authorize', {
    body: { user_code: code, decision: 'deny', _csrf: 'test-csrf-token' },
  });
  assert.equal(denied.statusCode, 200);
  assert.match(denied.body, /已拒绝设备授权/);
  assert.equal((denied.body.match(/id="auth-title"/g) || []).length, 1);
  assert.equal(state.lastDeviceUpdate.params[1], 'denied');
  assert.equal(state.lastDeviceUpdate.params[5], null);

  // 8. 静态资源检查：样式无外部 URL，脚本语法有效，确认页使用本地图标
  const css = fs.readFileSync(path.join(root, 'public/css/oauth-flow.css'), 'utf8');
  assert.doesNotMatch(css, /url\(['"]?https?:\/\//i);
  for (const file of ['public/js/oauth-approval.js', 'public/js/oauth-device-page.js', 'public/js/oauth-consent.js']) {
    new Function(fs.readFileSync(path.join(root, file), 'utf8'));
  }
  const consentHtml = fs.readFileSync(path.join(root, 'public/pages/oauth-consent.html'), 'utf8');
  assert.match(consentHtml, /src="\/icon-192\.png"/);
  assert.match(consentHtml, /\/css\/oauth-flow\.css/);
  assert.doesNotMatch(consentHtml, /img\.bloret\.net/);

  console.log('test-oauth-device-page: all assertions passed');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
