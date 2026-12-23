'use strict';

/**
 * 统计信息页顶部年度回顾卡与全屏回顾契约测试。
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
const cardCss = read('public/css/year-recap-card.css');
const html = read('public/pages/console.html');
const zh = JSON.parse(read('lang/zh.json'));
const en = JSON.parse(read('lang/en.json'));

function createApp(overrides = {}) {
  const host = { hidden: true, innerHTML: '', dataset: {}, querySelector: () => null };
  const calls = [];
  const listeners = new Map();
  const created = Object.create(null);
  const hostId = (id) => (id === 'yearRecapCard' ? host : (created[id] || null));
  const document = {
    activeElement: null,
    documentElement: { style: {} },
    body: {
      style: {},
      appendChild(el) {
        if (el && el.id) created[el.id] = el;
        return el;
      }
    },
    createElement() {
      return {
        hidden: true,
        innerHTML: '',
        dataset: {},
        id: '',
        className: '',
        classList: {
          _set: new Set(),
          add(name) { this._set.add(name); },
          remove(name) { this._set.delete(name); },
          contains(name) { return this._set.has(name); }
        },
        setAttribute() {},
        querySelector: () => null,
        querySelectorAll: () => []
      };
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter((entry) => entry !== fn));
    },
    getElementById: hostId
  };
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
    document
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
  return { app, host, calls, context, listeners, created };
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

test('年度选择：十二月展示当年，次年一月十日前展示上一年，其余时间隐藏', () => {
  const { app } = createApp();
  assert.equal(app._yearRecapReviewYear(new Date(2026, 11, 1)), 2026);
  assert.equal(app._yearRecapReviewYear(new Date(2026, 11, 20)), 2026);
  assert.equal(app._yearRecapReviewYear(new Date(2027, 0, 1)), 2026);
  assert.equal(app._yearRecapReviewYear(new Date(2027, 0, 10)), 2026);
  assert.equal(app._yearRecapReviewYear(new Date(2027, 0, 11)), null);
  assert.equal(app._yearRecapReviewYear(new Date(2027, 5, 1)), null);
  assert.equal(app._yearRecapReviewYear(new Date(2027, 11, 1)), 2027);
});

test('显示期：次年一月十日后隐藏卡片且不发起请求', async () => {
  const { app, host, calls } = createApp();
  app._yearRecapReviewYear = () => null;
  app._yearRecapCache = { year: 2026, fetchedAt: Date.now(), recap: app._yearRecapBuild(2026, fullStats) };
  await app.loadYearRecapCard();
  assert.equal(host.hidden, true);
  assert.equal(host.innerHTML, '');
  assert.equal(calls.length, 0);
  assert.equal(app._yearRecapCache, null);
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

test('页面与目录契约：统计信息页顶部挂载晶液卡片且中英文齐全', () => {
  assert.match(html, /<section id="yearRecapCard" class="yr-card" data-liquid-surface="panel"/);
  assert.match(html, /href="\/css\/year-recap-card\.css\?v=year-recap-4"/);
  assert.match(html, /<script src="\/js\/app\/year-recap\.js\?v=year-recap-4" defer><\/script>/);
  const cardIndex = html.indexOf('id="yearRecapCard"');
  const statsIndex = html.indexOf('id="statsPage"');
  const statsContentIndex = html.indexOf('id="statsFilterHost"');
  assert.ok(statsIndex >= 0 && cardIndex > statsIndex && cardIndex < statsContentIndex, '年度回顾卡位于统计信息页顶部');
  const libraryStart = html.indexOf('id="modelLibraryPage"');
  assert.ok(!html.slice(libraryStart, statsIndex).includes('id="yearRecapCard"'), '模型库不再放置年度回顾卡');
  const coreSource = read('public/js/app/core.js');
  const statsCase = coreSource.slice(coreSource.indexOf("case 'stats':"), coreSource.indexOf("case 'projectWork':"));
  assert.ok(statsCase.includes('loadYearRecapCard'), '统计信息页加载时读取年度回顾');
  assert.ok(!coreSource.includes("if (page === 'modelLibrary') this.loadYearRecapCard"), '模型库不再触发年度回顾');
  const keys = [...source.matchAll(/\bt\('([^']+)'/g)].map((match) => match[1]);
  assert.ok(keys.length > 20);
  for (const key of new Set(keys)) {
    assert.ok(key in zh, `缺中文目录：${key}`);
    assert.ok(key in en, `缺英文目录：${key}`);
    assert.notEqual(en[key], key, `缺英文翻译：${key}`);
  }
});

test('全屏分页：生成一页页年度回顾幻灯片并随数据精简', () => {
  const { app } = createApp();
  const full = app._yearRecapBuild(2026, fullStats);
  const slides = app._yearRecapBuildSlides({ year: 2026, summary: full.summary });
  assert.deepEqual(Array.from(slides, (slide) => slide.id), ['cover', 'numbers', 'rhythm', 'model', 'source', 'hour', 'months', 'farewell']);
  const byId = Object.fromEntries(slides.map((slide) => [slide.id, slide.html]));
  assert.ok(byId.cover.includes('yr-slide-cover-mark'));
  assert.ok(byId.cover.includes('2026 年度回顾'));
  assert.ok(byId.numbers.includes('120'));
  assert.ok(byId.model.includes('Model One'));
  assert.ok(byId.model.includes('亚军 Model Two'));
  assert.ok(byId.source.includes('Claude Code'));
  assert.ok(byId.hour.includes('23:00'));
  assert.match(byId.months, /yr-slide-month/);
  assert.ok(byId.farewell.includes('data-yr-action="close"'));

  const minimal = app._yearRecapBuild(2026, {
    summary: { total_requests: 1, total_tokens: 10 },
    daily: [{ date: '2026-03-03', requests: 1, tokens: 10 }]
  });
  const minimalSlides = app._yearRecapBuildSlides({ year: 2026, summary: minimal.summary });
  assert.deepEqual(Array.from(minimalSlides, (slide) => slide.id), ['cover', 'numbers', 'rhythm', 'months', 'farewell']);
});

test('全屏查看器：打开加锁、方向键翻页、Esc 关闭并恢复', () => {
  const { app, context, listeners, created } = createApp();
  const built = app._yearRecapBuild(2026, fullStats);
  const cache = { year: 2026, fetchedAt: Date.now(), recap: built };
  app.openYearRecapViewer(cache);
  const viewer = created.yearRecapViewer;
  assert.ok(viewer);
  assert.equal(viewer.hidden, false);
  assert.ok(viewer.innerHTML.includes('yr-viewer-panel'));
  assert.ok(viewer.innerHTML.includes('data-liquid-panel'));
  assert.ok(viewer.innerHTML.includes('yr-viewer-dots'));
  assert.ok(viewer.innerHTML.includes('yr-viewer-progress'));
  assert.equal(viewer.dataset.dir, 'next');
  assert.equal(app._yearRecapViewer.slides.length, 8);
  assert.equal(app._yearRecapViewer.index, 0);
  assert.equal(context.document.documentElement.style.overflow, 'hidden');
  assert.equal(context.document.body.style.overflow, 'hidden');
  const keydowns = listeners.get('keydown') || [];
  assert.equal(keydowns.length, 1);
  const press = (key) => keydowns[0]({ key, preventDefault() {} });
  press('ArrowRight');
  assert.equal(app._yearRecapViewer.index, 1);
  assert.equal(viewer.dataset.dir, 'next');
  press('ArrowRight');
  assert.equal(app._yearRecapViewer.index, 2);
  press('ArrowLeft');
  assert.equal(app._yearRecapViewer.index, 1);
  assert.equal(viewer.dataset.dir, 'prev');
  press('Escape');
  assert.equal(viewer.hidden, true);
  assert.equal(app._yearRecapViewer, null);
  assert.equal(context.document.documentElement.style.overflow, '');
  assert.equal((listeners.get('keydown') || []).length, 0);
});

test('全屏查看器：无回顾数据时不打开', () => {
  const { app, created } = createApp();
  app.openYearRecapViewer({ year: 2026, fetchedAt: Date.now(), recap: null });
  assert.equal(created.yearRecapViewer, undefined);
  assert.equal(app._yearRecapViewer, undefined);
});

test('全屏与动画契约：视口铺满、翻页与内容动效、构建分组包含回顾资源', () => {
  assert.match(cardCss, /\.yr-viewer-panel\s*\{[^}]*inline-size:\s*100%;/s);
  assert.match(cardCss, /\.yr-viewer-panel\s*\{[^}]*block-size:\s*100dvh;/s);
  assert.match(cardCss, /\.yr-viewer-panel\s*\{[^}]*border-radius:\s*0;/s);
  for (const marker of ['yr-viewer-panel-in', 'yr-slide-in-next', 'yr-slide-in-prev', 'yr-slide-rise', 'yr-bar-grow-y', 'yr-bar-grow-x', 'yr-viewer-progress', 'yr-viewer-orb-drift', 'rotateY']) {
    assert.ok(cardCss.includes(marker), `缺少动画/全屏样式：${marker}`);
  }
  assert.ok(!cardCss.includes('data-reduce-motion'), '性能模式不应关闭年度回顾翻页动画');
  assert.match(source, /--yr-progress/);
  assert.match(source, /--yr-slide-i/);
  assert.match(source, /viewer\.dataset\.dir/);

  const { buildDefinitions } = require('../../deploy/build/build-frontend.js');
  const defs = buildDefinitions(path.join(root, 'public'));
  const consoleUrls = [...defs.console.groups, ...defs.console.standalone].flatMap((group) => group.urls);
  assert.ok(consoleUrls.includes('/js/app/year-recap.js'), 'console 构建应包含 year-recap.js');
  assert.ok(consoleUrls.includes('/css/year-recap-card.css'), 'console 构建应包含 year-recap-card.css');
});
