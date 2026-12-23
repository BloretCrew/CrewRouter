'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  TEMPLATE_KINDS,
  sizeOf,
  outPricePerMillion,
  buildCatalog,
  strongest,
  cheapest,
  classifierFor,
  templatesOf,
  makeTemplate,
  bareModel,
} = require('../utils/shortcut-route-templates');

function model(id, opts = {}) {
  return {
    id,
    name: opts.name || id,
    provider: opts.provider || 'p1',
    upstream_model_id: opts.upstream || id,
    output_price_per_1k_tokens: opts.out != null ? opts.out / 1000 : 0,
    reference_output_price_per_1k_tokens: opts.refOut != null ? opts.refOut / 1000 : 0,
    release_date: opts.released || null,
    reasoning: opts.reasoning ?? null,
    supports_images: opts.images ?? null,
  };
}
function provider(id, opts = {}) {
  return { id, name: opts.name || id, billing_kind: opts.billing || '', maker: opts.maker === true };
}

const MODELS = [
  model('kimi-k3', { provider: 'p1', out: 10, released: '2026-06-01', images: true }),
  model('claude-haiku-4.5', { provider: 'p2', out: 1.25, released: '2025-10-15' }),
  model('deepseek-v4-flash', { provider: 'p3', out: 0.6, released: '2026-03-01' }),
  model('gpt-4.1', { provider: 'p2', out: 8, released: '2025-04-14' }),
  model('muse-ember-1.1', { provider: 'p4', out: 9, released: '2026-02-01' }),
  model('embed-v4', { provider: 'p1', out: 0.1 }),
];
const PROVIDERS = [
  provider('p1', { billing: 'plan' }),
  provider('p2', { billing: 'payg' }),
  provider('p3', { billing: 'payg' }),
  provider('p4', { billing: 'payg' }),
];

test('尺寸词与参数量判定小/极小模型', () => {
  assert.deepEqual(sizeOf('gpt-5-mini'), { small: true, tiny: false });
  assert.deepEqual(sizeOf('gemini-2.5-flash-lite'), { small: true, tiny: true });
  assert.deepEqual(sizeOf('some-8b-instruct'), { small: true, tiny: true });
  assert.deepEqual(sizeOf('claude-opus-4'), { small: false, tiny: false });
  assert.equal(bareModel('openai/gpt-4.1'), 'gpt-4.1');
});

test('输出价换算每百万 token，参考价兜底', () => {
  assert.equal(outPricePerMillion({ output_price_per_1k_tokens: 0.01 }), 10);
  assert.equal(outPricePerMillion({ output_price_per_1k_tokens: 0, reference_output_price_per_1k_tokens: 0.008 }), 8);
  assert.equal(outPricePerMillion({}), 0);
});

test('nonChat 模型被剔除出目录', () => {
  const catalog = buildCatalog(MODELS, PROVIDERS);
  assert.ok(!catalog.some(m => m.id === 'embed-v4'));
});

test('strongest 排序：旗舰价优先、更新发布优先、价格更贵优先', () => {
  const catalog = buildCatalog(MODELS, PROVIDERS);
  const strong = strongest(catalog);
  assert.equal(strong[0].id, 'kimi-k3');
  assert.ok(strong.some(m => m.id === 'gpt-4.1'));
});

test('cheapest 选择便宜模型并按非 tiny / 更新 / 更贵排序', () => {
  const catalog = buildCatalog(MODELS, PROVIDERS);
  const best = strongest(catalog)[0];
  const cheap = cheapest(catalog, best);
  assert.ok(cheap.length > 0);
  assert.ok(cheap.every(m => m.id !== best.id));
  // 便宜里最能打的：deepseek-v4-flash 更新且比 haiku 便宜但两者都符合同档，按发布更新排前
  assert.equal(cheap[0].id, 'deepseek-v4-flash');
});

test('six templates: steady/plan/fast 每个供应商取最强模型，最多三个', () => {
  const catalog = buildCatalog(MODELS, PROVIDERS);
  const steady = makeTemplate('steady', catalog);
  assert.equal(steady.group.routing, 'order');
  assert.equal(steady.group.members.length, 3);
  assert.equal(new Set(steady.group.members.map(id => catalog.find(c => c.id === id).providerId)).size, 3);

  const plan = makeTemplate('plan', catalog);
  assert.equal(plan.group.members[0], 'kimi-k3');
  assert.equal(plan.group.members.length, 3);

  const fast = makeTemplate('fast', catalog);
  assert.equal(fast.group.routing, 'fastest');
});

test('even 取同一上游模型在多个供应商的条目并 rotate', () => {
  const ms = [
    model('p1/kimi', { provider: 'p1', upstream: 'kimi-k3', out: 10 }),
    model('p2/kimi', { provider: 'p2', upstream: 'kimi-k3', out: 10 }),
    model('p3/kimi', { provider: 'p3', upstream: 'kimi-k3', out: 10 }),
  ];
  const catalog = buildCatalog(ms, PROVIDERS);
  const even = makeTemplate('even', catalog);
  assert.equal(even.group.routing, 'rotate');
  assert.equal(even.group.members.length, 3);
});

test('smart 模板：强+便宜成员、compact/images/intent 规则与分类器', () => {
  const catalog = buildCatalog(MODELS, PROVIDERS);
  const smart = makeTemplate('smart', catalog);
  assert.deepEqual(smart.group.members, ['kimi-k3', 'deepseek-v4-flash']);
  assert.equal(smart.group.routing, 'order');
  const rules = smart.group.rules;
  assert.ok(rules.some(r => r.compact && r.use === 'deepseek-v4-flash'));
  assert.ok(rules.some(r => r.images && r.use === 'kimi-k3'));
  assert.ok(rules.some(r => r.intent === smart.group.rules.find(x => x.intent)?.intent && r.use === 'kimi-k3'));
  assert.ok(rules.some(r => r.intent && r.use === 'deepseek-v4-flash'));
  assert.ok(smart.group.classifier);
  // 最便宜的“非推理”模型当分类器
  assert.equal(classifierFor(catalog, catalog.find(c => c.id === 'deepseek-v4-flash')).startsWith('deepseek'), true);
});

test('thrifty 模板：便宜模型优先，高推理和图片时交给最强', () => {
  const catalog = buildCatalog(MODELS, PROVIDERS);
  const thrifty = makeTemplate('thrifty', catalog);
  assert.equal(thrifty.group.members[0], 'deepseek-v4-flash');
  assert.ok(thrifty.group.members.includes('kimi-k3'));
  assert.ok(thrifty.group.rules.some(r => r.effort === 'high' && r.use === 'kimi-k3'));
});

test('缺项原因：单供应商提示 providers；无便宜模型提示 cheap；无套餐提示 plan', () => {
  const single = buildCatalog([model('solo', { provider: 'p1', out: 10 })], [provider('p1')]);
  assert.equal(makeTemplate('steady', single).need, 'providers');
  assert.equal(makeTemplate('plan', single).need, 'plan');
  assert.equal(makeTemplate('even', single).need, 'providers');
  const onlyStrong = buildCatalog([model('strong-a', { provider: 'p1', out: 10 }), model('strong-b', { provider: 'p2', out: 12 })], PROVIDERS);
  assert.equal(makeTemplate('smart', onlyStrong).need, 'cheap');
});

test('templatesOf 返回固定六个模板', () => {
  const catalog = buildCatalog(MODELS, PROVIDERS);
  const list = templatesOf(catalog);
  assert.deepEqual(list.map(t => t.kind), TEMPLATE_KINDS);
});
