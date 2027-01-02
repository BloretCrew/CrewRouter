'use strict';

// 路由来源透明化：binding_source / bound_model 与 usage plugin_meta.routing 的回归测试。
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { extract } = require('./test-support/gateway-source');

function loadQueueResolver() {
  const context = {
    clientMetaFromReq: (req, metadata = {}) => ({
      requestSource: req?.__source || metadata.requestSource || 'unknown',
    }),
    isHarnessSource: value => ['codex', 'claude_code', 'deepseek_harness', 'blora_agent'].includes(value),
    normalizeRequestSource: value => (value && value !== 'unknown' ? value : null),
    resolveModelQueue: apiUser => {
      const queue = Array.isArray(apiUser?.modelQueue) ? apiUser.modelQueue.filter(Boolean) : [];
      if (queue.length) return queue;
      return apiUser?.currentModelId ? [apiUser.currentModelId] : [];
    },
  };
  vm.createContext(context);
  vm.runInContext(extract('resolveModelQueueForRequest'), context);
  return context.resolveModelQueueForRequest;
}

test('默认 Key 队列：binding_source=key_queue，bound_model 为首位绑定引用', () => {
  const resolve = loadQueueResolver();
  const out = resolve({ modelQueue: ['m1', 'm2'], currentModelId: 'm1' }, { body: {} });
  assert.deepEqual([...out.queue], ['m1', 'm2']);
  assert.equal(out.routing.binding_source, 'key_queue');
  assert.equal(out.routing.bound_model, 'm1');

  const virtual = resolve({ modelQueue: ['virtual/auto-1-fast'], currentModelId: 'virtual/auto-1-fast' }, { body: {} });
  assert.equal(virtual.routing.binding_source, 'key_queue');
  assert.equal(virtual.routing.bound_model, 'virtual/auto-1-fast');
});

test('Harness 单独绑定：binding_source=harness_override 并记录 harness', () => {
  const resolve = loadQueueResolver();
  const out = resolve(
    { modelQueue: ['default-model'], harnessModels: { deepseek_harness: 'harness-model' } },
    { body: { model: 'whatever' }, __source: 'deepseek_harness' }
  );
  assert.deepEqual([...out.queue], ['harness-model']);
  assert.equal(out.harnessOverride, true);
  assert.equal(out.routing.binding_source, 'harness_override');
  assert.equal(out.routing.bound_model, 'harness-model');
  assert.equal(out.routing.harness, 'deepseek_harness');
});

test('请求名映射：binding_source=request_model_binding 并记录请求模型名', () => {
  const resolve = loadQueueResolver();
  const out = resolve(
    {
      modelQueue: ['default-model'],
      requestModelBindings: [{ requestModelName: 'gpt-x', harness: null, modelId: 'mapped-model' }],
      modelAuthorization: { requestModelIds: ['mapped-model'], deniedRequestModelBindings: [] },
    },
    { _requestedModel: 'gpt-x', body: { model: 'gpt-x' } }
  );
  assert.deepEqual([...out.queue], ['mapped-model']);
  assert.equal(out.requestModelOverride, true);
  assert.equal(out.routing.binding_source, 'request_model_binding');
  assert.equal(out.routing.bound_model, 'mapped-model');
  assert.equal(out.routing.request_model_name, 'gpt-x');
});

test('账户级 OAuth：按应用绑定模型队列路由并记录 oauth_authorization_id', () => {
  const resolve = loadQueueResolver();
  const out = resolve(
    { oauthAuthorizationId: 29, keyId: 180, modelQueue: ['bound-model'] },
    { body: { model: 'auto' } }
  );
  assert.deepEqual([...out.queue], ['bound-model']);
  assert.equal(out.oauthAppQueue, true);
  assert.equal(out.routing.binding_source, 'oauth_app_queue');
  assert.equal(out.routing.bound_model, 'bound-model');
  assert.equal(out.routing.oauth_authorization_id, 29);

  const explicit = resolve(
    { oauthAuthorizationId: 29, keyId: 180, modelQueue: ['bound-model', 'other-model'] },
    { body: { model: 'other-model' } }
  );
  assert.deepEqual([...explicit.queue], ['other-model', 'bound-model']);
  assert.equal(explicit.routing.binding_source, 'oauth_app_queue');
  assert.equal(explicit.routing.bound_model, 'other-model');

  const harnessOut = resolve(
    { oauthAuthorizationId: 29, keyId: 180, modelQueue: ['bound-model'], harnessModels: { deepseek_harness: 'harness-model' } },
    { body: { model: 'whatever' }, __source: 'deepseek_harness' }
  );
  assert.deepEqual([...harnessOut.queue], ['harness-model']);
  assert.equal(harnessOut.routing.binding_source, 'harness_override');
  assert.equal(harnessOut.routing.oauth_authorization_id, 29);
});

test('策略覆盖与内部覆盖也带有 binding_source', () => {
  const resolve = loadQueueResolver();
  const policyOut = resolve(
    { modelQueue: ['m1'] },
    { body: {}, policyDecision: { modelQueueOverride: ['m2', 'm3'] } }
  );
  assert.equal(policyOut.routing.binding_source, 'policy_override');
  assert.equal(policyOut.routing.bound_model, 'm2');
  const internal = resolve({ modelQueue: ['m1'], internalModelOverride: true }, { body: { model: 'm9' } });
  assert.equal(internal.routing.binding_source, 'internal_override');
  assert.equal(internal.routing.bound_model, 'm9');
});

test('buildUsagePluginMeta 写入 routing（含实际命中成员）与 shortcut 元数据', async () => {
  const context = {
    pluginMetaFrom: async () => null,
    extractAttribution: () => null,
    classifyCompaction: () => false,
    clientMetaFromReq: () => ({ requestSource: 'unknown' }),
    extractRequestIdentity: () => null,
    classifyRequestSemantics: () => null,
    extractCustomInstructions: () => ({ items: [] }),
    require: () => ({ maskingMeta: () => null }),
  };
  vm.createContext(context);
  vm.runInContext(extract('buildUsagePluginMeta'), context);
  const req = {
    body: {},
    _routingMeta: { binding_source: 'virtual_expand', bound_model: 'virtual/auto-1-fast' },
    _shortcutMeta: { shortcut_id: 's1', strategy: 'fastest', virtual_model_id: 's1' },
    _upstreamAttemptContext: { quotaModel: { id: 'member-1' } },
  };
  const meta = await context.buildUsagePluginMeta({}, null, null, req);
  assert.deepEqual({ ...meta.routing }, {
    binding_source: 'virtual_expand',
    bound_model: 'virtual/auto-1-fast',
    selected_model: 'member-1',
  });
  assert.equal(meta.shortcut.strategy, 'fastest');
  assert.equal(meta.shortcut.requestedMember, 'member-1');
  // 没有 routing 元数据时不写入该键
  const plain = await context.buildUsagePluginMeta({}, null, null, { body: {} });
  assert.equal(plain, null);
});
