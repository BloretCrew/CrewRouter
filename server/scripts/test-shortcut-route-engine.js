'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  groupIdFromRef,
  groupRefName,
  slugify,
  normalizeMembersInput,
  groupFromRow,
  picksOf,
  followTemplate,
  validateGroupInput,
  followsAfter,
  orderMembers,
  buildRuleContext,
  isNewTurn,
  lastUserText,
  effortFromBody,
  messagesContainImage,
  getTurnLock,
  setTurnLock,
  clearTurnLocks,
  invalidateTurnLocksForGroup,
  expandGroup,
  resetStrategyState,
  estimateSpeedMs,
} = require('../utils/shortcut-route-engine');
const {
  normalizeRule,
  matchRule,
  timeWindowHolds,
  intentsOf,
} = require('../utils/shortcut-route-rules');

function fakeDb({ rows = [], rotateStart = 0, speeds = {} } = {}) {
  let cursor = rotateStart;
  return {
    calls: [],
    async query(sql, params) {
      this.calls.push({ sql, params });
      if (/FROM models m/.test(sql)) return { rows };
      if (/rotate_cursor = rotate_cursor \+ 1/.test(sql)) {
        cursor += 1;
        return { rows: [{ rotate_cursor: cursor }] };
      }
      if (/UPDATE routing_groups SET rotate_cursor = \$2/.test(sql)) return { rows: [] };
      if (/FROM usage_records/.test(sql)) {
        const ids = params[0] || [];
        return {
          rows: ids.filter(id => speeds[id]).map(id => ({
            model_id: id,
            ttft: speeds[id].ttft,
            tps: speeds[id].tps,
          })),
        };
      }
      return { rows: [] };
    },
  };
}

// 模拟 loadUserCatalog 结果：两个供应商六个模型
const CATALOG_ROWS = [
  { id: 'm-strong', name: 'Kimi K3.1 Pro', provider: 'p1', upstream_model_id: 'kimi-k3.1-pro', enabled: true, series: 'kimi',
    output_price_per_1k_tokens: 0.01, reference_output_price_per_1k_tokens: 0, release_date: '2026-06-01', reasoning: null, supports_images: true,
    provider_row_id: 'p1', provider_name: 'Plan 厂商', provider_enabled: true, billing_kind: 'plan', models_dev_provider_id: '' },
  { id: 'm-haiku', name: 'Claude Haiku 4.5', provider: 'p2', upstream_model_id: 'claude-haiku-4.5', enabled: true, series: 'claude',
    output_price_per_1k_tokens: 0.00125, reference_output_price_per_1k_tokens: 0, release_date: '2025-10-15', reasoning: null, supports_images: null,
    provider_row_id: 'p2', provider_name: '按量厂商', provider_enabled: true, billing_kind: 'payg', models_dev_provider_id: '' },
  { id: 'm-flash', name: 'DeepSeek V4 Flash', provider: 'p2', upstream_model_id: 'deepseek-v4-flash', enabled: true, series: 'deepseek',
    output_price_per_1k_tokens: 0.0006, reference_output_price_per_1k_tokens: 0, release_date: '2026-03-01', reasoning: null, supports_images: false,
    provider_row_id: 'p2', provider_name: '按量厂商', provider_enabled: true, billing_kind: 'payg', models_dev_provider_id: '' },
];

function groupOf(overrides = {}) {
  return groupFromRow({
    id: 'g1', user_id: 1, name: '测试组', note: '', enabled: true, routing: 'order',
    members: [{ model_id: 'm-strong', enabled: true, weight: 1 }, { model_id: 'm-flash', enabled: true, weight: 1 }],
    rules: [], classifier_model_id: '', template: '', rotate_cursor: 0, ...overrides,
  });
}

test('group/<id> 请求名解析与生成', () => {
  assert.equal(groupIdFromRef('group/abc'), 'abc');
  assert.equal(groupIdFromRef('GROUP/abc'), 'abc');
  assert.equal(groupIdFromRef('model-x'), '');
  assert.equal(groupRefName('abc'), 'virtual/abc');
  assert.equal(slugify('My Smart Group!'), 'my-smart-group');
  assert.equal(slugify('全部中文'), '');
});

test('成员规范化：去重、权重下限 1、至少一个成员', () => {
  assert.equal(normalizeMembersInput([]).error, '路由组至少需要 1 个成员');
  assert.equal(normalizeMembersInput(['a', 'a']).error, '成员重复: a');
  const ok = normalizeMembersInput(['a', { model_id: 'b', enabled: false, weight: 0 }]);
  assert.deepEqual(ok.members, [
    { model_id: 'a', enabled: true, weight: 1 },
    { model_id: 'b', enabled: false, weight: 1 },
  ]);
});

