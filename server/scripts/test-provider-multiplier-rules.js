'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeMultiplierRulesInput,
  normalizeStoredRules,
  getActiveMultiplierRule,
  withProviderMultiplier,
  toShanghaiDateKey,
} = require('../utils/provider-multiplier-rules');
const { calculateCost } = require('../utils/billing');
const { attachExpectedMultiplier, computeExpectedMultiplier } = require('../utils/expected-multiplier');

function shanghaiDay(offsetDays = 0) {
  return toShanghaiDateKey(Date.now() + offsetDays * 86400_000);
}

test('normalizeMultiplierRulesInput validates and normalizes date-range rules', () => {
  const good = normalizeMultiplierRulesInput([
    { factor: '0.5', start_date: '2027-01-01', end_date: '2027-01-03', note: ' 元旦优惠 ' },
  ]);
  assert.equal(good.ok, true);
  assert.deepEqual(good.rules, [{
    id: 'provider-multiplier-2027-01-01-2027-01-03-0.5',
    factor: 0.5,
    start_date: '2027-01-01',
    end_date: '2027-01-03',
    note: '元旦优惠',
  }]);

  // 单日区间允许 start_date === end_date
  assert.equal(normalizeMultiplierRulesInput([{ factor: 1.2, start_date: '2027-01-01', end_date: '2027-01-01' }]).ok, true);
  assert.equal(normalizeMultiplierRulesInput([]).rules.length, 0);
  assert.equal(normalizeMultiplierRulesInput(null).rules.length, 0);

  assert.equal(normalizeMultiplierRulesInput([{ factor: 0, start_date: '2027-01-01', end_date: '2027-01-03' }]).ok, false);
  assert.equal(normalizeMultiplierRulesInput([{ factor: 0.5, start_date: '2027-01-03', end_date: '2027-01-01' }]).ok, false);
  assert.equal(normalizeMultiplierRulesInput([{ factor: 0.5, start_date: 'bad', end_date: '2027-01-03' }]).ok, false);
  assert.equal(normalizeMultiplierRulesInput([{ factor: 0.5, start_date: '2027-02-30', end_date: '2027-03-01' }]).ok, false);
  assert.equal(normalizeMultiplierRulesInput('not json').ok, false);
});

test('getActiveMultiplierRule matches inclusive Shanghai date range and picks latest start', () => {
  const rules = normalizeMultiplierRulesInput([
    { factor: 0.5, start_date: '2027-01-01', end_date: '2027-01-03', note: 'first' },
    { factor: 0.8, start_date: '2027-01-02', end_date: '2027-01-04', note: 'overlap' },
  ]).rules;

  // 上海时区 2026-12-31 23:59:59 尚未生效
  assert.equal(getActiveMultiplierRule({ multiplier_rules: rules }, Date.parse('2026-12-31T23:59:59+08:00')), null);
  // 2027-01-01 00:00（上海）生效
  assert.equal(getActiveMultiplierRule({ multiplier_rules: rules }, Date.parse('2027-01-01T00:00:00+08:00')).factor, 0.5);
  // 2027-01-02 多条重叠，取开始日期更晚的一条
  assert.equal(getActiveMultiplierRule({ multiplier_rules: rules }, Date.parse('2027-01-02T12:00:00+08:00')).factor, 0.8);
  // 结束日期当天仍生效（含首尾）
  assert.equal(getActiveMultiplierRule({ multiplier_rules: rules }, Date.parse('2027-01-03T23:59:59+08:00')).factor, 0.8);
  assert.equal(getActiveMultiplierRule({ multiplier_rules: rules }, Date.parse('2027-01-04T23:59:59+08:00')).factor, 0.8);
  // 2027-01-05 起全部过期
  assert.equal(getActiveMultiplierRule({ multiplier_rules: rules }, Date.parse('2027-01-05T00:00:00+08:00')), null);
});

test('calculateCost multiplies model_multiplier by provider_multiplier_factor only when provided', () => {
  const usage = { promptTokens: 100000, completionTokens: 50000, cachedTokens: 0 };
  const base = calculateCost({ model_multiplier: 2 }, usage);
  const discounted = calculateCost({ model_multiplier: 2, provider_multiplier_factor: 0.5 }, usage);
  assert.equal(base.weightedTokens, 300000);
  assert.equal(discounted.weightedTokens, 150000);
  assert.equal(discounted.breakdown.baseMultiplier, 2);
  assert.equal(discounted.breakdown.providerMultiplierFactor, 0.5);
  assert.equal(discounted.breakdown.multiplier, 1);

  // 原倍率为 0 时临时倍率仍为 0（免费不被意外开启）
  assert.equal(calculateCost({ model_multiplier: 0, provider_multiplier_factor: 0.5 }, usage).pointsCost, 0);
  // 非法系数回退为 1
  assert.equal(calculateCost({ model_multiplier: 2, provider_multiplier_factor: 'bad' }, usage).weightedTokens, base.weightedTokens);
});

test('attachExpectedMultiplier folds active provider rule into expected_multiplier for display', async () => {
  const rules = normalizeMultiplierRulesInput([
    { factor: 0.5, start_date: shanghaiDay(0), end_date: shanghaiDay(0), note: '限时五折' },
  ]).rules;
  const rows = [
    { model_id: 'm1', provider: 'p1', model_multiplier: 2, cache_multiplier: 1, billing_mode: 'ratio' },
    { model_id: 'm2', provider: 'p2', model_multiplier: 3, cache_multiplier: 1, billing_mode: 'ratio' },
  ];
  const db = {
    async query(sql) {
      if (sql.includes('FROM providers')) return { rows: [{ id: 'p1', multiplier_rules: rules }] };
      if (sql.includes('FROM usage_records')) return { rows: [] };
      throw new Error('unexpected sql: ' + sql);
    },
  };
  await attachExpectedMultiplier(db, rows);
  assert.equal(rows[0].expected_multiplier, 1);
  assert.equal(rows[0].provider_multiplier_factor, 0.5);
  assert.equal(rows[0].provider_multiplier_rule.note, '限时五折');
  assert.equal(rows[0].provider_multiplier_rule.start_date, shanghaiDay(0));
  assert.equal(rows[0].model_multiplier, 2, '原 model_multiplier 不被覆盖');
  assert.equal(rows[1].expected_multiplier, 3);
  assert.equal(rows[1].provider_multiplier_factor, 1);
  assert.equal(computeExpectedMultiplier(2, 1, 0.5).expected, 2);
});

test('withProviderMultiplier attaches active factor from provider row', () => {
  const rules = [{ factor: 0.3, start_date: shanghaiDay(0), end_date: shanghaiDay(0) }];
  const mc = { model_multiplier: 5 };
  const out = withProviderMultiplier(mc, { multiplier_rules: rules });
  assert.equal(out.provider_multiplier_factor, 0.3);
  assert.equal(withProviderMultiplier(mc, { multiplier_rules: [] }), mc);
  assert.equal(withProviderMultiplier(mc, { multiplier_rules: [{ factor: 0.3, start_date: shanghaiDay(-5), end_date: shanghaiDay(-2) }] }), mc);
  assert.deepEqual(normalizeStoredRules('invalid'), []);
});
