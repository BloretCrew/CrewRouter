#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

const consoleHtml = read('public/pages/console.html');
const quotaPos = consoleHtml.indexOf('id="providerQuotaSection"');
const autoPos = consoleHtml.indexOf('id="autoRouteSection"');
const filtersPos = consoleHtml.indexOf('id="modelLibraryFilters"');
const contentPos = consoleHtml.indexOf('id="modelLibraryContent"');
assert.ok(quotaPos > 0 && autoPos > quotaPos && filtersPos > autoPos && contentPos > filtersPos,
  '自动路由区块应位于供应商额度下方、筛选器与模型列表上方');
const autoTag = consoleHtml.slice(consoleHtml.lastIndexOf('<section', autoPos), autoPos + 200);
assert.match(autoTag, /data-liquid-surface="panel"/, '独立分类沿用面板玻璃材质');

function createNode(id) {
  return {
    id,
    style: {},
    children: [],
    innerHTML: '',
    textContent: '',
    hidden: true,
    dataset: {},
    classList: { _s: new Set(), add(...c) { c.forEach(x => this._s.add(x)); }, remove(...c) { c.forEach(x => this._s.delete(x)); }, contains(c) { return this._s.has(c); }, toggle(c, f) { if (f === undefined ? !this._s.has(c) : f) this._s.add(c); else this._s.delete(c); } },
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    insertBefore() {}, remove() {},
    appendChild(child) { child.parentNode = this; this.children.push(child); },
    insertAdjacentElement(pos, el) { el.parentNode = this.parentNode || body; },
  };
}