test('validateGroupInput：名称、路由方式、成员可用性、规则目标', () => {
  const catalog = [{ id: 'm-strong' }, { id: 'm-flash' }];
  assert.equal(validateGroupInput({ name: '', members: ['m-strong'] }).error, '分组名称不能为空');
  assert.match(validateGroupInput({ name: 'x', routing: 'nope', members: ['m-strong'] }).error, /路由方式/);
  assert.match(validateGroupInput({ name: 'x', members: ['m-strong', 'missing'] }, { catalog }).error, /不存在/);
  assert.match(validateGroupInput({ name: 'x', members: ['m-strong'], rules: [{ use: 'm-flash', compact: true }] }, { catalog }).error, /不在组里/);
  const ok = validateGroupInput({
    name: '智能分流', members: ['m-strong', 'm-flash'],
    rules: [{ use: 'm-flash', compact: true }], classifier: 'm-flash',
  }, { catalog });
  assert.equal(ok.error, undefined);
  assert.equal(ok.group.routing, 'order');
  assert.equal(ok.group.rules.length, 1);
});

test('规则规范化与匹配：compact/images/effort/tokens/agents/time/intent', () => {
  assert.ok(normalizeRule({ compact: true }, ['a']).error.includes('目标成员'));
  assert.ok(normalizeRule({ use: 'a' }, ['a']).error.includes('至少需要一个匹配条件'));
  assert.ok(normalizeRule({ use: 'a', effort: 'bad' }, ['a']).error.includes('effort'));
  const multi = normalizeRule({ use: 'a', more: ['b', 'a'], images: true }, ['a', 'b']);
  assert.deepEqual(multi.rule, { use: 'a', more: ['b'], images: true });

  const rules = [
    { use: 'cheap', compact: true },
    { use: 'strong', images: true },
    { use: 'strong', effort: 'high' },
    { use: 'long', tokens: 5000 },
    { use: 'claude', agents: ['claude-code'] },
    { use: 'strong', intent: 'hard' },
  ];
  assert.equal(matchRule(rules, { compact: true }).use, 'cheap');
  assert.equal(matchRule(rules, { compact: true, images: true }).use, 'cheap');
  assert.equal(matchRule(rules, { images: true }).use, 'strong');
  assert.equal(matchRule(rules, { effort: 'low' }), null);
  assert.equal(matchRule(rules, { effort: 'high' }).use, 'strong');
  assert.equal(matchRule(rules, { tokens: 6000 }).use, 'long');
  assert.equal(matchRule(rules, { tokens: 100 }), null);
  assert.equal(matchRule(rules, { agent: 'claude-code' }).use, 'claude');
  assert.equal(matchRule(rules, { agent: 'cursor' }), null);
  assert.equal(matchRule(rules, { intent: 'hard' }).use, 'strong');
  assert.equal(matchRule(rules, { intent: 'easy' }), null);
  assert.deepEqual(intentsOf(rules), ['hard']);
});

test('第一条完整匹配：多个条件需同时满足才命中', () => {
  const rules = [
    { use: 'a', compact: true, images: true },
    { use: 'b', compact: true },
  ];
  assert.equal(matchRule(rules, { compact: true }).use, 'b');
  assert.equal(matchRule(rules, { compact: true, images: true }).use, 'a');
});

test('时间窗口：普通、跨午夜、星期与跨午夜属于开始日', () => {
  const mk = (h, m, d = 0) => new Date(2026, 11, 20 + d, h, m, 0);
  // 2026-12-20 是周日
  assert.equal(timeWindowHolds({ from: '09:00', to: '18:00' }, mk(10, 30)), true);
  assert.equal(timeWindowHolds({ from: '09:00', to: '18:00' }, mk(19, 0)), false);
  assert.equal(timeWindowHolds({ from: '22:00', to: '06:00' }, mk(23, 0)), true);
  assert.equal(timeWindowHolds({ from: '22:00', to: '06:00' }, mk(5, 0, 1)), true);
  assert.equal(timeWindowHolds({ from: '22:00', to: '06:00' }, mk(12, 0)), false);
  assert.equal(timeWindowHolds({ from: '09:00', to: '18:00', days: ['sun'] }, mk(10, 0)), true);
  assert.equal(timeWindowHolds({ from: '09:00', to: '18:00', days: ['mon'] }, mk(10, 0)), false);
  // 周日 22:00 开始的跨午夜窗口覆盖周一 05:00
  assert.equal(timeWindowHolds({ from: '22:00', to: '06:00', days: ['sun'] }, mk(5, 0, 1)), true);
  // 时区：UTC 2026-12-20 23:30 = 北京 2026-12-21 07:30
  const utc = new Date(Date.UTC(2026, 11, 20, 23, 30));
  assert.equal(timeWindowHolds({ from: '06:00', to: '09:00', zone: 'Asia/Shanghai' }, utc), true);
  assert.equal(timeWindowHolds({ from: '06:00', to: '09:00', zone: 'UTC' }, utc), false);
});

