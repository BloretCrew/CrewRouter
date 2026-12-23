'use strict';

// 验证登录/SSO 扩展、内容审核、预算预占/结算、OpenCode/Pi 兼容适配、host-process 隔离与前端 iframe 沙箱配置。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const hooks = require('../plugins/hooks');
const pluginAuth = require('../utils/plugin-auth');
const pluginPolicy = require('../utils/policy/plugin-policy');
const billingHook = require('../routes/gateway/billing-hook');
const pipeline = require('../routes/gateway/plugin-pipeline');
const host = require('../plugins/host');
const tools = require('../utils/plugin-tool-registry');
const providerExt = require('../utils/provider-extension-registry');
const compat = require('../utils/plugin-compat');
const { HostPluginProcess } = require('../plugins/host-process');

const wait = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
const tmpDirs = [];
function makeTmp(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-plugin-test-'));
  tmpDirs.push(dir);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

async function testAuthExtensions() {
  pluginAuth.reset();
  hooks.unsubscribePlugin('cap-auth');
  hooks.subscribe('cap-auth', 'auth:login', async () => ({ reject: true, status: 403, reason: 'SSO 未验证', code: 'sso_required' }));
  const rejected = await pluginAuth.applyAuthLogin({ ip: '127.0.0.1', headers: {} }, { id: 7, username: 'u' }, { method: 'password' });
  assert.equal(rejected.rejected, true);
  assert.equal(rejected.status, 403);
  assert.equal(rejected.code, 'sso_required');
  hooks.unsubscribePlugin('cap-auth');
  hooks.subscribe('cap-auth', 'auth:login', async () => ({ reject: false, attributes: { plan: 'enterprise', bad_key: 'x', 'bad key': 'y' } }));
  const accepted = await pluginAuth.applyAuthLogin({}, { id: 7 }, {});
  assert.equal(accepted.rejected, false);
  assert.deepEqual(accepted.attributes, { plan: 'enterprise', bad_key: 'x' });

  hooks.unsubscribePlugin('cap-auth');
  hooks.subscribe('cap-auth', 'auth:session', async () => ({ reject: false, attributes: { sso: 'ok' } }));
  const session = await pluginAuth.applyAuthSession({ path: '/api/user', method: 'GET' }, { id: 7, username: 'u' });
  assert.deepEqual(session.attributes, { sso: 'ok' });
  hooks.unsubscribePlugin('cap-auth');
  hooks.subscribe('cap-auth', 'auth:session', async () => ({ reject: true, status: 401, reason: '会话策略拒绝' }));
  const sessionRejected = await pluginAuth.applyAuthSession({ path: '/api/user' }, { id: 7 });
  assert.equal(sessionRejected.rejected, true);
  assert.equal(sessionRejected.status, 401);
  hooks.unsubscribePlugin('cap-auth');

  pluginAuth.registerProvider({ pluginId: 'cap-auth', name: 'corp-sso', label: '企业 SSO', type: 'sso' });
  assert.ok(pluginAuth.listProviders().some(item => item.name === 'corp-sso'));
  assert.equal(pluginAuth.unregisterPlugin('cap-auth'), 1);
  const ctx = host.buildContext({ id: 'cap-auth-ctx', manifest: { id: 'cap-auth-ctx', name: 'Auth', permissions: ['auth:modify'] }, config: {} }, hooks, '[cap-auth]');
  assert.equal(typeof ctx.registerAuthProvider, 'function');
  assert.equal(host.HOOK_PERMISSIONS['auth:login'], 'auth:modify');
  assert.equal(host.HOOK_PERMISSIONS['auth:session'], 'auth:modify');
  assert.ok(host.KNOWN_PERMISSIONS.has('auth:modify'));
  const sessionSource = fs.readFileSync(path.join(__dirname, '../services/account/session.js'), 'utf8');
  assert.match(sessionSource, /applyAuthLogin/);
  const middlewareSource = fs.readFileSync(path.join(__dirname, '../middleware/auth.js'), 'utf8');
  assert.match(middlewareSource, /applyAuthSession/);
  const authRouteSource = fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8');
  assert.match(authRouteSource, /pluginProviders/);
}

async function testContentAndBudget() {
  hooks.unsubscribePlugin('cap-policy');
  const req = { body: { model: 'm1', messages: [{ role: 'user', content: 'hello world' }] }, apiUser: { userId: 1, teamId: 2, keyId: 3 } };
  assert.match(pluginPolicy.extractRequestText(req.body), /hello world/);
  let seenText = '';
  hooks.subscribe('cap-policy', 'policy:contentCheck', async (payload) => { seenText = payload.text; return { blocked: true, status: 451, reason: '内容不合规', code: 'content_blocked' }; });
  const content = await pluginPolicy.applyPolicyContentCheck(req, { requestType: 'openai' });
  assert.equal(content.blocked, true);
  assert.equal(content.status, 451);
  assert.match(seenText, /hello world/);
  hooks.unsubscribePlugin('cap-policy');

  hooks.subscribe('cap-policy', 'policy:contentCheck', async () => ({ blocked: true, status: 400, reason: 'no' }));
  const blocked = await pipeline.applyGatewayRequestExtensions({ body: { messages: [{ role: 'user', content: 'x' }] }, apiUser: { userId: 1 } }, { requestType: 'openai' });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.status, 400);
  hooks.unsubscribePlugin('cap-policy');

  hooks.subscribe('cap-policy', 'billing:reserve', async () => ({ allowed: false, status: 429, code: 'budget_exhausted', message: '预算不足', retryAfter: 15 }));
  const budgetBlocked = await pipeline.applyGatewayRequestExtensions({ body: { messages: [] }, apiUser: { userId: 1 } }, { requestType: 'openai' });
  assert.equal(budgetBlocked.blocked, true);
  assert.equal(budgetBlocked.status, 429);
  assert.equal(budgetBlocked.headers['Retry-After'], '15');
  hooks.unsubscribePlugin('cap-policy');

  let settled = null;
  hooks.subscribe('cap-policy', 'billing:reserve', async () => ({ allowed: true, reservationId: 'res-1' }));
  hooks.subscribe('cap-policy', 'billing:settle', async (payload) => { settled = payload; return payload; });
  const req2 = { body: { messages: [] }, apiUser: { userId: 1, teamId: 2, keyId: 3 } };
  await pipeline.applyGatewayRequestExtensions(req2, { requestType: 'openai', model: 'm1' });
  assert.equal(req2._billingReservation, 'res-1');
  await billingHook.settleBillingBudget('res-1', { userId: 1 }, 12);
  assert.equal(settled.reservationId, 'res-1');
  assert.equal(settled.cost, 12);
  hooks.unsubscribePlugin('cap-policy');
  assert.equal(host.HOOK_PERMISSIONS['policy:contentCheck'], 'policy:modify');
  assert.equal(host.HOOK_PERMISSIONS['billing:reserve'], 'billing:modify');
  assert.equal(host.HOOK_PERMISSIONS['billing:settle'], 'billing:modify');
}