function buildApp({ includeStaticSection = true } = {}) {
  const byId = new Map();
  const register = el => { byId.set(el.id, el); return el; };
  register(createNode('providerQuotaSection'));
  if (includeStaticSection) {
    register(createNode('autoRouteSection'));
    register(createNode('autoRouteGrid'));
    register(createNode('autoRouteEmpty'));
  }
  register(createNode('modelLibraryContent'));
  register(createNode('modelLibraryCount'));
  const body = createNode('body');
  byId.get('providerQuotaSection').parentNode = body;
  const autoContent = createNode('autoRouteContent');
  autoContent.parentNode = byId.get('autoRouteSection');
  for (const id of ['autoRouteGrid', 'autoRouteEmpty']) {
    if (byId.get(id)) byId.get(id).parentNode = autoContent;
  }
  byId.get('providerQuotaSection').insertAdjacentElement = (_pos, el) => {
    body._insertedAfterQuota = el;
    for (const match of el._childIds || []) byId.set(match.id, match);
  };

  const context = {
    console,
    window: { __CR_CONSOLE_PARTS: {}, matchMedia: () => ({ matches: true }), ModelMultiplier: { format: n => Number(n || 1).toFixed(2) } },
    document: {
      documentElement: { lang: 'zh-CN' },
      getElementById: id => byId.get(id) || null,
      createElement: tag => {
        const el = createNode('');
        let nodeId = '';
        Object.defineProperty(el, 'id', {
          get() { return nodeId; },
          set(v) { nodeId = v; if (v) byId.set(v, el); },
        });
        let html = '';
        Object.defineProperty(el, 'innerHTML', {
          get() { return html; },
          set(v) {
            html = v;
            const ids = [...v.matchAll(/id="([^"]+)"/g)].map(m => m[1]);
            const sectionMatch = v.match(/<section[^>]*id="([^"]+)"/);
            el._markupIds = ids.map(id => {
              const n = createNode(id);
              if (sectionMatch && id === sectionMatch[1]) { n.tagName = 'SECTION'; n.style = { display: 'none' }; }
              return n;
            });
            const rootNode = el._markupIds.find(n => n.tagName === 'SECTION') || null;
            if (rootNode) rootNode._childIds = el._markupIds;
            el._sectionNode = rootNode;
          }
        });
        Object.defineProperty(el, 'content', { get() { return { firstElementChild: el._sectionNode }; } });
        void tag;
        return el;
      },
      querySelectorAll: () => [],
    },
    t: (k, vars) => String(k).replace(/\{(\w+)\}/g, (_, n) => (vars && vars[n] != null ? String(vars[n]) : `{${n}}`)),
    escapeHtml: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    setHTML(el, html) { el.innerHTML = html; },
    renderProviderNameTag: name => String(name || ''),
    safeHttpUrl: () => '',
    setTimeout, clearTimeout, URLSearchParams, CSS: { escape: s => String(s) },
  };
  for (const file of [
    'public/js/app/model-library-00-core.js',
    'public/js/app/model-library-01-filters.js',
    'public/js/app/model-library-04-render-1.js',
    'public/js/app/model-library-04-render-2.js',
  ]) {
    vm.runInNewContext(read(file), context, { filename: file });
  }

  const models = [
    { model_id: 'virtual/auto-main', id: 'virtual/auto-main', name: '自动组合', description: '根据最近 14 天使用较多的模型自动合并', provider_id: '__auto__', provider_name: '自动系统', team_id: 1, is_auto_system: true, auto_variant: 'main', model_multiplier: 1, is_hidden: false },
    { model_id: 'virtual/auto-fast', id: 'virtual/auto-fast', name: '自动组合·极速', description: '根据最近 14 天常用模型按响应速度排序', provider_id: '__auto__', provider_name: '自动系统', team_id: 1, is_auto_system: true, auto_variant: 'fast', model_multiplier: 1, is_hidden: false },
    { model_id: 'virtual/auto-cheap', id: 'virtual/auto-cheap', name: '自动组合·省钱', description: '根据最近 14 天常用模型按低成本优先排序', provider_id: '__auto__', provider_name: '自动系统', team_id: 1, is_auto_system: true, auto_variant: 'thrifty', model_multiplier: 1, is_hidden: false },
  ];
  const autoState = {
    enabled: true,
    status: 'ready',
    groups: [
      { variant: 'main', status: 'ready', computed_at: '2026-12-31T13:05:53Z' },
      { variant: 'fast', status: 'ready', computed_at: '2026-12-31T13:05:53Z' },
      { variant: 'thrifty', status: 'ready', computed_at: '2026-12-31T13:05:53Z' },
      { variant: 'combo', status: 'empty' },
    ],
  };

  const app = Object.assign({
    _libraryData: {
      auto_system: autoState,
      starred_models: [],
      teams: [{ team_id: 1, team_name: '我的团队', is_personal: true, providers: [{ provider_id: 'prov-a', provider_name: '真实供应商A', provider_enabled: true, models_loaded: true, model_count: 1, models: [{ model_id: 'm-a', name: '模型A', provider_id: 'prov-a', team_id: 1 }] }] }],
    },
    _autoRouteProvider: { provider_id: '__auto__', is_auto_system: true, auto_system: autoState, models },
    _autoRouteTeam: { team_id: 1, team_name: '我的团队', is_personal: true },
    _libraryCurrentModel: null,
    librarySearch: '', librarySeriesFilter: 'all', libraryTestFilter: 'all', libraryPerformanceFilter: 'any',
    librarySort: 'default', libraryStarredOnly: false, libraryFreeOnly: false,
    libraryTeamFilter: 'all', libraryProviderFilter: 'all', libraryProviderTagFilter: 'all', libraryFormatFilter: 'all',
    libraryShowHidden: false, libraryReorderMode: false,
    _mlClass: x => x,
    _jsString: s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"),
  }, context.window.__CR_CONSOLE_PARTS);
  Object.assign(app, {
    _renderLibraryMoreMenuTrigger: () => '<button type="button" class="ml-library-more-trigger">更多操作</button>',
    _renderLibraryMoveControls: () => '',
    _renderModelMultiplierTip: () => '<span>×1.00</span>',
    _renderModelBenchmarkRankings: () => '',
    _renderLibraryUptime: () => '',
    _formatTestTps: v => String(v),
    _formatTestTooltip: () => '',
    _scheduleIdleMultiplierBubbles() {},
    _loadModelUptimeForIds() {},
    refreshModelTestResults() {},
    _mlReconcileList(parent, specs) { parent.innerHTML = specs.map(s => s.html()).join(''); return []; },
    _mlBatchCreateNodes() { return []; },
    _captureLibraryExpandedState: () => null,
    _restoreLibraryExpandedState() {},
  });
  return { app, byId, models, autoState, context };
}

