'use strict';

const assert = require('node:assert/strict');
const registry = require('../utils/quota-mode-registry');
const host = require('../plugins/host');
const { queryProviderQuota, queryProviderQuotaPerKey } = require('../utils/provider-quota');
const history = require('../utils/provider-quota-history');

async function main() {
  registry.resetQuotaModes();

  // 宿主按权限挂载 ctx.registerQuotaMode；无权限不暴露
  const subscriptions = [];
  const hooksBus = { subscribe(...args) { subscriptions.push(args); } };
  const plain = host.buildContext({ id: 'quota-deny', manifest: { permissions: ['storage'] }, config: {} }, hooksBus, 'test');
  assert.equal(plain.registerQuotaMode, undefined, '无 quota:register 不应暴露 registerQuotaMode');
  const ctx = host.buildContext({ id: 'quota-demo', manifest: { permissions: ['quota:register'] }, config: {} }, hooksBus, 'test');
  assert.equal(typeof ctx.registerQuotaMode, 'function', 'quota:register 应暴露 registerQuotaMode');

  // 注册校验：非函数、非法名称、与内置冲突、跨插件冲突
  assert.throws(() => ctx.registerQuotaMode({ mode: 'demo' }), /fetch/);
  assert.throws(() => ctx.registerQuotaMode({ mode: 'Bad Name', fetch: async () => ({}) }), /方式名无效/);
  assert.throws(() => ctx.registerQuotaMode({ mode: 'deepseek', fetch: async () => ({}) }), /内置方式冲突/);

  const registered = ctx.registerQuotaMode({
    mode: 'demo_quota',
    label: '演示额度',
    description: '测试插件额度查询方式',
    perKey: true,
    fetch: async (provider, options) => {
      assert.ok(options && 'signal' in options, '插件 fetch 应收到 signal 选项');
      const key = String(provider.api_key || '');
      if (key === 'bad-key') throw new Error('上游失败');
      return {
        planName: 'Demo',
        unit: 'balance',
        total: 100,
        used: 40,
        remaining: 60,
        periods: [],
        extra: '',
      };
    },
  });
  assert.deepEqual(registered, { mode: 'demo_quota', label: '演示额度', description: '测试插件额度查询方式', perKey: true });
  assert.equal(registry.isKnownQuotaMode('demo_quota'), true);
  assert.equal(registry.isPerKeyQuotaMode('demo_quota'), true);
  assert.equal(registry.isKnownQuotaMode('not_registered_mode'), false);
  assert.deepEqual(registry.listPluginQuotaModes().map(item => item.value), ['demo_quota']);

  // 其他插件不能覆盖同名方式
  const other = host.buildContext({ id: 'quota-other', manifest: { permissions: ['quota:register'] }, config: {} }, hooksBus, 'test');
  assert.throws(() => other.registerQuotaMode({ mode: 'demo_quota', fetch: async () => ({}) }), /其他插件占用/);

  // 单供应商：成功、插件抛错、isValid:false、未注册方式提示、内置方式不受影响
  const okResult = await queryProviderQuota({ name: 'Demo Provider', quota_mode: 'demo_quota', base_url: 'https://example.invalid', api_key: 'good-key' });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.quota.remaining, 60);
  assert.equal(okResult.quota.providerType, 'demo_quota');
  const errResult = await queryProviderQuota({ name: 'Demo Provider', quota_mode: 'demo_quota', base_url: 'https://example.invalid', api_key: 'bad-key' });
  assert.equal(errResult.ok, false);
  assert.match(errResult.error, /上游失败/);
  const unknownResult = await queryProviderQuota({ name: 'Unknown', quota_mode: 'missing_mode', base_url: 'https://example.invalid', api_key: 'k' });
  assert.equal(unknownResult.ok, false);
  assert.equal(unknownResult.status, 400);
  assert.match(unknownResult.error, /未注册/);

  // 多 Key：perKey:true 时逐 Key 查询并聚合
  const seenKeys = [];
  registry.unregisterPlugin('quota-demo');
  ctx.registerQuotaMode({
    mode: 'demo_quota',
    label: '演示额度',
    perKey: true,
    fetch: async (provider) => {
      seenKeys.push(provider.api_key);
      return { planName: 'Demo', unit: 'balance', total: 100, used: 10, remaining: 90, periods: [], extra: '' };
    },
  });
  const perKey = await queryProviderQuotaPerKey({
    name: 'Multi Demo',
    quota_mode: 'demo_quota',
    base_url: 'https://example.invalid',
    api_keys: [{ key: 'key-a', label: 'A' }, { key: 'key-b', label: 'B' }],
  });
  assert.equal(perKey.ok, true);
  assert.equal(perKey.keyCount, 2);
  assert.equal(perKey.keys.length, 2);
  assert.equal(perKey.aggregated.total, 200);
  assert.deepEqual(seenKeys.sort(), ['key-a', 'key-b']);

  // 历史身份：插件 perKey 模式按上游 Key 维度隔离，不再是共享账户
  process.env.CRW_MASTER_KEY = process.env.CRW_MASTER_KEY || 'plugin-quota-mode-test-key';
  const providerRow = {
    id: 'p1', name: 'Demo', quota_mode: 'demo_quota', base_url: 'https://example.invalid',
    api_keys: [{ key: 'key-a' }, { key: 'key-b' }],
  };
  const identityA = history.stableIdentity(providerRow, 'key-a');
  const identityB = history.stableIdentity(providerRow, 'key-b');
  assert.equal(identityA.scope, 'upstream_key');
  assert.notEqual(identityA.identity, identityB.identity);

  // 卸载插件后方式注销：已有供应商查询提示未注册
  assert.equal(registry.unregisterPlugin('quota-demo'), 1);
  assert.equal(registry.isKnownQuotaMode('demo_quota'), false);
  const afterUnload = await queryProviderQuota({ name: 'Demo Provider', quota_mode: 'demo_quota', base_url: 'https://example.invalid', api_key: 'good-key' });
  assert.equal(afterUnload.ok, false);
  assert.match(afterUnload.error, /未注册/);

  console.log('PASS plugin quota mode registry, host permission gating, dispatch, per-key aggregation and unload cleanup');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
