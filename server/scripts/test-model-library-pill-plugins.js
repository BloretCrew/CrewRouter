'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');

function makeStorage(initial = {}) {
  const data = { ...initial };
  return {
    getItem: k => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: k => { delete data[k]; },
    _data: data,
  };
}

function makeElement(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(),
    innerHTML: '',
    src: '',
    style: {},
    dataset: {},
    children: [],
    parentElement: null,
    isConnected: true,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(k, v) { this[k] = String(v); },
    getAttribute(k) { return this[k] ?? null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this, k); },
    removeAttribute(k) { delete this[k]; },
    appendChild(child) { this.children.push(child); return child; },
    remove() { this.isConnected = false; },
    querySelector: () => null,
    querySelectorAll: () => [],
    _listeners: {},
    addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      this._listeners[type] = (this._listeners[type] || []).filter(f => f !== fn);
    },
    dispatchEvent(ev) {
      ev.target ||= this;
      for (const fn of this._listeners[ev.type] || []) fn(ev);
      return true;
    },
    matches: () => false,
    closest: () => null,
  };
  return el;
}

function loadBento(extraGlobals = {}, initialStorage = {}) {
  const storage = makeStorage(initialStorage);
  const hosts = {
    userModelLibraryPills: makeElement('div'),
    adminModelLibraryPills: makeElement('div'),
  };
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    localStorage: storage,
    document: {
      readyState: 'complete',
      documentElement: { dataset: {}, classList: { add() {}, toggle() {} } },
      body: makeElement('body'),
      head: makeElement('head'),
      getElementById: id => hosts[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: tag => makeElement(tag),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setTimeout, clearTimeout, Promise,
    requestAnimationFrame: () => 0,
    t: s => s,
    ...extraGlobals,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(ROOT, 'public/js/stats-bento-desktop.js'), 'utf8');
  vm.runInContext(code, sandbox, { filename: 'stats-bento-desktop.js' });
  return { sandbox, storage, hosts };
}

test('built-in model pill schemas expand with defaultHidden handling', () => {
  const { sandbox } = loadBento();
  // 触发一次渲染以持久化内部引用
  sandbox.CrewRouterStatsBento.renderUserModelLibraryPills({
    _libraryData: { total_models: 100, available_series: ['gpt', 'claude', 'gemini'], teams: [], starred_models: [] },
    _libraryKeys: [{ id: 1, name: 'main-key' }],
  });
  const html = sandbox.document.getElementById('userModelLibraryPills').innerHTML;
  assert.match(html, /data-pill-id="series"/);
  assert.match(html, /data-pill-id="health"/);
  // 默认隐藏的徽章不出现在默认栏里
  assert.doesNotMatch(html, /data-pill-id="providers"/);
  assert.doesNotMatch(html, /data-pill-id="teams"/);

  // 用户已保存过旧版 6 项配置：新增默认隐藏项不强行塞入可见，非默认隐藏新项自动追加
  const legacy = { pillOrder: ['pulse', 'available', 'providerTeam', 'binding', 'starred', 'apiKeys'], hiddenPills: [] };
  const saved = loadBento({}, { 'crewrouter.desktop.prefs.v1.userModelPills': JSON.stringify(legacy) });
  saved.sandbox.CrewRouterStatsBento.renderUserModelLibraryPills({
    _libraryData: { total_models: 10, available_series: [], teams: [], starred_models: [] },
    _libraryKeys: [],
  });
  const savedHtml = saved.hosts.userModelLibraryPills.innerHTML;
  assert.match(savedHtml, /data-pill-id="series"/, '非默认隐藏的新徽章默认出现');
  assert.doesNotMatch(savedHtml, /data-pill-id="providers"/, '默认隐藏的新徽章在老配置下保持隐藏');

  // 管理员端也应有扩展项
  saved.sandbox.CrewRouterStatsBento.renderAdminModelLibraryPills({
    stats: { model_count: 50, system_enabled_count: 40, provider_count: 8 },
    gateways: [{ id: 1, enabled: true }, { id: 2, enabled: false }],
    optionData: { series_options: ['a', 'b'] },
    viewMode: 'providers',
  });
  const adminHtml = saved.hosts.adminModelLibraryPills.innerHTML;
  assert.match(adminHtml, /data-pill-id="series"/);
  assert.match(adminHtml, /data-pill-id="enabledRate"/);
  assert.doesNotMatch(adminHtml, /data-pill-id="gateways"/);
  assert.doesNotMatch(adminHtml, /onclick="document\.querySelector\('#adminModelLibraryPage \[data-action="/, 'onclick 内的双引号必须转义');
});

test('CrewRouterModelPills register/unregister/refresh and disposer lifecycle', async () => {
  const { sandbox, hosts } = loadBento();
  const ctx = { _libraryData: { total_models: 1, teams: [], starred_models: [] }, _libraryKeys: [] };
  sandbox.CrewRouterStatsBento.renderUserModelLibraryPills(ctx);

  const clicked = { n: 0 };
  const dispose = sandbox.CrewRouterModelPills.register('demo-plugin', {
    id: 'quota',
    label: '插件额度',
    val: '88',
    fluentIcon: 'shield-checkmark-20-regular',
    onClick: () => { clicked.n += 1; },
  });
  const forBoth = sandbox.CrewRouterModelPills.register('demo-plugin', {
    id: 'bothPill',
    target: 'both',
    label: '双端徽章',
    val: '7',
  });
  // 参数非法被忽略
  sandbox.CrewRouterModelPills.register('bad plugin!', { id: 'x', label: 'bad' });
  sandbox.CrewRouterModelPills.register('demo-plugin', { id: 'ok', target: 'nonexistent-target', label: 'bad' });

  assert.deepEqual(Array.from(sandbox.CrewRouterModelPills.list('userModelPills'), x => x.id), [
    'plugin:demo-plugin:quota',
    'plugin:demo-plugin:bothPill',
  ]);
  assert.deepEqual(Array.from(sandbox.CrewRouterModelPills.list('adminModelPills'), x => x.id), [
    'plugin:demo-plugin:bothPill',
  ]);

  await new Promise(r => setTimeout(r, 40)); // 等合并刷新定时器执行
  const barHtml = hosts.userModelLibraryPills.innerHTML;
  assert.match(barHtml, /data-pill-id="plugin:demo-plugin:quota"/);
  assert.match(barHtml, /插件额度/);

  // 事件委托触发插件 onClick 函数回调
  const host = hosts.userModelLibraryPills;
  host.contains = () => true;
  const btn = { dataset: { pillId: 'plugin:demo-plugin:quota' } };
  let preventDefaulted = false;
  host.dispatchEvent({ type: 'click', target: { closest: () => btn }, preventDefault() { preventDefaulted = true; } });
  assert.equal(clicked.n, 1);
  assert.equal(preventDefaulted, true);
  dispose();
  assert.equal(sandbox.CrewRouterModelPills.list('userModelPills').some(x => x.id === 'plugin:demo-plugin:quota'), false);
  assert.equal(sandbox.CrewRouterModelPills.list('userModelPills').some(x => x.id === 'plugin:demo-plugin:bothPill'), true);
  sandbox.CrewRouterModelPills.unregister('demo-plugin');
  assert.equal(sandbox.CrewRouterModelPills.list().length, 0);
});

test('plugin-runtime mounts position:pill slots, modelPills map and helpers.registerModelPill without touching DOM containers', async () => {
  const slotRenderTargetContainer = makeElement('div');
  slotRenderTargetContainer.innerHTML = '';
  const domSlotContainer = makeElement('div');
  const statsHost = { id: 'statsPage', parentElement: null, classList: { add() {}, remove() {} } };

  const runtimeResponse = {
    permissionLabels: {},
    plugins: [
      {
        id: 'pilldemo',
        name: 'Pill Demo',
        version: '1.2.3',
        assetsBase: '/plugins/pilldemo',
        pages: [{ area: 'console', id: 'main', title: 'Demo', entry: 'frontend/console.js', render: 'renderPage' }],
        slots: [
          { page: 'modelLibrary', position: 'pill', render: 'renderUserPill', entry: 'frontend/pill-entry.js' },
          { name: 'adminModelLibrary:pill', render: 'renderAdminPill' },
          { page: 'stats', position: 'top', render: 'renderNormalSlot' }
        ],
      },
      {
        id: 'mapdemo',
        name: 'Map Demo',
        version: '1.0.0',
        assetsBase: '/plugins/mapdemo',
        slots: [],
      }
    ],
  };

  const scriptsByUrl = {
    '/plugins/pilldemo/frontend/pill-entry.js': `
      window.CrewPluginRegistry['pilldemo'] = Object.assign(window.CrewPluginRegistry['pilldemo'] || {}, { slots: Object.assign((window.CrewPluginRegistry['pilldemo'] || {}).slots || {}, {
          renderUserPill(container, helpers) {
            return { id: 'p1', label: '入口A徽章', val: '11' };
          }
        }) });
    `,
    '/plugins/pilldemo/frontend/console.js': `
      window.CrewPluginRegistry['pilldemo'] = Object.assign(window.CrewPluginRegistry['pilldemo'] || {}, {
        pages: { renderPage() {} },
        slots: Object.assign((window.CrewPluginRegistry['pilldemo'] || {}).slots || {}, {
          renderAdminPill(container, helpers) {
            helpers.registerModelPill({ id: 'p2', label: '入口B徽章', val: '22' });
          }
        })
      });
    `,
    'stats-inline.js': '',
  };

  const storage = makeStorage();
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    localStorage: storage,
    innerWidth: 1280,
    location: { href: 'http://localhost/console', pathname: '/console', hash: '', origin: 'http://localhost', search: '' },
    fetch: async url => ({
      ok: true,
      json: async () => (url === '/api/plugins/runtime' ? runtimeResponse : { themeId: '', defaultThemeId: '', effective: '' }),
    }),
    document: {
      readyState: 'complete',
      documentElement: { dataset: {}, classList: { add() {}, remove() {}, toggle() {} } },
      body: { classList: { add() {}, remove() {}, contains: () => false } },
      head: {
        appendChild(el) {
          const cleanUrl = String(el.src).split('?')[0].replace('http://localhost', '');
          const code = scriptsByUrl[cleanUrl];
          setTimeout(() => {
            if (code !== undefined) {
              try { vm.runInContext(code, sandbox); el.onload?.(); } catch (e) { console.error('script exec error', cleanUrl, e); el.onerror?.(); }
            } else {
              el.onerror?.();
            }
          }, 0);
          return el;
        },
      },
      getElementById(id) {
        if (id === 'statsPage') return statsHost;
        if (id === 'adminModelLibraryPills') return makeElement('div');
        return null;
      },
      querySelector(sel) {
        if (sel.includes('data-cr-slot="stats:top"')) return domSlotContainer;
        return null;
      },
      querySelectorAll: () => [],
      createElement: tag => makeElement(tag),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setTimeout, clearTimeout, Promise, URL, URLSearchParams,
    requestAnimationFrame: () => 0,
    t: s => s,
    escapeHtml: s => String(s),
    app: { navigateTo() {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  // mapdemo 在运行前已通过静态 HTML script 或内联注册了 modelPills
  sandbox.CrewPluginRegistry = {
    mapdemo: {
      modelPills: {
        mapA: { label: 'Map 徽章', val: '66', target: 'adminModelPills' },
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/js/stats-bento-desktop.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/js/plugin-runtime.js'), 'utf8'), sandbox);

  for (let i = 0; i < 60; i++) {
    const list = sandbox.CrewRouterModelPills.list().map(x => x.id);
    if (list.includes('plugin:pilldemo:p1') && list.includes('plugin:pilldemo:p2') && list.includes('plugin:mapdemo:mapA')) break;
    await new Promise(r => setTimeout(r, 50));
  }

  const list = sandbox.CrewRouterModelPills.list();
  const byId = Object.fromEntries(list.map(x => [x.id, x]));
  assert.equal(byId['plugin:pilldemo:p1']?.target, 'userModelPills');
  assert.equal(byId['plugin:pilldemo:p2']?.target, 'adminModelPills', 'name 形式的 adminModelLibrary:pill 应映射到管理端');
  assert.equal(byId['plugin:mapdemo:mapA']?.target, 'adminModelPills', 'CrewPluginRegistry.modelPills 映射声明应被收割');

  // 徽章插槽不应被当作普通 DOM 插槽执行：普通插槽 renderNormalSlot 未注册函数 → domSlotContainer.innerHTML 保持为空
  assert.equal(domSlotContainer.innerHTML, '');
});