// 1. 默认视图：自动路由独立区块渲染卡片与运行状态，且不出现在 Team 供应商列表中
{
  const { app, byId, models, autoState } = buildApp();
  app.filterAndRenderModelLibrary();
  const section = byId.get('autoRouteSection');
  assert.equal(section.style.display, 'block', '默认视图展示自动路由独立分类');
  assert.doesNotMatch(app._autoRouteSectionMarkup(), /autoRouteSummary|运行中|个组合|刷新于/, '自动路由标题旁不再显示运行状态、组合数或刷新时间');
  const gridHtml = byId.get('autoRouteGrid').innerHTML;
  for (const m of models) assert.ok(gridHtml.includes(m.name), `卡片包含 ${m.name}`);
  assert.equal((gridHtml.match(/ml-model-detail-card/g) || []).length, 3, '渲染 3 张模型卡');
  app.renderModelLibrary(app._libraryData, null);
  assert.ok(!byId.get('modelLibraryContent').innerHTML.includes('data-provider-id="__auto__"'),
    'Team 供应商列表不再渲染自动系统供应商卡片');
  assert.ok(!byId.get('modelLibraryContent').innerHTML.includes('自动系统'),
    '模型列表中不再出现“自动系统”供应商名');

  // 2. 搜索/筛选时隐藏独立区块，避免与结果区重复
  app.librarySearch = '自动组合';
  app._renderAutoRouteSection();
  assert.equal(section.style.display, 'none', '搜索时隐藏自动路由独立区块');
  app.librarySearch = '';
  app.libraryProviderFilter = '真实供应商A';
  app._renderAutoRouteSection();
  assert.equal(section.style.display, 'none', '指定供应商筛选时隐藏自动路由独立区块');
  app.libraryProviderFilter = 'all';
  app._renderAutoRouteSection();
  assert.equal(section.style.display, 'block', '清空筛选后恢复显示');

  // 3. 关闭自动系统时显示状态与开启入口
  app._autoRouteProvider = null;
  app._libraryData.auto_system = { ...autoState, enabled: false, status: 'disabled' };
  app._renderAutoRouteSection();
  assert.equal(byId.get('autoRouteGrid').style.display, 'none');
  assert.match(byId.get('autoRouteEmpty').innerHTML, /enableAutoSystem\(\)/, '关闭时提供一键开启按钮');
}

// 4. 旧壳模板尚无静态挂载点时，由 JS 插入到供应商额度之后
{
  const { app, byId } = buildApp({ includeStaticSection: false });
  app._renderAutoRouteSection();
  assert.ok(byId.get('providerQuotaSection').parentNode._insertedAfterQuota, '自动路由区块被插入到供应商额度之后');
}

// 5. 全局搜索结果：自动组合归入“自动路由”分组，不显示“供应商: 自动系统”
{
  const { app, byId, models } = buildApp();
  const regularModel = { model_id: 'm-a', name: '模型A', provider_id: 'prov-a', provider_name: '真实供应商A', team_id: 1, team_name: '我的团队', is_personal: true, model_multiplier: 1 };
  app._renderLibraryGlobalSearchResults({ models: [...models, regularModel] });
  const html = byId.get('modelLibraryContent').innerHTML;
  assert.ok(html.includes('<h3>自动路由</h3>'), '搜索结果包含自动路由分类标题');
  assert.ok(!html.includes('供应商: 自动系统'), '搜索结果不将自动路由标注为供应商');
  assert.ok(html.indexOf('<h3>自动路由</h3>') < html.indexOf('<h3>我的团队</h3>'), '自动路由分组独立展示');
}

// 6. 合并模型卡片与普通模型卡片结构一致：系列标签、干净名称、无描述段落、含延迟吞吐
{
  const { app, models } = buildApp();
  app._renderModelBenchmarkRankings = () => '<div class="benchmark-rankings-mock">榜单</div>';
  const team = { team_id: 1, team_name: '我的团队', is_personal: true };
  const mergeModel = {
    model_id: 'virtual/auto-1-merge-kimi', name: '合并·Kimi K3.2 Flash', display_name: 'Kimi K3.2 Flash',
    provider_id: '__auto__', provider_name: '自动系统', series: 'Kimi', model_multiplier: 0.5,
    is_auto_system: true, is_auto_merge: true, auto_variant: 'merge-kimi',
    description: '同款模型合并 2 家供应商（A / B），单家故障或额度耗尽自动切换',
    test_ok: true, test_latency_ms: 1200, test_tokens_per_second: 50,
  };
  const regularModel = {
    model_id: 'm-kimi', name: 'Kimi K3.2 Flash', provider_id: 'p1', provider_name: '供应商A',
    series: 'Kimi', model_multiplier: 0.5, test_ok: true, test_latency_ms: 1200, test_tokens_per_second: 50,
  };
  const opts = { showProvider: false };
  const mergeHtml = app._renderModelLibraryItem(mergeModel, team, null, false, opts);
  const regularHtml = app._renderModelLibraryItem(regularModel, team, null, false, opts);

  assert.ok(mergeHtml.includes('data-model-id="virtual/auto-1-merge-kimi"'), '合并卡片保留虚拟模型 ID');
  assert.ok(mergeHtml.includes('>Kimi K3.2 Flash</span>') && !mergeHtml.includes('>合并·Kimi K3.2 Flash</span>'), '合并卡片标题展示干净模型名');
  assert.ok(mergeHtml.includes('data-variant="neutral">Kimi</span>'), '合并卡片展示系列标签');
  assert.ok(!mergeHtml.includes('model-library-item-desc'), '合并卡片不展示供应商合并描述段落');
  assert.ok(mergeHtml.includes('benchmark-rankings-mock'), '合并卡片渲染榜单区域');
  assert.match(mergeHtml, /1\.2<span class="ml-card-metric-unit"> s<\/span>/, '合并卡片展示延迟指标');
  assert.match(mergeHtml, /50<span class="ml-card-metric-unit"> t\/s<\/span>/, '合并卡片展示吞吐指标');
  const structureOf = html => (html.match(/<div class="[^"]+"/g) || []).map(s => s.replace(/data-[^=]+="[^"]*"/g, '')).join('|');
  assert.equal(structureOf(mergeHtml), structureOf(regularHtml), '合并模型卡片与普通模型卡片区块结构一致');

  const comboHtml = app._renderModelLibraryItem({ ...models[0] }, team, null, false, opts);
  assert.ok(comboHtml.includes('model-library-item-desc'), '非合并自动组合仍展示自身描述');

  assert.ok(mergeHtml.includes('ml-model-name-wrap is-matched'), '合并卡片未匹配榜单时仍带模型名悬停包装');
  assert.ok(mergeHtml.includes('ml-model-info-tip') && mergeHtml.includes('模型调用名'), '合并卡片提供详情气泡内容');
  const regularUnmatchedHtml = app._renderModelLibraryItem({ ...regularModel, name: 'kimi-k3.2-flash' }, team, null, false, opts);
  assert.ok(!regularUnmatchedHtml.includes('ml-model-name-wrap is-matched'), '普通未匹配模型卡保持原样不强行加虚线');
}

