'use strict';
/**
 * 插件全链路扩展契约测试（阶段二~七）
 * 覆盖：供应商扩展注册表新增分类、额度方式配置字段/归一化、插件工具注册表、
 * 掩码插件规则缓存、插件事件白名单、manifest 新字段、钩子统计、数据读取扩展。
 */
const assert = require('assert');

(async () => {
  const ext = require('../utils/provider-extension-registry');
  const okHealth = ext.registerHealthCheck({ pluginId: 'full-line', name: 'hc_one', check: async () => ({ ok: true, latency_ms: 5 }) });
  assert.strictEqual(okHealth.name, 'hc_one');
  assert.strictEqual(ext.getHealthCheck('hc_one').pluginId, 'full-line');
  assert.ok(ext.isRegisteredHealthCheck('hc_one'));
  const retry = ext.registerRetryPolicy({ pluginId: 'full-line', name: 'retry_one', decide: () => false });
  assert.strictEqual(retry.name, 'retry_one');
  const classifier = ext.registerErrorClassifier({ pluginId: 'full-line', name: 'cls_one', classify: () => ({ category: 'rate_limit', retryable: true, type: 'rate_limit' }) });
  assert.strictEqual(classifier.name, 'cls_one');
  const norm = ext.registerModelNormalizer({ pluginId: 'full-line', name: 'norm_one', normalize: m => ({ ...m, tag: 'x' }) });
  assert.strictEqual(norm.name, 'norm_one');
  const price = ext.registerPriceOverride({ pluginId: 'full-line', name: 'price_one', apply: q => ({ ...q, input: 1 }) });
  assert.strictEqual(price.name, 'price_one');
  const exporter = ext.registerCredentialExporter({ pluginId: 'full-line', name: 'exp_one', export: p => ({ keys: [p.api_key ? 'present' : 'absent'] }) });
  assert.strictEqual(exporter.name, 'exp_one');
  const keyCheck = ext.registerKeyCheck({ pluginId: 'full-line', name: 'kc_one', check: async () => ({ ok: true }) });
  assert.strictEqual(keyCheck.name, 'kc_one');
  // 分类 / provider 维度查询
  const providerRow = { health_check: 'hc_one', retry_policy: 'retry_one', error_classifier: 'cls_one', model_normalizer: 'norm_one', price_override: 'price_one', credential_exporter: 'exp_one', key_check: 'kc_one' };
  assert.strictEqual(ext.getForProvider('healthChecks', providerRow).name, 'hc_one');
  assert.strictEqual(ext.getForProvider('retryPolicies', providerRow).decide(), false);
  assert.strictEqual((await ext.getForProvider('keyChecks', providerRow).check()).ok, true);
  // 错误分类器/重试策略在宿主判定链生效
  const { classifyRequestError } = require('../utils/request-policy');
  const classified = classifyRequestError({ status: 429, provider: providerRow });
  assert.strictEqual(classified.category, 'rate_limit');
  const { canRetryUpstreamError } = require('../utils/upstream-retry-policy');
  assert.strictEqual(canRetryUpstreamError({ status: 500 }, { provider: providerRow }), false);

  // 额度方式：配置字段校验、默认阈值与归一化
  const quota = require('../utils/quota-mode-registry');
  const reg = quota.register({
    pluginId: 'full-line', mode: 'full_line_quota', label: 'Full', perKey: true,
    configFields: [
      { key: 'endpoint', type: 'string', required: true, label: 'Endpoint' },
      { key: 'timeout', type: 'integer', default: 10, min: 1, max: 60 },
      { key: 'enabled', type: 'boolean', default: true },
    ],
    defaultThreshold: 5, scheduleInterval: 900,
    normalize: raw => ({ remaining: Number(raw.left), windows: raw.windows || [] }),
    fetch: async () => ({ left: 3 }),
  });
  assert.deepStrictEqual(reg, { mode: 'full_line_quota', label: 'Full', description: '', perKey: true });
  const modes = quota.listPluginQuotaModes();
  const mode = modes.find(m => m.value === 'full_line_quota');
  assert.ok(mode, 'listPluginQuotaModes 应包含插件方式');
  assert.strictEqual(mode.configFields.length, 3);
  assert.strictEqual(mode.defaultThreshold.remaining, 5);
  assert.strictEqual(mode.scheduleInterval, 900);
  assert.ok(quota.validateConfig({}, mode.configFields).includes('endpoint'));
  assert.strictEqual(quota.validateConfig({ endpoint: 'https://x' }, mode.configFields), null);
  const withDefaults = quota.applyConfigDefaults({ endpoint: 'https://x' }, mode.configFields);
  assert.strictEqual(withDefaults.timeout, 10);
  assert.strictEqual(withDefaults.enabled, true);

  // 工具注册表
  const tools = require('../utils/plugin-tool-registry');
  tools.register({ pluginId: 'full-line', name: 'full_line_echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, handler: async args => ({ text: args.text }) });
  assert.strictEqual(tools.isPluginTool('full_line_echo'), true);
  const toolResult = await tools.execute('full_line_echo', { text: 'hi' }, { userId: 1 });
  assert.deepStrictEqual(toolResult, { text: 'hi' });
  const invalid = await tools.execute('full_line_echo', { text: 123 }, { userId: 1 });
  assert.strictEqual(invalid.code, 'invalid_arguments');

  // 掩码插件规则（注册与注销后缓存即时失效）
  const maskingRules = require('../utils/masking/rules');
  maskingRules.clearPluginRules();
  const mask = require('../utils/masking/mask');
  const sample = 'value=SK-FULLLINE-1234567890 end';
  const optA = mask.buildOptions({ secrets: true, pluginRules: true });
  const optB = mask.buildOptions({ secrets: true, pluginRules: true });
  const before = mask.maskText(sample, optA, { hits: [], blocked: false });
  maskingRules.registerPluginRule({ pluginId: 'full-line', name: 'full_line_key', kind: 'custom_secret', prefix: 'SK-FULLLINE-' });
  const optC = mask.buildOptions({ secrets: true, pluginRules: true });
  const after = mask.maskText(sample, optC, { hits: [], blocked: false });
  assert.notStrictEqual(before, after, '注册插件掩码规则后应立即生效');
  assert.ok(after.includes('[REDACTED') || after !== sample, '插件规则应命中并脱敏');
  maskingRules.unregisterPluginRules('full-line');

  // 事件白名单
  const events = require('../plugins/events');
  const published = events.publish('apikey.rotated.v1', { keyId: 1, keyPrefix: 'sk-abc', userId: 2, secret: 'leak' });
  assert.ok(published.payload);
  assert.strictEqual('secret' in published.payload, false);

  // manifest 新字段与钩子快照统计
  const host = require('../plugins/host');
  assert.strictEqual(host.validateManifest({ id: 'full-line', name: 'FL', slots: [{ name: 'page:top', page: 'page', position: 'top', render: 'r', priority: 1, when: "area === 'admin'" }], menus: [{ id: 'm1', label: 'M' }], commands: [{ id: 'c1', title: 'C' }], dependsOn: [{ id: 'example-hello' }] }), null);
  assert.ok(host.validateManifest({ id: 'full-line', name: 'FL', slots: [{ render: 'r' }] }), 'slots 缺少定位信息应被拒绝');
  assert.ok(host.validateManifest({ id: 'full-line', name: 'FL', menus: [{ id: 'Bad ID', label: 'M' }] }), 'menus id 不合法应被拒绝');
  const hooks = require('../plugins/hooks');
  hooks.resetStats();
  hooks.subscribe('full-line', 'policy:preCheck', async () => ({}));
  await hooks.apply('policy:preCheck', {}, {});
  const stats = hooks.stats();
  assert.ok(stats['policy:preCheck'] && stats['policy:preCheck'].calls >= 1);
  assert.strictEqual(hooks.snapshot('policy:preCheck').length, 1);

  // 注册表清理
  ext.unregisterPlugin('full-line');
  assert.strictEqual(ext.getHealthCheck('hc_one'), null);
  assert.strictEqual(ext.isRegisteredRetryPolicy('retry_one'), false);
  quota.unregisterPlugin('full-line');
  assert.strictEqual(quota.getQuotaMode('full_line_quota'), null);
  tools.unregisterPlugin('full-line');
  assert.strictEqual(tools.isPluginTool('full_line_echo'), false);
  maskingRules.unregisterPluginRules('full-line');
  console.log('PASS full-line plugin extensions: registries, quota config, tools, masking cache, events, manifest');
})().catch(error => { console.error('FAIL', error); process.exit(1); });
