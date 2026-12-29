'use strict';

// 自动系统路由策略：weighted / 会话保持/失败切换 / smart/pace 配额 / 规则匹配 / 校验兼容。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  groupFromRow,
  orderMembers,
  expandRoute,
  buildRuleContext,
  markSessionMemberFailed,
  clearTurnLocks,
  resetStrategyState,
  ROUTINGS,
} = require('../utils/shortcut-route-engine');
const { normalizeRule, matchRule } = require('../utils/shortcut-route-rules');
const { normalizeShortcutInput } = require('../utils/shortcut-validation');
const {
  signalFromSnapshot,
  signalFromObservations,
  rankMembersByQuota,
  loadQuotaSignals,
} = require('../utils/auto-quota');
const { deriveAutoRules } = require('../utils/auto-group');

const CATALOG_ROWS = [
  { id: 'm1', name: 'Alpha Pro', provider: 'p1', upstream_model_id: 'alpha-pro', enabled: true, series: 'alpha',
    output_price_per_1k_tokens: 0.01, reference_output_price_per_1k_tokens: 0, release_date: '2026-06-01', reasoning: true, supports_images: true,
    provider_row_id: 'p1', provider_name: 'Plan', provider_enabled: true, billing_kind: 'plan', models_dev_provider_id: '' },
  { id: 'm2', name: 'Beta Fast', provider: 'p2', upstream_model_id: 'beta-fast', enabled: true, series: 'beta',
    output_price_per_1k_tokens: 0.001, reference_output_price_per_1k_tokens: 0, release_date: '2026-03-01', reasoning: false, supports_images: false,
    provider_row_id: 'p2', provider_name: 'Payg', provider_enabled: true, billing_kind: 'payg', models_dev_provider_id: '' },
  { id: 'm3', name: 'Gamma', provider: 'p3', upstream_model_id: 'gamma', enabled: true, series: 'gamma',
    output_price_per_1k_tokens: 0.002, reference_output_price_per_1k_tokens: 0, release_date: '2025-01-01', reasoning: false, supports_images: false,
    provider_row_id: 'p3', provider_name: 'Payg3', provider_enabled: true, billing_kind: 'payg', models_dev_provider_id: '' },
  { id: 'm4', name: 'Delta Unknown', provider: 'p4', upstream_model_id: 'delta', enabled: true, series: 'delta',
    output_price_per_1k_tokens: 0.003, reference_output_price_per_1k_tokens: 0, release_date: '2025-01-01', reasoning: false, supports_images: false,
    provider_row_id: 'p4', provider_name: 'Unknown', provider_enabled: true, billing_kind: 'payg', models_dev_provider_id: '' },
];

function fakeDb({ rows = CATALOG_ROWS, quotaRows = null, rotateStart = 0, speeds = {} } = {}) {
  let cursor = rotateStart;
  return {
    async query(sql, params) {
      if (/FROM models m JOIN providers p/.test(sql)) return { rows: quotaRows || [] };
      if (/FROM provider_quota_observation_items/.test(sql)) return { rows: [] };
      if (/FROM models m/.test(sql)) return { rows };
      if (/rotate_cursor = rotate_cursor \+ 1/.test(sql)) {
        cursor += 1;
        return { rows: [{ rotate_cursor: cursor }] };
      }
      if (/FROM usage_records/.test(sql)) {
        const ids = params[0] || [];
        return { rows: ids.filter(id => speeds[id]).map(id => ({ model_id: id, ttft: speeds[id].ttft, tps: speeds[id].tps })) };
      }
      return { rows: [] };
    },
  };
}

function groupOf(overrides = {}) {
  return groupFromRow({
    id: 'auto-g', user_id: 1, name: '自动组合', note: '', enabled: true, routing: 'order',
    members: [
      { model_id: 'm1', enabled: true, weight: 1000 },
      { model_id: 'm2', enabled: true, weight: 300 },
      { model_id: 'm3', enabled: true, weight: 100 },
    ],
    rules: [], classifier_model_id: '', template: '', stays: 'off', rotate_cursor: 0, ...overrides,
  });
}

const plainBody = (text = 'hi') => ({ messages: [{ role: 'user', content: text }] });

test('基础策略：weighted 按权重取首位，order/rotate/fastest 可用', async () => {
  const group = groupOf({ routing: 'weighted' });
  const db = fakeDb();
  assert.equal((await orderMembers(group, ['m1', 'm2', 'm3'], { db, rng: () => 0.01 }))[0], 'm1');
  assert.equal((await orderMembers(group, ['m1', 'm2', 'm3'], { db, rng: () => 0.8 }))[0], 'm2');
  assert.equal((await orderMembers(group, ['m1', 'm2', 'm3'], { db, rng: () => 0.99 }))[0], 'm3');
  assert.deepEqual(await orderMembers(groupOf({ routing: 'order' }), ['m1', 'm2'], { db }), ['m1', 'm2']);
  resetStrategyState();
  const rotated = await orderMembers(groupOf({ routing: 'rotate' }), ['m1', 'm2'], { db });
  assert.ok(rotated.length === 2);
  const fastest = await orderMembers(groupOf({ routing: 'fastest' }), ['m1', 'm2'], {
    db: fakeDb({ speeds: { m1: { ttft: 500, tps: 50 }, m2: { ttft: 100, tps: 100 } } }),
  });
  assert.equal(fastest[0], 'm2');
});

