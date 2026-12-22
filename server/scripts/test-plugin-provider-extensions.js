'use strict';

// 验证插件供应商扩展注册表、host 权限门控、端点/请求策略/代理解析/模型列表/价格解析/密钥刷新/模型测试/保存路由接入。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const registry = require('../utils/provider-extension-registry');

function resetAll() {
  registry.reset();
}
function cleanupPlugin(pluginId) {
  return registry.unregisterPlugin(pluginId);
}

async function testRegistry() {
  resetAll();
  let out = registry.registerFormat({
    pluginId: 'p1',
    name: 'demo_fmt',
    label: 'Demo Format',
    description: 'desc',
    buildUrl: () => 'https://api.example.com/demo',
    encodeRequest: ir => ({ model: ir.model }),
    decodeResponse: body => ({ content: String(body?.text || '') }),
  });
  assert.equal(out.value, 'demo_fmt');
  assert.equal(registry.isRegisteredFormat('demo_fmt'), true);
  assert.equal(registry.isSupportedFormat('demo_fmt'), true);
  assert.equal(registry.isSupportedFormat('openai'), true);
  assert.equal(registry.isSupportedFormat('not_exist'), false);
  assert.throws(() => registry.registerFormat({ pluginId: 'p1', name: 'openai', buildUrl() {}, encodeRequest() {}, decodeResponse() {} }), /内置格式冲突/);
  assert.throws(() => registry.registerFormat({ pluginId: 'p2', name: 'demo_fmt', buildUrl() {}, encodeRequest() {}, decodeResponse() {} }), /已被其他插件占用/);
  assert.throws(() => registry.registerFormat({ pluginId: 'p1', name: 'bad_fmt', buildUrl() {}, encodeRequest() {}, decodeResponse() {}, authHeaders: 'nope' }), /authHeaders 必须是函数/);
  assert.equal(registry.isRegisteredFormat('bad_fmt'), false);
  assert.throws(() => registry.registerKeyMode({ pluginId: 'p1', name: 'km', fetch: 'x' }), /需要 fetch 函数/);
  registry.registerKeyMode({ pluginId: 'p1', name: 'demo_key', label: 'Demo Key', fetch: async () => ({ key: 'k' }) });
  registry.registerModelSource({ pluginId: 'p1', name: 'demo_models', fetch: async () => ({ models: [] }) });
  registry.registerBillingRateParser({ pluginId: 'p1', name: 'demo_prices', parse: async () => ({ quotes: [] }) });
  registry.registerProxyResolver({ pluginId: 'p1', name: 'demo_proxy', resolve: async () => [] });
  registry.registerCredentialImporter({ pluginId: 'p1', name: 'demo_creds', parse: async () => ({}) });
  assert.equal(registry.isRegisteredKeyMode('demo_key'), true);
  assert.equal(registry.isRegisteredModelSource('demo_models'), true);
  assert.equal(registry.isRegisteredBillingRateParser('demo_prices'), true);
  assert.equal(registry.isRegisteredProxyResolver('demo_proxy'), true);
  assert.equal(registry.isRegisteredCredentialImporter('demo_creds'), true);
  assert.equal(registry.listFormats().some(i => i.value === 'demo_fmt' && i.pluginId === 'p1'), true);
  assert.equal(registry.getFormat('demo_fmt').buildUrl({ base_url: 'https://x' }, 'm'), 'https://api.example.com/demo');
  assert.equal(cleanupPlugin('p1'), 6);
  assert.equal(registry.isRegisteredFormat('demo_fmt'), false);
  assert.equal(registry.isRegisteredKeyMode('demo_key'), false);
  assert.equal(registry.listKeyModes().length, 0);
}

function testHostPermissionGating() {
  const source = fs.readFileSync(path.join(__dirname, '../plugins/host.js'), 'utf8');
  assert.match(source, /perms\.has\('provider:register'\)/);
  for (const fn of ['registerKeyMode', 'registerModelSource', 'registerBillingRateParser', 'registerProxyResolver', 'registerCredentialImporter']) {
    assert.match(source, new RegExp(`ctx\\.${fn} =`), `host 应暴露 ${fn}`);
  }
  assert.match(source, /typeof definitionOrClass\.buildUrl !== 'function'/);
  assert.match(source, /extensionRegistry\.registerFormat/);
}

function testEndpointsAndPolicy() {
  const endpoints = require('../utils/provider-endpoints');
  const requestPolicy = require('../utils/request-policy');
  const extensionHelperSource = fs.readFileSync(path.join(__dirname, '../utils/provider-endpoints.js'), 'utf8');
  assert.match(extensionHelperSource, /function isPluginFormat/);
  assert.match(extensionHelperSource, /function isSupportedFormat/);
  resetAll();
  registry.registerFormat({
    pluginId: 'p1',
    name: 'wire_demo',
    buildUrl: () => 'https://api.example.com/wire',
    authHeaders: provider => ({ 'X-Demo-Key': provider.api_key || '', Authorization: 'Bearer ' + (provider.api_key || '') }),
    encodeRequest: ir => ir,
    decodeResponse: b => b,
  });
  assert.equal(endpoints.normalizeFormat('wire_demo'), 'wire_demo');
  assert.equal(endpoints.isSupportedFormat('wire_demo'), true);
  assert.equal(endpoints.isPluginFormat('wire_demo'), true);
  assert.deepEqual(requestPolicy.buildAuthHeaders('wire_demo', 'abc', { api_key: 'abc' }), {
    'X-Demo-Key': 'abc',
    Authorization: 'Bearer abc',
  });
  assert.deepEqual(requestPolicy.buildAuthHeaders('openai', 'abc', {}), { Authorization: 'Bearer abc' });
  cleanupPlugin('p1');
  assert.equal(endpoints.isSupportedFormat('wire_demo'), false);
}