async function testCompatAdapters() {
  tools.reset();
  providerExt.reset();
  pluginAuth.reset();
  const ctx = host.buildContext({
    id: 'compat-opencode',
    manifest: { id: 'compat-opencode', name: 'OpenCode', permissions: ['tools:register', 'auth:modify', 'events:subscribe'] },
    config: {},
  }, hooks, '[compat]');
  const summary = await compat.adaptOpenCodeHooks('compat-opencode', {
    tool: {
      echo: {
        description: 'echo',
        args: { type: 'object', properties: { text: { type: 'string' } } },
        execute: async args => ({ echo: args.text }),
      },
    },
    auth: { provider: 'corp-sso', label: 'Corp SSO', type: 'oauth' },
  }, ctx);
  assert.equal(summary.tools, 1);
  assert.equal(summary.authProviders, 1);
  assert.ok(tools.isPluginTool('compat_opencode_echo'));
  assert.deepEqual(await tools.execute('compat_opencode_echo', { text: 'hi' }, {}), { echo: 'hi' });
  assert.ok(pluginAuth.listProviders().some(item => item.name === 'corp-sso'));
  tools.unregisterPlugin('compat-opencode');
  pluginAuth.unregisterPlugin('compat-opencode');

  const piCtx = host.buildContext({
    id: 'compat-pi',
    manifest: { id: 'compat-pi', name: 'Pi', permissions: ['provider:register', 'tools:register'] },
    config: {},
  }, hooks, '[compat-pi]');
  const piSummary = await compat.adaptPiExtension('compat-pi', (pi) => {
    pi.registerProvider('vendor', { label: 'Vendor', baseUrl: 'https://api.example.com', models: ['m1'] });
    pi.registerTool({ name: 'compat_pi_tool', description: 'pi tool', inputSchema: { type: 'object' }, handler: async () => ({ ok: true }) });
  }, piCtx);
  assert.equal(piSummary.models, 1);
  assert.ok(providerExt.isRegisteredFormat('pi_vendor'));
  assert.ok(providerExt.isRegisteredModelSource('pi_vendor_models'));
  assert.ok(tools.isPluginTool('compat_pi_tool'));
  tools.unregisterPlugin('compat-pi');
  providerExt.unregisterPlugin('compat-pi');

  // 兼容插件加载入口（module.exports 函数）
  const dir = makeTmp({
    'main.js': `module.exports = async (input, options) => ({ tool: { ping: { description: 'ping', execute: async () => ({ pong: true }) } } });`,
  });
  const loadCtx = host.buildContext({
    id: 'compat-load',
    manifest: { id: 'compat-load', name: 'Compat', permissions: ['tools:register'] },
    config: {},
  }, hooks, '[compat-load]');
  await compat.initializeCompatPlugin({ id: 'compat-load', dir, manifest: { compatibility: 'opencode' }, config: {} }, loadCtx);
  assert.ok(tools.isPluginTool('compat_load_ping'));
  tools.unregisterPlugin('compat-load');
  delete require.cache[path.join(dir, 'main.js')];

  assert.equal(host.validateManifest({ id: 'compat-bad', name: 'Bad', compatibility: 'other' }), 'compatibility 仅支持 opencode 或 pi');
}