test('请求上下文：图片、压缩、推理强度、token 估算', () => {
  assert.equal(messagesContainImage([
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'x' } }] },
  ]), true);
  assert.equal(messagesContainImage([{ role: 'user', content: 'plain' }]), false);
  assert.equal(messagesContainImage([
    { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } }] },
  ]), true);
  assert.equal(effortFromBody({ reasoning_effort: 'HIGH' }), 'high');
  assert.equal(effortFromBody({ thinking: { type: 'enabled', budget_tokens: 20000 } }), 'high');
  assert.equal(effortFromBody({ thinking: { type: 'disabled' } }), '');
  assert.equal(effortFromBody({ enable_thinking: true }), 'on');
  const ctx = buildRuleContext({}, {
    messages: [{ role: 'user', content: 'hi there' }],
    tools: [{ name: 't' }],
  }, { agent: 'claude-code' });
  assert.equal(ctx.images, false);
  assert.equal(ctx.compact, false);
  assert.equal(ctx.agent, 'claude-code');
  assert.ok(ctx.tokens > 0);
});

test('新一轮判定与最后一条用户消息', () => {
  assert.equal(isNewTurn({ messages: [{ role: 'user', content: 'hi' }] }), true);
  assert.equal(isNewTurn({
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: '1', content: 'res' }] },
    ],
  }), false);
  assert.equal(lastUserText({
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'x' },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ],
  }), 'second');
});

test('orderMembers：order 保持顺序，rotate 按游标轮转，fastest 按速度并探针', async () => {
  resetStrategyState();
  const ids = ['a', 'b', 'c'];
  assert.deepEqual(await orderMembers({ id: 'g-order', routing: 'order' }, ids, { db: fakeDb() }), ids);

  const db = fakeDb({ rotateStart: 0 });
  const g = { id: 'g-rotate-test', routing: 'rotate' };
  assert.deepEqual(await orderMembers(g, ids, { db }), ['a', 'b', 'c']);
  assert.deepEqual(await orderMembers(g, ids, { db }), ['b', 'c', 'a']);
  assert.deepEqual(await orderMembers(g, ids, { db }), ['c', 'a', 'b']);

  const fastDb = fakeDb({ speeds: { b: { ttft: 100, tps: 100 }, c: { ttft: 900, tps: 20 } } });
  const fast = { id: 'g-fast-test', routing: 'fastest' };
  // 连续 4 次请求：b 最快；第 5 次探针把未测速的 a 提前
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(await orderMembers(fast, ids, { db: fastDb }), ['b', 'c', 'a']);
  }
  assert.deepEqual(await orderMembers(fast, ids, { db: fastDb }), ['a', 'b', 'c']);
  assert.ok(estimateSpeedMs({ ttft: 100, tps: 100 }) < estimateSpeedMs({ ttft: 900, tps: 20 }));
  assert.equal(estimateSpeedMs(null), 0);
});

