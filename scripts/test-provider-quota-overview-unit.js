'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const overview = require('../public/js/provider-quota-overview.js');
const quotaStatsSource = fs.readFileSync(require.resolve('../public/js/provider-quota-stats.js'), 'utf8');
const overviewCss = fs.readFileSync(require.resolve('../public/css/provider-quota-stats.css'), 'utf8');
assert.match(quotaStatsSource, /window\.CrewRouterQuotaOverview\.createRenderer\(/, '生产额度入口调用共享卡片渲染器');
const rows = [
  { provider_id: 'p1', provider_name: 'Provider', kind: 'window', unit: 'percent', window_key: 'monthly', used_percent: 89.2, resets_at: '2026-10-17T00:31:57Z' },
  { provider_id: 'p1', provider_name: 'Provider', kind: 'balance', unit: 'USD', remaining: 150, total: 200, used: 50 },
  { provider_id: 'p2', provider_name: 'No reset', kind: 'window', unit: 'percent', window_key: 'weekly', used_percent: 40 },
  { provider_id: 'p3', provider_name: 'Invalid reset', kind: 'window', unit: 'percent', window_key: 'daily', used_percent: 1, resets_at: 'bogus' }
];
const finite = value => value !== null && value !== undefined && value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value));
const number = (value, digits = 0) => finite(value) ? Number(value).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—';
const isWindow = row => row.kind === 'window' || row.unit === 'percent';
const friendly = value => value === 'USD' ? '美元' : value;
const labels = { monthly: '每月', weekly: '每周', daily: '每日' };
const renderer = overview.createRenderer({
  tr: value => value,
  esc: value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  number,
  percent: value => finite(value) ? `${number(value)}%` : '—',
  isWindow,
  windowLabel: row => labels[row.window_key] || row.window_key,
  friendly,
  date: value => `fixed:${new Date(value).toISOString()}`
});
const html = renderer.overviewCards(rows);
assert.equal(renderer.lineContent(rows[0]).resetTime, 'fixed:2026-10-17T00:31:57.000Z');
assert.equal(renderer.lineContent(rows[2]).resetTime, '', 'missing reset date stays absent');
assert.equal(renderer.lineContent(rows[3]).resetTime, '', 'invalid reset date stays absent');
const providers = [...html.matchAll(/<article class="quota-provider-card" data-quota-provider-id="([^"]+)"/g)].map(match => match[1]);
assert.deepEqual(providers, ['p1', 'p2', 'p3'], 'renderer keeps distinct provider cards');
const providerOne = html.match(/<article class="quota-provider-card" data-quota-provider-id="p1">([\s\S]*?)<\/article>/)?.[1] || '';
assert.equal((providerOne.match(/class="quota-overview-row"/g) || []).length, 2, 'account window and balance remain separate rows');
assert.ok(providerOne.includes('每月') && providerOne.includes('剩余额度 · 美元'), 'window period and balance unit stay distinguishable');
assert.match(html, /quota-overview-reset/);
assert.doesNotMatch(overviewCss, /\.quota-overview-row\\s*\\{[^}]*backdrop-filter/i, 'inner quota rows do not create a glass surface');
assert.doesNotMatch(overviewCss, /\.quota-overview-row\\s*\\{[^}]*filter\\s*:/i, 'inner quota rows do not add a filter');
assert.ok(html.includes('重置 fixed:2026-10-17T00:31:57.000Z'));
assert.match(html, /89%/);
assert.match(html, /剩余额度 · 美元/);
assert.match(html, /150\.00/);
assert.equal((html.match(/quota-overview-reset/g) || []).length, 1);
assert.match(html, /<progress[^>]+value="89\.2"/);
assert.match(html, /data-quota-action="history"/);
console.log('PASS production shared overview renderer: reset/invalid/missing dates, percent, progress, balance and history action');