async function testHostProcessIsolation() {
  const dir = makeTmp({
    'hook-entry.js': `() => ({ echo: async (payload) => ({ echoed: payload.v }), slow: async () => new Promise(() => {}) })`,
  });
  const runner = new HostPluginProcess({ pluginId: 'host-process-test', pluginDir: dir, callTimeoutMs: 500 });
  try {
    const first = await runner.invoke('echo', { v: 'one' }, {});
    assert.deepEqual(first, { echoed: 'one' });
    // 模拟崩溃：杀掉子进程，下一次调用自动重启
    runner.child.kill('SIGKILL');
    await wait(80);
    const second = await runner.invoke('echo', { v: 'two' }, {});
    assert.deepEqual(second, { echoed: 'two' });
    // 调用超时被隔离，不会挂住宿主
    await assert.rejects(() => runner.invoke('slow', {}, {}, 120), /超时/);
  } finally {
    runner.dispose();
  }
  assert.equal(host.validateManifest({ id: 'hp-test', name: 'HP', executionMode: 'host-process' }), 'host-process 需要非空 hooks 映射');
  assert.equal(host.validateManifest({ id: 'hp-test', name: 'HP', executionMode: 'host-process', hooks: { 'gateway:finalResponse': 'final' } }), null);
}

function testSandboxFrontend() {
  const runtime = fs.readFileSync(path.join(__dirname, '../../public/js/plugin-runtime.js'), 'utf8');
  assert.match(runtime, /mountSandboxedPage/);
  assert.match(runtime, /iframe\.setAttribute\('sandbox', 'allow-scripts'\)/);
  assert.match(runtime, /crewrouter:api-result/);
  assert.match(runtime, /sandbox: pg\.sandbox === true/);
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../../plugins/plugin-manifest.schema.json'), 'utf8'));
  assert.equal(schema.properties.pages.items.properties.sandbox.type, 'boolean');
}

(async () => {
  await testAuthExtensions();
  await testContentAndBudget();
  await testCompatAdapters();
  await testHostProcessIsolation();
  testSandboxFrontend();
  console.log('PASS plugin auth/content/budget/compat/host-process/sandbox extensions');
})().catch((error) => { console.error('FAIL', error); process.exit(1); });