// 7. 自动路由默认只展示当前宽度单行放得下的最近使用卡片，剩余通过按钮展开
{
  const { app, byId, models, context } = buildApp();
  const extra = Array.from({ length: 5 }, (_, i) => ({
    ...models[0], model_id: `virtual/auto-extra-${i}`, id: `virtual/auto-extra-${i}`, name: `自动组合·额外${i + 1}`,
  }));
  app._autoRouteProvider = { ...app._autoRouteProvider, models: [...models, ...extra] };
  const grid = byId.get('autoRouteGrid');
  // 宽 1380px、卡片最小宽 264px、间距 12px → 单行 5 列
  grid.clientWidth = 1380;
  app._autoRouteRowCapacity = app._autoRouteRowCapacity.bind(app);
  const origGetComputedStyle = context.window.getComputedStyle;
  context.window.getComputedStyle = () => ({
    getPropertyValue: name => (name === '--ml-card-min' ? '264px' : ''),
    columnGap: '12px',
    gap: '12px',
  });
  try {
    app._renderAutoRouteSection();
    assert.equal(app._autoRouteRowCapacity(grid), 5, '1380px 宽度下单行容量为 5 个卡片');
    let html = grid.innerHTML;
    assert.equal((html.match(/ml-model-detail-card/g) || []).length, 5, '收起态只渲染 5 张卡片');
    assert.ok(html.includes('自动组合·额外2') && !html.includes('自动组合·额外3'), '优先展示靠前的最近使用卡片');
    const footer = byId.get('autoRouteFooter') || (() => {
      throw new Error('展开按钮容器应已挂载');
    })();
    assert.equal(footer.style.display, 'flex');
    assert.ok(footer.innerHTML.includes('展开剩下 3 个自动路由'), `展开按钮文案正确，实际：${footer.innerHTML}`);
    assert.ok(footer.innerHTML.includes('aria-expanded="false"'));

    app.toggleAutoRouteExpanded();
    html = grid.innerHTML;
    assert.equal((html.match(/ml-model-detail-card/g) || []).length, 8, '展开后渲染全部 8 张卡片');
    assert.ok(footer.innerHTML.includes('收起') && footer.innerHTML.includes('aria-expanded="true"'), '展开后按钮变为收起');

    app.toggleAutoRouteExpanded();
    assert.equal((grid.innerHTML.match(/ml-model-detail-card/g) || []).length, 5, '收起后恢复单行 5 张卡片');

    // 宽度变化为单行 8 个卡片时，按钮隐藏并展示全部
    grid.clientWidth = 2210;
    app._renderAutoRouteSection();
    assert.equal(app._autoRouteRowCapacity(grid), 8, '2210px 宽度下单行容量为 8');
    assert.equal((grid.innerHTML.match(/ml-model-detail-card/g) || []).length, 8);
    assert.equal(footer.style.display, 'none', '单行能全部放下时不显示展开按钮');
  } finally {
    context.window.getComputedStyle = origGetComputedStyle;
  }
}

console.log('model-library auto-route category regression: passed');
