'use strict';

// 验证临时倍率展示辅助、用户/管理端倍率气泡和供应商编辑器的规则处理（纯 Node，无需浏览器）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const root = path.join(__dirname, '../..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

// ---- 1. shared/model-multiplier.js ----
const mmCtx = { window: {}, Intl, Date, Number, String, Math };
vm.runInNewContext(read('public/js/shared/model-multiplier.js'), mmCtx);
const MM = mmCtx.window.ModelMultiplier;

assert.equal(MM.formatFactor(0.5), '×0.5');
assert.equal(MM.formatFactor(0.05), '×0.05');
assert.equal(MM.format(2), '×2.00');
assert.equal(MM.promotion({ model_multiplier: 2 }), null);

const promoModel = {
  model_multiplier: 2,
  expected_multiplier: 1,
  provider_multiplier_factor: 0.5,
  provider_multiplier_rule: { factor: 0.5, start_date: '2027-01-01', end_date: '2027-01-03', note: '元旦限时五折' },
};
const promo = MM.promotion(promoModel);
assert(promo, '应解析出生效的临时倍率');
assert.equal(promo.factor, 0.5);
assert.equal(promo.factorText, '×0.5');
assert.equal(promo.note, '元旦限时五折');
assert.equal(promo.windowText, '2027-01-01 ~ 2027-01-03');
assert.equal(MM.promotion({ provider_multiplier_factor: 1, provider_multiplier_rule: null }), null);
assert.equal(MM.promotion({
  provider_multiplier_factor: 0.8,
  provider_multiplier_rule: { factor: 0.8, start_date: '2027-01-01', end_date: '2027-01-01' },
}).windowText, '2027-01-01');

// ---- 2. 用户端模型库气泡（model-library-04-render-2.js）----
const parts = {};
const userCtx = {
  window: { ModelMultiplier: MM, __CR_CONSOLE_PARTS: parts },
  escapeHtml: value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
  t: key => key,
  document: { documentElement: { lang: 'zh-CN' } },
  Date, Number, String, Math, Intl, Map, Array, Object,
  setTimeout: () => 0, clearTimeout: () => {},
};
userCtx.window.t = key => key;
vm.runInNewContext(read('public/js/app/model-library-04-render-2.js'), userCtx);
const app = Object.assign(Object.create(parts), {
  _formatReferencePrices: () => '—',
});
const placeholder = app._renderModelMultiplierTip(promoModel, { showPrices: true });
assert.match(placeholder, /ml-mult-wrap/);
const userBubble = [...app._mlMultBubbles.values()][0];
assert.match(userBubble, /当前计费倍率/);
assert.match(userBubble, /原模型倍率/);
assert.match(userBubble, /临时倍率系数/);
assert.match(userBubble, /×0\.5/);
assert.match(userBubble, /元旦限时五折/);

const plainModel = { model_multiplier: 2, cache_multiplier: 1 };
app._renderModelMultiplierTip(plainModel, { showPrices: true });
const plainBubble = [...app._mlMultBubbles.values()].at(-1);
assert.match(plainBubble, /计费倍率/);
assert.doesNotMatch(plainBubble, /临时倍率系数/);

// ---- 3. 管理端模型库气泡（admin-library-console-view.js）----
const adminCtx = {
  window: {},
  document: { documentElement: { lang: 'zh-CN' } },
  escapeHtml: userCtx.escapeHtml,
  html: (key, vars) => vars ? key : key,
  t: key => key,
  esc: userCtx.escapeHtml,
  Date, Number, String, Math, Intl, Map, Array, Object, Set, RegExp,
};
adminCtx.window = adminCtx;
adminCtx.window.t = key => key;
adminCtx.window.ModelMultiplier = MM;
adminCtx.window.BenchmarkRankings = null;
adminCtx.window.ModelIcon = null;
vm.runInNewContext(read('public/js/admin-library-console-view.js'), adminCtx);
const adminView = adminCtx.AdminLibraryConsoleView;
const adminCard = adminView.card({ teamId: null, busy: false, selected: new Set(), filters: {} }, {
  ...promoModel,
  id: 'mA', model_id: 'mA', provider_id: 'pA', name: 'Model A',
});
assert.match(adminCard, /当前计费倍率/);
assert.match(adminCard, /原模型倍率/);
assert.match(adminCard, /临时倍率系数/);
assert.match(adminCard, /元旦限时五折/);
const plainCard = adminView.card({ teamId: null, busy: false, selected: new Set(), filters: {} }, { id: 'mB', model_id: 'mB', provider_id: 'pA', name: 'Model B', model_multiplier: 2 });
assert.doesNotMatch(plainCard, /临时倍率系数/);

// ---- 4. provider-editor/logic.js 规则映射、校验与提交 ----
const Logic = require(path.join(root, 'public/js/provider-editor/logic.js'));
const detailForm = Logic.detailToFormValues({
  id: 'p1', name: 'A', base_url: 'https://a.test/v1', format: 'openai',
  multiplier_rules: [{ factor: 0.5, start_date: '2027-01-01', end_date: '2027-01-03', note: '元旦' }],
});
assert.equal(detailForm.multiplier_rules.length, 1);
assert.equal(detailForm.multiplier_rules[0].start_date, '2027-01-01');
assert.equal(detailForm.multiplier_rules[0].end_date, '2027-01-03');
assert.equal(detailForm.multiplier_rules[0].factor, '0.5');

const payload = Logic.buildProviderPayload(detailForm);
assert.equal(payload.multiplier_rules.length, 1);
assert.equal(payload.multiplier_rules[0].factor, 0.5);
assert.equal(payload.multiplier_rules[0].start_date, '2027-01-01');
assert.equal(payload.multiplier_rules[0].end_date, '2027-01-03');
assert.equal(payload.multiplier_rules[0].note, '元旦');

const badRules = Logic.validateProviderForm({ ...detailForm, multiplier_rules: [{ factor: '0', start_date: '2027-01-01', end_date: '2027-01-03' }] });
assert(badRules.some(e => /系数/.test(e.message)));
const badOrder = Logic.validateProviderForm({ ...detailForm, multiplier_rules: [{ factor: '0.5', start_date: '2027-01-03', end_date: '2027-01-01' }] });
assert(badOrder.some(e => /结束日期不能早于开始日期/.test(e.message)));
const missingDate = Logic.validateProviderForm({ ...detailForm, multiplier_rules: [{ factor: '0.5', start_date: '', end_date: '' }] });
assert(missingDate.some(e => /开始与结束日期/.test(e.message)));

// 网关锁定供应商保持提交字段不变（不夹带倍率规则）
const locked = Logic.buildProviderPayload({ ...detailForm, multiplier_rules: [{ factor: 0.5 }] }, { gatewayLocked: true });
assert.equal('multiplier_rules' in locked, false);

console.log('PASS temporary multiplier display and editor logic');