test('stays=session：跨轮固定，失败切换，关闭后恢复每轮重选', async () => {
  clearTurnLocks();
  resetStrategyState();
  const db = fakeDb();
  const sessionGroup = groupOf({ routing: 'rotate', stays: 'session' });
  const a = await expandRoute({ db, group: sessionGroup, userId: 1, requestBody: plainBody('one'), apiKeyId: 7, sessionKey: 's1' });
  assert.equal(a.members[0], 'm1');
  const b = await expandRoute({ db, group: sessionGroup, userId: 1, requestBody: plainBody('two'), apiKeyId: 7, sessionKey: 's1' });
  assert.equal(b.members[0], 'm1', '同一会话新一轮保持同一成员');
  markSessionMemberFailed(7, 's1', 'm1');
  const c = await expandRoute({ db, group: sessionGroup, userId: 1, requestBody: plainBody('three'), apiKeyId: 7, sessionKey: 's1' });
  assert.equal(c.members[0], 'm2', '失败成员沉底并切换下一成员');

  // stays=off 保持旧行为：新一轮重新按 rotate 选择
  clearTurnLocks();
  resetStrategyState();
  const offGroup = groupOf({ routing: 'rotate', stays: 'off' });
  const x = await expandRoute({ db, group: offGroup, userId: 1, requestBody: plainBody('a'), apiKeyId: 8, sessionKey: 's2' });
  const y = await expandRoute({ db, group: offGroup, userId: 1, requestBody: plainBody('b'), apiKeyId: 8, sessionKey: 's2' });
  assert.notEqual(x.members[0], y.members[0]);
});

test('规则变化切换成员；自动规则按图像/高推理/压缩/意图匹配', async () => {
  clearTurnLocks();
  const db = fakeDb();
  const derived = deriveAutoRules(
    [
      { model_id: 'm1', out_price: 10, supports_images: true, reasoning: true },
      { model_id: 'm2', out_price: 1, supports_images: false, reasoning: false },
    ],
    [
      { id: 'm1', model: 'alpha', name: 'Alpha', out: 10, released: 100, reasoning: true, supportsImages: true, tiny: false, maker: false, small: false },
      { id: 'm2', model: 'beta', name: 'Beta', out: 1, released: 50, reasoning: false, supportsImages: false, tiny: false, maker: false, small: false },
      { id: 'm3', model: 'judge', name: 'Judge', out: 0.2, released: 10, reasoning: false, supportsImages: false, tiny: false, maker: false, small: false },
    ]
  );
  assert.ok(derived.rules.length >= 3);
  const normalized = derived.rules.map(r => normalizeRule(r, ['m1', 'm2'])).map(x => x.rule);
  const imageBody = { messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'https://x/a.png' } }] }] };
  assert.equal(matchRule(normalized, buildRuleContext({}, imageBody)).use, 'm1');
  assert.equal(matchRule(normalized, buildRuleContext({}, { messages: [], reasoning_effort: 'high' })).use, 'm1');
  assert.equal(matchRule(normalized, buildRuleContext({}, { messages: [], reasoning_effort: 'low' })), null);

  const group = groupOf({ routing: 'order', stays: 'session', rules: normalized, classifier_model_id: derived.classifier });
  // 第一轮无规则命中，order 选 m1
  const r1 = await expandRoute({ db, group, userId: 1, requestBody: plainBody('plain'), apiKeyId: 11, sessionKey: 's3' });
  assert.equal(r1.members[0], 'm1');
  // 新一轮带图片命中图像规则 m1（仍固定）
  const r2 = await expandRoute({ db, group, userId: 1, requestBody: { messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'https://x/a.png' } }] }] }, apiKeyId: 11, sessionKey: 's3' });
  assert.equal(r2.members[0], 'm1');
  // 把会话锁定成员改为 m2 后，高推理规则命中 m1，会切换
  require('../utils/shortcut-route-engine').setTurnLock(11, 's3', { groupId: group.id, selected: 'm2', order: ['m2', 'm1'], failed: [], rule: null, picked: [], intent: '', classifierUsed: '' });
  const r3 = await expandRoute({ db, group, userId: 1, requestBody: { messages: [{ role: 'user', content: '难' }], reasoning_effort: 'high' }, apiKeyId: 11, sessionKey: 's3' });
  assert.equal(r3.members[0], 'm1');
});