test('expandGroup：规则置前、分类器、轮内锁定、dryRun 不写锁', async () => {
  clearTurnLocks();
  resetStrategyState();
  const db = fakeDb({ rows: CATALOG_ROWS });
  const group = groupOf({
    rules: [
      { use: 'm-flash', compact: true },
      { use: 'm-strong', images: true },
    ],
  });

  // 带图片的普通请求 → 规则 2 置前
  const imgBody = {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'x' } }] }],
  };
  const r1 = await expandGroup({ db, group, userId: 1, requestBody: imgBody });
  assert.deepEqual(r1.members, ['m-strong', 'm-flash']);
  assert.equal(r1.meta.rule, 2);
  assert.equal(r1.meta.strategy, 'order');

  // 无规则命中 → 按组顺序
  const r2 = await expandGroup({ db, group, userId: 1, requestBody: { messages: [{ role: 'user', content: 'plain question' }] } });
  assert.deepEqual(r2.members, ['m-strong', 'm-flash']);
  assert.equal(r2.meta.rule, 0);

  // 权限：目录里没有的成员被跳过
  const dbLimited = fakeDb({ rows: CATALOG_ROWS.slice(1) });
  const r3 = await expandGroup({ db: dbLimited, group, userId: 1, requestBody: { messages: [{ role: 'user', content: 'hi' }] } });
  assert.deepEqual(r3.members, ['m-flash']);

  // 禁用的组
  const r4 = await expandGroup({ db, group: groupOf({ enabled: false }), userId: 1, requestBody: {} });
  assert.equal(r4.meta.issue, 'disabled');
  assert.deepEqual(r4.members, []);

  // 意图分类器：intent=hard → m-strong；intent=easy → m-flash
  const smart = groupOf({
    members: [{ model_id: 'm-strong', enabled: true, weight: 1 }, { model_id: 'm-flash', enabled: true, weight: 1 }],
    rules: [
      { use: 'm-strong', intent: 'hard' },
      { use: 'm-flash', intent: 'easy' },
    ],
    classifier_model_id: 'm-flash',
  });
  let classified = 0;
  const classify = async () => { classified += 1; return { intent: 'easy', classifier: 'm-flash' }; };
  const r5 = await expandGroup({ db, group: smart, userId: 1, requestBody: { messages: [{ role: 'user', content: '简单问题' }] }, classify });
  assert.equal(classified, 1);
  assert.deepEqual(r5.members, ['m-flash', 'm-strong']);
  assert.equal(r5.meta.intent, 'easy');
  assert.equal(r5.meta.classifierUsed, 'm-flash');

  // 分类失败 fail-open：不抛错，按策略顺序
  const failClassify = async () => { throw new Error('timeout'); };
  const r6 = await expandGroup({ db, group: smart, userId: 1, requestBody: { messages: [{ role: 'user', content: '难题' }] }, classify: failClassify });
  assert.deepEqual(r6.members, ['m-strong', 'm-flash']);
  assert.equal(r6.meta.rule, 0);

  // turn lock：同一会话新一轮锁定后，工具回调沿用先前选择且不再分类
  clearTurnLocks();
  const toolBody = {
    messages: [
      { role: 'user', content: '简单问题' },
      { role: 'assistant', content: 'calling tool' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: '1', content: 'done' }] },
    ],
  };
  let classifyCalls = 0;
  const classifyCount = async () => { classifyCalls += 1; return { intent: 'easy' }; };
  const a = await expandGroup({
    db, group: smart, userId: 1, requestBody: { messages: [{ role: 'user', content: '简单问题' }] },
    classify: classifyCount, apiKeyId: 9, sessionKey: 'sess-1',
  });
  assert.deepEqual(a.members, ['m-flash', 'm-strong']);
  assert.ok(getTurnLock(9, 'sess-1'));
  const b = await expandGroup({
    db, group: smart, userId: 1, requestBody: toolBody,
    classify: classifyCount, apiKeyId: 9, sessionKey: 'sess-1',
  });
  assert.equal(classifyCalls, 1);
  assert.deepEqual(b.members, ['m-flash', 'm-strong']);
  assert.equal(b.meta.intent, 'easy');

  // 失效锁定
  invalidateTurnLocksForGroup('g1');
  assert.equal(getTurnLock(9, 'sess-1'), null);

  // dryRun 不写锁定
  clearTurnLocks();
  await expandGroup({
    db, group, userId: 1, requestBody: { messages: [{ role: 'user', content: 'hi' }] },
    apiKeyId: 10, sessionKey: 'sess-2', dryRun: true,
  });
  assert.equal(getTurnLock(10, 'sess-2'), null);
});

test('模板跟随：followTemplate 重算，picksOf 一致才保持跟随', async () => {
  const db = fakeDb({ rows: CATALOG_ROWS });
  const { catalog } = await require('../utils/shortcut-route-engine').loadUserCatalog(db, 1);
  assert.ok(catalog.length >= 2);
  const stored = groupOf({ template: 'smart', members: [{ model_id: 'old', enabled: true, weight: 1 }] });
  const eff = followTemplate(stored, catalog);
  assert.ok(eff.members.some(m => m.model_id !== 'old'));
  assert.ok(eff.rules.some(r => r.compact));

  const effPicks = { ...eff, template: 'smart' };
  assert.equal(followsAfter(effPicks, stored, catalog), 'smart');
  const modified = { ...eff, routing: 'rotate', template: 'smart' };
  assert.equal(followsAfter(modified, stored, catalog), '');
  // 仅改名称不脱离
  const renamed = { ...eff, name: '改名了', template: 'smart' };
  assert.equal(followsAfter(renamed, stored, catalog), 'smart');
  // 模板无法生成时保留原 picks
  const noCatalog = followTemplate(stored, []);
  assert.equal(noCatalog.members[0].model_id, 'old');
});
