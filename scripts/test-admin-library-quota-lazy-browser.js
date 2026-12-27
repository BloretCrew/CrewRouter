#!/usr/bin/env node
'use strict';

// 自包含浏览器验收：管理后台模型库的供应商额度卡片与默认折叠、按需加载、错峰入场动画。
// 运行：CHROME_BIN=/path/to/chrome node scripts/test-admin-library-quota-lazy-browser.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const express = require('express');

const root = path.resolve(__dirname, '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class CDP {
  constructor(url) {
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.mobile = false;
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (!message.id) {
        if (message.method === 'Runtime.exceptionThrown') this.exceptions.push(message.params.exceptionDetails);
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
    };
  }
  async send(method, params = {}) {
    await this.ready;
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  }
  async wait(expression, label = expression) {
    const until = Date.now() + 20000;
    while (Date.now() < until) {
      if (await this.evaluate(expression)) return;
      await sleep(80);
    }
    throw new Error(`等待超时: ${label}`);
  }
  async click(selector) {
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.wait(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return !!el && !!el.getClientRects().length && !el.disabled; })()`, `可点击 ${selector}`);
      await this.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })`);
      await sleep(100);
      const ok = await this.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || !el.getClientRects().length || el.disabled) return false;
        const r = el.getBoundingClientRect();
        const x = r.x + r.width / 2, y = r.y + r.height / 2;
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
        const hit = document.elementFromPoint(x, y);
        return !!hit && (hit === el || el.contains(hit));
      })()`);
      if (ok) { await this.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`); return; }
      await sleep(150);
    }
    throw new Error(`点击目标被遮挡或不可见: ${selector}`);
  }
  close() {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('CDP closed')); }
    this.pending.clear();
    try { this.ws.close(); } catch (_) {}
  }
}

function quotaProviders(periodPct = 42.4) {
  return [
    { id: 'p1', name: 'Alpha Upstream', quota: { periods: [{ key: 'monthly', label: '每月', percent: periodPct, resetsAt: new Date(Date.now() + 86400000).toISOString() }] } },
    { id: 'p2', name: 'Beta Balance', quota: { unit: 'USD', total: 100000000, used: 275.27, remaining: 99999724.73 } },
    { id: 'p3', name: 'Gamma MultiKey', quota: { remaining: 60, total: 100 }, keys: [
      { ok: true, index: 0, label: 'Key A', quota: { total: 100, used: 40, remaining: 60 } },
      { ok: true, index: 1, label: 'Key B', quota: { total: 100, used: 20, remaining: 80 } }
    ] }
  ];
}

function fixtureApp({ unified = false } = {}) {
  const app = express();
  const state = { modelRequests: [], quotaRefreshes: 0, quotaProviders: quotaProviders(), refreshDelayMs: 0 };
  app.use(express.json());
  app.get('/auth/me', (req, res) => res.json({ id: 7, username: 'Fixture', isAdmin: true, stats_consent: true }));
  app.use('/api', (req, res) => {
    const p = req.path;
    if (p === '/instance') return res.json({ edition: 'team', runtime: 'server', capabilities: { personalProviders: true, teamAdmin: true, multiUser: true } });
    if (p === '/admin/model-library') {
      const view = req.query.view || 'providers';
      if (view === 'models') state.modelRequests.push({ url: req.originalUrl, provider: req.query.provider || '' });
      const providers = [1, 2, 3, 4].map(i => ({ id: `p${i}`, provider_id: `p${i}`, name: ['Alpha Upstream', 'Beta Balance', 'Gamma MultiKey', 'Delta Plain'][i - 1], provider_name: ['Alpha Upstream', 'Beta Balance', 'Gamma MultiKey', 'Delta Plain'][i - 1], provider_enabled: true, system_enabled_count: 5, model_count: 5, tags: [] }));
      const models = Array.from({ length: 5 }, (_, i) => ({
        model_id: `m-${req.query.provider || 'all'}-${i}`, name: `Model ${i + 1}`, provider_id: req.query.provider || 'p1',
        provider_name: 'Alpha Upstream', system_enabled: true, provider_enabled: true, enabled: true, test_ok: true, test_latency_ms: 120
      })).filter(m => !req.query.provider || m.provider_id === req.query.provider);
      return res.json({
        view, items: view === 'providers' ? providers : models, providers,
        total: view === 'providers' ? providers.length : models.length, page: 1, limit: view === 'providers' ? 20 : 24,
        stats: { provider_count: providers.length, model_count: 20 }, gateways: [],
        provider_options: providers.map(pr => ({ provider_id: pr.provider_id, name: pr.name })), series: []
      });
    }
    if (p === '/admin/teams') return res.json([{ id: 1, name: 'Team A', member_count: 1, enabled_model_count: 5 }]);
    if (p === '/admin/providers/quota' && req.method === 'GET') return res.json({ providers: state.quotaProviders });
    if (p === '/admin/providers/quota/refresh' && req.method === 'POST') {
      state.quotaRefreshes++;
      const respond = () => res.json({ total: state.quotaProviders.length, failed: 0, providers: state.quotaProviders });
      return state.refreshDelayMs ? setTimeout(respond, state.refreshDelayMs) : respond();
    }
    if (p === '/admin/stats/provider-quota/history') {
      return res.json({
        rows: [{ provider_id: 'p1', provider_name: 'Alpha Upstream', account_id: 'a1', label: '账户', kind: 'window', unit: 'percent', window_key: 'monthly', used_percent: 42.4, status: 'success', checked_at: new Date().toISOString() }],
        total: 1, page: 1, limit: 20
      });
    }
    if (p === '/admin/stats/provider-quota') return res.json({ accounts: [], summary: {}, trend: [], coverage: {} });
    if (p === '/i18n/catalog') return res.json({});
    return res.json({});
  });
  app.use(express.static(path.join(root, 'public')));
  app.get('/admin', (req, res) => res.sendFile(path.join(root, unified ? 'public/pages/app.html' : 'public/pages/admin.html')));
  return { app, state };
}