test('smart/pace：按套餐/额度/重置时间排序，耗尽沉底，未知数据回退 weighted', async () => {
  const now = Date.now();
  const soon = new Date(now + 2 * 3600 * 1000).toISOString();
  const later = new Date(now + 10 * 3600 * 1000).toISOString();
  const quotaRows = [
    { model_id: 'm1', provider_id: 'p1', billing_kind: 'plan', quota_enabled: true, quota_last_ok: true,
      quota_last_result: { keys: [{ ok: true, quota: { unit: 'percent', total: 100, remaining: 60, periods: [{ resetsAt: soon }] } }] } },
    { model_id: 'm2', provider_id: 'p2', billing_kind: 'payg', quota_enabled: true, quota_last_ok: true,
      quota_last_result: { keys: [{ ok: true, quota: { unit: 'percent', total: 100, remaining: 90, periods: [{ resetsAt: later }] } }] } },
    { model_id: 'm3', provider_id: 'p3', billing_kind: 'payg', quota_enabled: true, quota_last_ok: true,
      quota_last_result: { keys: [{ ok: true, quota: { unit: 'percent', total: 100, remaining: 0, periods: [] } }] } },
    { model_id: 'm4', provider_id: 'p4', billing_kind: 'payg', quota_enabled: false, quota_last_ok: null, quota_last_result: null },
  ];
  const db = fakeDb({ quotaRows });
  const ids = ['m1', 'm2', 'm3', 'm4'];
  const group = groupOf({ routing: 'smart' });
  const signals = await loadQuotaSignals(db, ids);
  assert.equal(signals.get('m1').plan, true);
  assert.equal(signals.get('m3').exhausted, true);
  assert.equal(signals.get('m4').known, false);

  const smart = await orderMembers(group, ids, { db });
  assert.deepEqual(smart, ['m1', 'm2', 'm4', 'm3']);
  const pace = await orderMembers(groupOf({ routing: 'pace' }), ids, { db });
  assert.equal(pace[0], 'm1');
  assert.equal(pace[1], 'm2');
  assert.equal(pace[2], 'm4');
  assert.equal(pace[3], 'm3');

  // 数据缺失时回退 weighted：按权重/随机数选择
  const emptyDb = fakeDb({ quotaRows: [] });
  const weightedFirst = await orderMembers(groupOf({ routing: 'smart' }), ['m1', 'm2', 'm3'], { db: emptyDb, rng: () => 0.8 });
  assert.equal(weightedFirst[0], 'm2');
});

test('配额信号解析：快照/观测/耗尽与排序边界', () => {
  const now = Date.now();
  const fromSnap = signalFromSnapshot({ aggregated: { total: 100, remaining: 40 } }, now);
  assert.equal(Math.round(fromSnap.percent), 40);
  const fromKeys = signalFromSnapshot({ keys: [{ ok: true, quota: { unit: 'percent', total: 100, remaining: 20, periods: [{ resetsAt: new Date(now + 3600000).toISOString() }] } }] }, now);
  assert.equal(Math.round(fromKeys.percent), 20);
  assert.ok(fromKeys.resetsAt);
  const obs = signalFromObservations([{ total: 100, remaining: 0, used_percent: 100, resets_at: null }], now);
  assert.equal(obs.exhausted, true);
  const ranked = rankMembersByQuota({
    ids: ['a', 'b'], members: [{ model_id: 'a', weight: 10 }, { model_id: 'b', weight: 1 }], mode: 'smart',
    signals: new Map([
      ['a', { known: true, plan: false, percent: 50, resetsAt: null, exhausted: false }],
      ['b', { known: true, plan: true, percent: 50, resetsAt: null, exhausted: false }],
    ]),
  });
  assert.deepEqual(ranked, ['b', 'a']);
  assert.equal(rankMembersByQuota({ ids: ['a', 'b'], members: [], signals: new Map(), mode: 'smart' }), null);
});

test('校验兼容：route 动作接受 smart/pace 与 stays=session，旧默认 off', () => {
  assert.ok(ROUTINGS.includes('smart'));
  assert.ok(ROUTINGS.includes('pace'));
  const ok = normalizeShortcutInput({
    name: '自动组合', triggers: [{ type: 'virtual_model', config: { name: '自动组合' } }],
    config: { actions: [{ type: 'route', config: { routing: 'pace', stays: 'session', members: ['m1', 'm2'], rules: [], classifier: '' } }] },
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.shortcut.config.actions[0].config.routing, 'pace');
  assert.equal(ok.shortcut.config.actions[0].config.stays, 'session');
  const legacy = normalizeShortcutInput({
    name: '旧组', config: { actions: [{ type: 'route', config: { routing: 'order', members: ['m1'] } }] },
  });
  assert.equal(legacy.shortcut.config.actions[0].config.stays, 'off');
});