function testBridgePluginFormat() {
  const bridge = require('../gateway/bridge-proxy');
  resetAll();
  registry.registerFormat({
    pluginId: 'p1',
    name: 'wire_demo',
    buildUrl: (provider, model, options) => `${provider.base_url}/wire/${model}${options.stream ? '/stream' : ''}`,
    authHeaders: provider => ({ 'X-Demo-Key': provider.api_key || '' }),
    encodeRequest: (ir, { stream }) => ({ model: ir.model, messages: ir.messages, stream: !!stream }),
    decodeResponse: body => ({ choices: [{ message: { role: 'assistant', content: body.text } }], usage: body.usage }),
    decodeStreamEvent: event => ({ delta: event.delta || '', finishReason: event.done ? 'stop' : null }),
  });
  const format = bridge.pluginFormatFor('wire_demo');
  assert.ok(format && typeof format.buildUrl === 'function');
  assert.equal(bridge.pluginFormatFor('openai'), null);
  const url = format.buildUrl({ base_url: 'https://api.example.com/v1' }, 'm1', { stream: true });
  assert.equal(url, 'https://api.example.com/v1/wire/m1/stream');
  const encoded = format.encodeRequest({ model: 'm1', messages: [] }, { stream: true });
  assert.equal(encoded.stream, true);
  assert.equal(format.authHeaders({ api_key: 'k' })['X-Demo-Key'], 'k');
  const decoded = format.decodeResponse({ text: 'hi', usage: { prompt_tokens: 1 } });
  assert.equal(decoded.choices[0].message.content, 'hi');
  cleanupPlugin('p1');
}

async function testGatewayKeyMode() {
  resetAll();
  registry.registerKeyMode({ pluginId: 'p1', name: 'demo_key', fetch: async () => ({ key: 'plugin-key', expiresIn: 60 }) });
  const keyRefresher = require('../key-refresher');
  assert.equal(typeof keyRefresher, 'object');
  // key-fallback 动态模式识别插件 keyMode（直接测源码导出行为：未注册时按固定 Key）
  const fallbackSource = fs.readFileSync(path.join(__dirname, '../routes/gateway/key-fallback.js'), 'utf8');
  assert.match(fallbackSource, /providerExtensionRegistry\.isRegisteredKeyMode/);
  cleanupPlugin('p1');
}

function testModelTestSource() {
  const source = fs.readFileSync(path.join(__dirname, '../utils/model-test.js'), 'utf8');
  assert.match(source, /providerExtensionRegistry\.getFormat/);
  assert.match(source, /buildTestUrl/);
  assert.match(source, /buildTestBody/);
  assert.match(source, /parseTestResponse/);
  assert.match(source, /p\.key_mode/);
  assert.match(source, /p\.proxy_resolver/);
  assert.match(source, /ensureFreshKey/);
}

function testProviderAccountsSource() {
  const source = fs.readFileSync(path.join(__dirname, '../routes/admin/provider-accounts.js'), 'utf8');
  assert.match(source, /provider_extension_registry|provider-extension-registry/);
  assert.match(source, /model_source/);
  assert.match(source, /billing_rates_parser/);
  assert.match(source, /proxy_resolver/);
  assert.match(source, /isRegisteredKeyMode/);
  assert.match(source, /isSupportedFormat/);
  assert.match(source, /ALTER COLUMN key_mode TYPE VARCHAR\(64\)/);
}

function testPluginRoutesEndpoint() {
  const source = fs.readFileSync(path.join(__dirname, '../routes/plugins.js'), 'utf8');
  assert.match(source, /\/provider-extensions/);
  assert.match(source, /listFormats/);
  assert.match(source, /listKeyModes/);
  assert.match(source, /listModelSources/);
  assert.match(source, /listBillingRateParsers/);
  assert.match(source, /listProxyResolvers/);
  assert.match(source, /listCredentialImporters/);
  const registrySource = fs.readFileSync(path.join(__dirname, '../plugins/registry.js'), 'utf8');
  assert.match(registrySource, /provider-extension-registry/);
  assert.match(registrySource, /unregisterPlugin/);
}

function testAdminUiSource() {
  const proxy = fs.readFileSync(path.join(__dirname, '../../public/js/admin/providers-03-proxy.js'), 'utf8');
  assert.match(proxy, /provider-extensions/);
  assert.match(proxy, /providerModelSource/);
  assert.match(proxy, /providerBillingRatesParser/);
  assert.match(proxy, /providerProxyResolver/);
  assert.match(proxy, /_isDynamicKeyMode/);
  const html = fs.readFileSync(path.join(__dirname, '../../public/pages/admin.html'), 'utf8');
  assert.match(html, /data-cr-slot="admin-providers:form"/);
  assert.match(html, /id="providerModelSource"/);
  assert.match(html, /id="providerBillingRatesParser"/);
  assert.match(html, /id="providerProxyResolver"/);
  const runtime = fs.readFileSync(path.join(__dirname, '../../public/js/plugin-runtime.js'), 'utf8');
  assert.match(runtime, /CrewPluginRuntime/);
  assert.match(runtime, /sl\.entry/);
}

(async () => {
  await testRegistry();
  testHostPermissionGating();
  testEndpointsAndPolicy();
  testBridgePluginFormat();
  await testGatewayKeyMode();
  testModelTestSource();
  testProviderAccountsSource();
  testPluginRoutesEndpoint();
  testAdminUiSource();
  console.log('PASS plugin provider extensions: registry, permission gating, endpoints, bridge, key mode, model test, save route, admin UI');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