async function runViewport(width, height, unified = false) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-quota-lazy-'));
  const { app, state } = fixtureApp({ unified });
  const server = http.createServer(app);
  let chrome, cdp;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const chromeBin = process.env.CHROME_BIN || 'google-chrome';
    chrome = spawn(chromeBin, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${temp}`, `--window-size=${width},${height}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    chrome.stderr.resume();
    const portFile = path.join(temp, 'DevToolsActivePort');
    for (let i = 0; i < 150 && !fs.existsSync(portFile); i++) await sleep(100);
    assert.ok(fs.existsSync(portFile), 'Chrome 未启动');
    const debug = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').split('\n')[0]}`;
    const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    cdp.mobile = width < 600;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: cdp.mobile });

    await cdp.send('Page.navigate', { url: `${base}/admin#adminModelLibrary` });
    await cdp.wait(`typeof adminApp !== 'undefined' && !!adminApp.modelLibrary && document.querySelectorAll('#adminModelLibraryPage .aml-provider').length === 4 && document.querySelector('.aml-directory').getAttribute('aria-busy') === 'false'`, '模型库目录加载完成');
    await cdp.wait(`document.querySelectorAll('#adminModelLibraryPage [data-quota-grid] .ml-model-quota-card').length === 3`, '额度卡片渲染完成');

    // 1. 默认全部折叠，且不发起模型列表请求
    const initial = await cdp.evaluate(`(() => ({
      providers: document.querySelectorAll('#adminModelLibraryPage .aml-provider').length,
      collapsed: document.querySelectorAll('#adminModelLibraryPage .aml-provider.collapsed').length,
      expandedBtns: [...document.querySelectorAll('#adminModelLibraryPage [data-action="expand"]')].filter(b => b.getAttribute('aria-expanded') === 'true').length,
      visibleContents: [...document.querySelectorAll('#adminModelLibraryPage .aml-provider-content')].filter(c => !c.hidden && c.getClientRects().length).length,
      renderedCards: document.querySelectorAll('#adminModelLibraryPage .aml-provider .aml-model-grid .aml-card').length,
      oldOverview: !!document.querySelector('#adminModelLibraryPage [data-quota-context="overview"], #adminModelLibraryPage .stats-quota-overview'),
      overflow: document.documentElement.scrollWidth > innerWidth + 1
    }))()`);
    assert.equal(initial.providers, 4);
    assert.equal(initial.collapsed, 4, '进入页面时所有供应商必须折叠');
    assert.equal(initial.expandedBtns, 0);
    assert.equal(initial.visibleContents, 0);
    assert.equal(initial.renderedCards, 0, '折叠状态下不得渲染模型卡片');
    assert.equal(initial.oldOverview, false, '不再使用旧的统计概览卡片');
    assert.equal(initial.overflow, false, '初始无横向溢出');
    assert.deepEqual(state.modelRequests, [], '进入页面时不得加载任何供应商的模型');

    // 2. 供应商额度区块与用户控制台一致：卡片结构、进度、余额、多 Key、供应商摘要
    const quotaCheck = await cdp.evaluate(`(() => {
      const page = document.getElementById('adminModelLibraryPage');
      const section = page.querySelector('[data-quota-section]');
      const grid = page.querySelector('[data-quota-grid]');
      const cards = [...grid.querySelectorAll('.ml-model-quota-card')];
      const b = grid.getBoundingClientRect();
      return {
        title: section.querySelector('h3')?.textContent.trim(),
        hasRefresh: !!section.querySelector('.ml-model-quota-refresh'),
        inLibrary: !!section.closest('#adminModelLibraryPage'),
        sectionVisible: section.getClientRects().length > 0,
        cardCount: cards.length,
        text: grid.textContent,
        progress: [...grid.querySelectorAll('progress.model-quota-progress')].map(p => Number(p.value)),
        remaining: grid.querySelector('.ml-model-quota-remaining')?.textContent,
        total: grid.querySelector('.ml-model-quota-total')?.textContent,
        within: cards.every(c => { const r = c.getBoundingClientRect(); return r.left >= b.left - 1 && r.right <= b.right + 1; }),
        stacked: cards.every((c, i) => i === 0 || c.getBoundingClientRect().top >= cards[i - 1].getBoundingClientRect().bottom - 1),
        summary: document.querySelector('#adminModelLibraryPage [data-provider-quota-summary][data-provider-id="p1"]')?.textContent || '',
        summaryHidden: document.querySelector('#adminModelLibraryPage [data-provider-quota-summary][data-provider-id="p1"]')?.hidden
      };
    })()`);
    assert.ok(quotaCheck.title.includes('供应商额度') && quotaCheck.hasRefresh && quotaCheck.inLibrary && quotaCheck.sectionVisible);
    assert.equal(quotaCheck.cardCount, 3);
    assert.ok(quotaCheck.text.includes('每月') && quotaCheck.text.includes('已用 42%'), quotaCheck.text);
    assert.ok(quotaCheck.text.includes('99,999,724.73') && quotaCheck.total.includes('100,000,000'));
    assert.ok(quotaCheck.text.includes('共 3') === false && quotaCheck.text.includes('共 2'), '多 Key 标签与用户控制台一致');
    assert.ok(quotaCheck.progress.includes(42.4), `进度条保留原始精度: ${JSON.stringify(quotaCheck.progress)}`);
    assert.ok(quotaCheck.within, '额度卡片在网格边界内');
    if (width < 600) assert.ok(quotaCheck.stacked, '移动端额度卡片单列堆叠');
    assert.ok(!quotaCheck.summaryHidden && quotaCheck.summary.includes('42%'), `供应商标题下方额度摘要同步: ${quotaCheck.summary}`);

    // 3. 手动刷新按钮只请求一次上游刷新并更新卡片
    state.refreshDelayMs = 250;
    state.quotaProviders = quotaProviders(55.2);
    const beforeRefresh = state.quotaRefreshes;
    await cdp.click('#adminModelLibraryPage [data-quota-section] .ml-model-quota-refresh');
    await cdp.wait(`document.querySelector('#adminModelLibraryPage [data-quota-section] .ml-model-quota-refresh').disabled === true`, '刷新期间按钮进入 loading 禁用态');
    await cdp.wait(`document.querySelector('#adminModelLibraryPage [data-quota-section] .ml-model-quota-refresh').disabled === false && document.querySelector('#adminModelLibraryPage [data-quota-grid]').textContent.includes('已用 55%')`, '刷新完成并渲染新额度');
    assert.equal(state.quotaRefreshes, beforeRefresh + 1, '手动刷新只触发一次 POST');
    state.refreshDelayMs = 0;

    // 4. 点击供应商名称打开管理端额度历史弹窗并关闭
    await cdp.click('#adminModelLibraryPage [data-quota-grid] .quota-history-title[data-quota-provider="p1"]');
    await cdp.wait(`document.getElementById('quotaHistoryDialog')?.hasAttribute('open') && document.querySelector('#quotaHistoryDialog .quota-history-rows tbody tr')`, '额度历史弹窗打开且加载记录');
    for (let attempt = 0; attempt < 4; attempt++) {
      await cdp.click('#quotaHistoryDialog .modal-close');
      await sleep(250);
      if (await cdp.evaluate(`!document.getElementById('quotaHistoryDialog')?.hasAttribute('open')`)) break;
    }
    assert.equal(await cdp.evaluate(`document.getElementById('quotaHistoryDialog')?.hasAttribute('open')`), false, '额度历史弹窗关闭');

    // 5. 点击展开时才请求模型，卡片按顺序错峰入场（后续卡片在前一张完成前开始出现）
    assert.deepEqual(state.modelRequests, []);
    await cdp.click('#adminModelLibraryPage [data-action="expand"][data-id="p1"]');
    await cdp.wait(`document.querySelectorAll('[data-provider="p1"] .aml-model-grid .aml-card').length === 5`, '点击后加载出 5 张模型卡片');
    const stagger = await cdp.evaluate(`(() => {
      const el = document.querySelector('[data-provider="p1"]');
      const cards = [...el.querySelectorAll('.aml-model-grid .aml-card')];
      const content = el.querySelector('.aml-provider-content');
      return {
        expanded: el.querySelector('[data-action="expand"]').getAttribute('aria-expanded'),
        collapsedClass: el.classList.contains('collapsed'),
        contentVisible: !content.hidden && content.getClientRects().length > 0,
        delays: cards.map(c => parseFloat(c.style.animationDelay)),
        animated: cards.map(c => c.classList.contains('aml-card-stagger-in')),
        animNames: cards.map(c => getComputedStyle(c).animationName),
        otherProvidersModelCalls: 0
      };
    })()`);
    assert.equal(stagger.expanded, 'true');
    assert.equal(stagger.collapsedClass, false);
    assert.ok(stagger.contentVisible);
    assert.deepEqual(stagger.delays, [0, 35, 70, 105, 140], `错峰间隔按顺序递增且不太慢: ${JSON.stringify(stagger.delays)}`);
    assert.ok(stagger.animated.every(Boolean), '展开时卡片带有入场动画类');
    assert.ok(stagger.animNames.every(n => n.includes('aml-card-stagger-enter')), `计算动画名: ${JSON.stringify(stagger.animNames)}`);
    assert.deepEqual(state.modelRequests.map(r => r.provider), ['p1'], '只为用户点击展开的供应商加载模型');

    // 动画进行中：第 1 张正在出现时第 2、3 张也已开始过渡（非串行等待完成）
    const overlap = await cdp.evaluate(`new Promise(resolve => {
      setTimeout(() => {
        const cards = [...document.querySelectorAll('[data-provider="p1"] .aml-model-grid .aml-card')];
        resolve(cards.slice(0, 3).map(c => Number(getComputedStyle(c).opacity)));
      }, 60);
    })`);
    assert.ok(overlap[0] < 1 && overlap[1] < 1, `动画错峰重叠进行: ${JSON.stringify(overlap)}`);

    // 折叠后内容隐藏；再次展开复用缓存并重新播放入场动画
    await cdp.click('#adminModelLibraryPage [data-action="expand"][data-id="p1"]');
    assert.equal(await cdp.evaluate(`document.querySelector('[data-provider="p1"] .aml-provider-content').hidden`), true);
    const callsBeforeReexpand = state.modelRequests.length;
    await cdp.click('#adminModelLibraryPage [data-action="expand"][data-id="p1"]');
    await cdp.wait(`!document.querySelector('[data-provider="p1"] .aml-provider-content').hidden`);
    assert.ok(await cdp.evaluate(`document.querySelectorAll('[data-provider="p1"] .aml-card-stagger-in').length === 5`));
    assert.equal(state.modelRequests.length, callsBeforeReexpand, '再次展开缓存供应商不重复请求');

    // 展开另一个供应商 p2 也只加载它自己的模型
    await cdp.click('#adminModelLibraryPage [data-action="expand"][data-id="p2"]');
    await cdp.wait(`document.querySelectorAll('[data-provider="p2"] .aml-model-grid .aml-card').length === 5`);
    assert.deepEqual(state.modelRequests.map(r => r.provider), ['p1', 'p2']);

    assert.equal(await cdp.evaluate(`document.documentElement.scrollWidth <= innerWidth + 1`), true, '操作完成后无横向溢出');
    assert.deepEqual(cdp.exceptions, [], '浏览器无未捕获异常');
    console.log(`PASS ${width}x${height}${unified ? ' (unified shell)' : ''}: 管理端额度卡片/刷新/历史与控制台一致；供应商默认折叠零模型请求；点击按需加载与错峰重叠动画`);
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) { chrome.kill('SIGKILL'); }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

(async () => {
  for (const [width, height, unified] of [[1440, 900, false], [390, 844, false], [1440, 900, true], [390, 844, true]]) {
    await runViewport(width, height, unified);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
