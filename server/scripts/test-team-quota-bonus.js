'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  normalizeQuotaBonuses,
  validateQuotaBonusesInput,
  getActiveQuotaBonus,
} = require('../utils/team-quota-bonus');
const { evaluateQuotaRules } = require('../utils/points-deduct');

test('quota bonus date range is inclusive in Asia/Shanghai', () => {
  const raw = [{ start_date: '2027-01-01', end_date: '2027-01-03', multiplier: 2.5 }];
  // 上海 2027-01-01 00:00:00 整
  assert.equal(getActiveQuotaBonus(raw, new Date('2026-12-31T16:00:00.000Z')).active, true);
  assert.equal(getActiveQuotaBonus(raw, new Date('2026-12-31T15:59:59.999Z')).active, false);
  // 上海 2027-01-03 23:59:59.999 仍生效，下一秒失效
  const endStill = getActiveQuotaBonus(raw, new Date('2027-01-03T15:59:59.999Z'));
  assert.equal(endStill.active, true);
  assert.equal(endStill.multiplier, 2.5);
  assert.equal(getActiveQuotaBonus(raw, new Date('2027-01-03T16:00:00.000Z')).active, false);
});

test('overlapping bonuses take highest multiplier and validation rejects bad input', () => {
  const raw = [
    { start_date: '2027-01-01', end_date: '2027-01-05', multiplier: 2 },
    { start_date: '2027-01-02', end_date: '2027-01-03', multiplier: 2.5 },
    { start_date: '2027-01-04', end_date: '2027-01-04', multiplier: 1 },
  ];
  const active = getActiveQuotaBonus(raw, new Date('2027-01-02T04:00:00Z'));
  assert.equal(active.multiplier, 2.5);
  assert.equal(active.bonuses.length, 1);

  assert.ok(validateQuotaBonusesInput('bad').error);
  assert.ok(validateQuotaBonusesInput([{ start_date: '2027-01-03', end_date: '2027-01-01', multiplier: 2 }]).error);
  assert.ok(validateQuotaBonusesInput([{ start_date: '2027-02-30', end_date: '2027-03-01', multiplier: 2 }]).error);
  assert.ok(validateQuotaBonusesInput([{ start_date: '2027-01-01', end_date: '2027-01-02', multiplier: 0 }]).error);
  assert.deepEqual(validateQuotaBonusesInput(raw).bonuses.length, 3);
  assert.deepEqual(normalizeQuotaBonuses('invalid json'), []);
});

test('evaluateQuotaRules scales limit, remaining and exceeded by bonus multiplier', async () => {
  const fakeClient = {
    async query() {
      return { rows: [{ total_0: 150 }] };
    },
  };
  const rules = [{ rule_type: 'requests', rule_value: 100, duration_hours: 24 }];
  const normal = await evaluateQuotaRules(1, rules, fakeClient, 1);
  assert.equal(normal[0].limit, 100);
  assert.equal(normal[0].remaining, 0);
  assert.equal(normal[0].exceeded, true);

  const boosted = await evaluateQuotaRules(1, rules, fakeClient, 2.5);
  assert.equal(boosted[0].limit, 250);
  assert.equal(boosted[0].remaining, 100);
  assert.equal(boosted[0].exceeded, false);
});

function renderBalance(group) {
  const elements = new Map();
  const makeEl = id => ({ id, textContent: '', innerHTML: '', style: {}, className: '' });
  const section = makeEl('personalLimitsSection');
  section.insertBefore = (node, ref) => { elements.set(node.id, node); };
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, id === 'personalLimitsSection' ? section : makeEl(id));
      return elements.get(id);
    },
    createElement() { return makeEl(''); },
  };
  const ctx = {
    window: {},
    document,
    fetch: async () => ({ ok: true, json: async () => ({ balance: 5, group }) }),
    t: s => s,
    escapeHtml: s => String(s),
    setHTML: (el, html) => { el.innerHTML = html; },
    pageLoadingHtml: () => '',
    console,
  };
  ctx.window.__CR_CONSOLE_PARTS = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../public/js/app/balance.js'), 'utf8'), ctx);
  const api = {
    _formatBigNumber: n => String(n),
    formatRuleDuration: h => `${h}h`,
  };
  Object.assign(api, ctx.window.__CR_CONSOLE_PARTS);
  return api.loadBalance().then(() => elements.get('personalLimits').innerHTML);
}

test('balance page renders 1 extra bar for 2x and 1 full + half bar for 2.5x', async () => {
  const rule = { rule_type: 'requests', rule_value: 100, duration_hours: 24, current: 130 };
  const html2x = await renderBalance({
    name: '研发组',
    rules: [{ ...rule, effective_limit: 200 }],
    quota_bonus: { active: true, multiplier: 2, bonuses: [{ start_date: '2027-01-01', end_date: '2027-01-03', multiplier: 2 }] },
  });
  const bonusBars2x = html2x.match(/limit-bonus-progress/g) || [];
  assert.equal(bonusBars2x.length, 1);
  assert.match(html2x, /width:100%/);

  const html25x = await renderBalance({
    name: '研发组',
    rules: [{ ...rule, effective_limit: 250 }],
    quota_bonus: { active: true, multiplier: 2.5, bonuses: [{ start_date: '2027-01-01', end_date: '2027-01-03', multiplier: 2.5 }] },
  });
  const bonusBars25x = html25x.match(/limit-bonus-progress/g) || [];
  assert.equal(bonusBars25x.length, 2);
  assert.match(html25x, /width:100%/);
  assert.match(html25x, /width:50%/);
  // current=130 时第 1 根福利条装了 30（30%），第 2 根（+50% 区间，覆盖 200~250）还是 0%
  assert.match(html25x, /class="limit-bonus-progress" value="30"/);
  assert.match(html25x, /class="limit-bonus-progress" value="0"/);

  // current=230 时原条满、第 1 根福利条满、半根福利条装 30/50 = 60%
  const html25xHigh = await renderBalance({
    name: '研发组',
    rules: [{ ...rule, current: 230, effective_limit: 250 }],
    quota_bonus: { active: true, multiplier: 2.5, bonuses: [{ start_date: '2027-01-01', end_date: '2027-01-03', multiplier: 2.5 }] },
  });
  assert.match(html25xHigh, /class="limit-bonus-progress" value="100"/);
  assert.match(html25xHigh, /class="limit-bonus-progress" value="60"/);

  const htmlNormal = await renderBalance({
    name: '研发组',
    rules: [{ ...rule, effective_limit: 100 }],
    quota_bonus: { active: false, multiplier: 1 },
  });
  assert.equal((htmlNormal.match(/limit-bonus-progress/g) || []).length, 0);
});
