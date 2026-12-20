'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../public/js/provider-quota-stats.js'), 'utf8');
const context = {
  window: { I18N: { t: value => value } }, t: value => value,
  document: { addEventListener() {}, querySelectorAll() { return []; } },
  URLSearchParams, Date, Number, console,
  CRTime: { formatTime: value => `fixed:${new Date(value).toISOString()}` }
};
vm.runInNewContext(source, context, { filename: 'provider-quota-stats.js' });
const providers = [
  { provider_id: 'p1', provider_name: 'Provider', kind: 'window', unit: 'percent', window_key: 'monthly', used_percent: 89.2, resets_at: '2026-10-17T00:31:57Z' },
  { provider_id: 'p1', provider_name: 'Provider', kind: 'balance', unit: 'USD', remaining: 150, total: 200, used: 50 },
  { provider_id: 'p2', provider_name: 'No reset', kind: 'window', unit: 'percent', window_key: 'weekly', used_percent: 40 },
  { provider_id: 'p3', provider_name: 'Invalid reset', kind: 'window', unit: 'percent', window_key: 'daily', used_percent: 1, resets_at: 'bogus' }
];
const original = source.match(/function overviewCards\(rows\) \{[\s\S]*?\n  function renderCards/)[0].replace(/\n  function renderCards[\s\S]*/, '');
const testHook = `\n  window.__testQuotaOverview = rows => { states.set({}, { context: 'overview' }); return overviewCards(rows); };`;
const instrumented = source.replace(original, original + testHook);
const instrumentContext = {
  ...context, window: { ...context.window },
  document: { addEventListener() {}, querySelectorAll() { return []; } }
};
vm.runInNewContext(instrumented, instrumentContext, { filename: 'provider-quota-stats.js' });
const html = instrumentContext.window.__testQuotaOverview(providers);
assert.ok(html.includes('重置 fixed:2026-10-17T00:31:57.000Z'));
assert.match(html, /89%/);
assert.match(html, /150/);
assert.equal((html.match(/quota-overview-reset/g) || []).length, 1);
assert.match(html, /<progress[^>]+value="89\.2"/);
console.log('PASS shipped overviewCards: reset time, missing/invalid reset, percent window, balance and progress');
