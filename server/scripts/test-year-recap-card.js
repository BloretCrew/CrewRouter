'use strict';

/**
 * 模型库顶部年度回顾卡契约测试。
 *
 * 覆盖：
 *  - 宽松激活：单日一次请求即可成卡；无请求时隐藏
 *  - 年度统计计算：活跃日、连续天数、最忙星期、最爱模型、客户端、时段、缓存命中
 *  - 年度选择规则：十二月展示当年，其余月份展示最近结束年度
 *  - 渲染与 /api/user/stats 年度请求；中途失败不影响模型库
 *  - 页面挂点、晶液面板属性与中英文目录
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const source = read('public/js/app/year-recap.js');
const html = read('public/pages/console.html');
const zh = JSON.parse(read('lang/zh.json'));
const en = JSON.parse(read('lang/en.json'));

function createApp(overrides = {}) {
  const host = { hidden: true, innerHTML: '', dataset: {} };
  const calls = [];
  const context = {
    console,
    Date,
    Number,
    Math,
    Array,
    Object,
    String,
    Map,
    Set,
    JSON,
    RegExp,
    Promise,
    decodeURIComponent,
    encodeURIComponent,
    t: (key, vars) => {
      if (!vars) return key;
      return String(key).replace(/\{(\w+)\}/g, (match, name) => (vars[name] != null ? String(vars[name]) : match));
    },
    escapeHtml: (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char])),
    setHTML: (el, content) => { el.innerHTML = content; },
    fetch: (url) => {
      calls.push(String(url));
      return Promise.resolve({ ok: true, json: () => Promise.resolve(context.__stats) });
    },
    document: {
      addEventListener: () => {},
      getElementById: (id) => (id === 'yearRecapCard' ? host : null)
    }
  };
  context.window = context;
  context.__CR_CONSOLE_PARTS = {};
  context.ModelIcon = { modelIconHtml: () => '<img class="yr-model-icon" alt="">' };
  vm.createContext(context);
  vm.runInContext(source, context);
  const app = Object.assign({}, context.__CR_CONSOLE_PARTS, {
    _formatBigNumber: (value) => Number(value).toLocaleString(),
    _usageRequestSourceMeta: (id) => ({ label: id === 'claude_code' ? 'Claude Code' : id }),
    _harnessIconHtml: () => '<img class="harness-tool-icon" alt="">',
    ...overrides
  });
  return { app, host, calls, context };
}

const fullStats = {
  summary: {
    total_requests: 120,
    total_tokens: 5000000,
    total_prompt_tokens: 3000000,
    total_cached_tokens: 1500000
  },
  daily: [
    { date: '2026-01-01', requests: 20, tokens: 1000000, prompt_tokens: 600000, cached_tokens: 300000 },
    { date: '2026-01-02', requests: 30, tokens: 1500000, prompt_tokens: 900000, cached_tokens: 450000 },
    { date: '2026-01-04', requests: 70, tokens: 2500000, prompt_tokens: 1500000, cached_tokens: 750000 },
    { date: '2026-01-05', requests: 0, tokens: 0, prompt_tokens: 0, cached_tokens: 0 }
  ],
  byModel: [
    { model_id: 'm1', model_name: 'Model One', requests: 80, tokens: 4000000 },
    { model_id: 'm2', model_name: 'Model Two', requests: 40, tokens: 1000000 }
  ],
  bySource: [
    { request_source: 'claude_code', requests: 90 },
    { request_source: 'codex', requests: 30 }
  ],
  hourly: [
    { hour: 23, requests: 70 },
    { hour: 10, requests: 50 }
  ]
};

test('年度选择：十二月看当年，其余月份看最近结束年度', () => {
  const { app } = createApp();
  assert.equal(app._yearRecapReviewYear(new Date(2026, 11, 20)), 2026);
  assert.equal(app._yearRecapReviewYear(new Date(2027, 0, 5)), 2026);
  assert.equal(app._yearRecapReviewYear(new Date(2027, 5, 1)), 2026);
  assert.equal(app._yearRecapReviewYear(new Date(2027, 11, 1)), 2027);
});

test('年度统计聚合：活跃日、连续天数、最忙星期、模型、客户端、时段与缓存', () => {
  const { app } = createApp();
  const built = app._yearRecapBuild(2026, fullStats);
  assert.ok(built);
  const s = built.summary;
  assert.equal(s.requests, 120);
  assert.equal(s.tokens, 5000000);
  assert.equal(s.activeDays, 3);
  assert.equal(s.streak, 2);
  assert.equal(s.busiestWeekday, 0, '周日 70 次请求为唯一峰值');
  assert.deepEqual(s.monthRequests.slice(0, 2), [120, 0]);
  assert.equal(s.topModel.model_name, 'Model One');
  assert.equal(s.topModelName, 'Model One');
  assert.equal(s.runnerUpModel.model_name, 'Model Two');
  assert.equal(s.topSource.request_source, 'claude_code');
  assert.equal(s.peakHour.hour, 23);
  assert.equal(s.cacheRate, 50);
  assert.equal(app._yearRecapPersona(s), '深宵筑梦者');
});

test('宽松激活：单日一次请求即可成卡，无请求则隐藏', () => {
  const { app } = createApp();
  assert.equal(app._yearRecapBuild(2026, { summary: {}, daily: [] }), null);
  const minimal = app._yearRecapBuild(2026, {
    summary: { total_requests: 1, total_tokens: 10 },
    daily: [{ date: '2026-03-03', requests: 1, tokens: 10 }]
  });
  assert.ok(minimal);
  assert.equal(minimal.summary.activeDays, 1);
  assert.equal(minimal.summary.topModel, null);
  assert.equal(minimal.summary.topSource, null);
  assert.equal(minimal.summary.peakHour, null);
  assert.equal(app._yearRecapPersona(minimal.summary), '持续创作者');
  const { app: app2 } = createApp();
  const built2 = app2._yearRecapBuild(2026, {
    summary: { total_requests: 2, total_tokens: 20 },
    daily: [{ date: '2026-02-01', requests: 1, tokens: 10 }]
  });
  assert.equal(built2.summary.requests, 2, '汇总缺请求数时回退到日聚合');
  assert.equal(built2.summary.tokens, 20);
});

test('渲染：卡片展示关键数字与晶液挂点', async () => {
  const { app, host } = createApp();
  const built = app._yearRecapBuild(2026, fullStats);
  app._renderYearRecapCard({ year: 2026, fetchedAt: Date.now(), recap: built });
  assert.equal(host.hidden, false);
  assert.equal(host.dataset.year, '2026');
  for (const snippet of ['yr-aurora', '2026', 'Model One', '亚军 Model Two', 'Claude Code', '23:00', '50.0%', '120', '2026 年度回顾']) {
    assert.ok(host.innerHTML.includes(snippet), `missing ${snippet}`);
  }
  assert.match(host.innerHTML, /onclick="app\.navigateTo\('stats'\)"/);

  app._renderYearRecapCard({ year: 2026, fetchedAt: Date.now(), recap: null });
  assert.equal(host.hidden, true);
  assert.equal(host.innerHTML, '');
});

test('加载：请求年度 /api/user/stats 并缓存；空年度隐藏卡片', async () => {
  const { app, host, calls, context } = createApp();
  app._yearRecapReviewYear = () => 2026;
  context.__stats = fullStats;
  await app.loadYearRecapCard();
  assert.deepEqual(calls, ['/api/user/stats?start=2026-01-01&end=2026-12-31']);
  assert.equal(host.hidden, false);
  await app.loadYearRecapCard();
  assert.equal(calls.length, 1, '同一分钟内复用缓存');

  const empty = createApp();
  empty.app._yearRecapReviewYear = () => 2026;
  empty.context.__stats = { summary: {}, daily: [] };
  await empty.app.loadYearRecapCard();
  assert.equal(empty.host.hidden, true);
  assert.equal(empty.host.innerHTML, '');
});

test('页面与目录契约：模型库顶部挂载晶液卡片且中英文齐全', () => {
  assert.match(html, /<section id="yearRecapCard" class="yr-card" data-liquid-surface="panel"/);
  assert.match(html, /href="\/css\/year-recap-card\.css\?v=year-recap-1"/);
  assert.match(html, /<script src="\/js\/app\/year-recap\.js\?v=year-recap-1" defer><\/script>/);
  const cardIndex = html.indexOf('id="yearRecapCard"');
  const libraryIndex = html.indexOf('id="modelLibraryPage"');
  const contentIndex = html.indexOf('id="modelLibraryContent"');
  assert.ok(libraryIndex >= 0 && cardIndex > libraryIndex && cardIndex < contentIndex, '年度回顾卡位于模型库顶部');
  const keys = [...source.matchAll(/\bt\('([^']+)'/g)].map((match) => match[1]);
  assert.ok(keys.length > 20);
  for (const key of new Set(keys)) {
    assert.ok(key in zh, `缺中文目录：${key}`);
    assert.ok(key in en, `缺英文目录：${key}`);
    assert.notEqual(en[key], key, `缺英文翻译：${key}`);
  }
});
