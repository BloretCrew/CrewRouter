#!/usr/bin/env node
'use strict';

/**
 * 模型库分组折叠回归测试（移动端 + 桌面端）。
 *
 * 背景：移动端 mobile-pages.css 用 `display: flex !important` 覆盖了折叠规则的 `display: none`，
 * 导致「已收藏」折叠后留下一大块透明占位、供应商折叠后仍露出「加载中…」占位与额度摘要。
 * 本测试同时验证已收藏折叠状态在筛选重渲染与测试结果刷新后仍然保留。
 *
 * 运行：node scripts/test-model-library-collapse-browser.js
 */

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
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (!message.id) {
        if (message.method === 'Runtime.exceptionThrown') {
          this.exceptions.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text);
        }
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
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 45000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  }
  async wait(expression) {
    const until = Date.now() + 30000;
    while (Date.now() < until) {
      try { if (await this.evaluate(expression)) return; } catch (_) { /* retry */ }
      await sleep(150);
    }
    throw new Error(`等待页面状态超时: ${expression}`);
  }
  close() { try { this.ws.close(); } catch (_) { /* ignore */ } }
}

function makeModel(teamId, providerId, providerName, index) {
  const modelId = `${providerId}-model-${index}`;
  return {
    id: `${teamId}::${modelId}`,
    model_id: modelId,
    name: `${providerName} Model ${index}`,
    upstream_model_id: modelId,
    provider: providerId,
    provider_id: providerId,
    provider_name: providerName,
    team_id: teamId,
    team_name: '个人空间',
    is_personal: true,
    enabled: true,
    system_enabled: true,
    provider_enabled: true,
    series: 'Alpha',
    model_multiplier: 1
  };
}

function fixture() {
  const app = express();
  app.use(express.json());
  const teamId = 1;
  const providerDefs = [
    { id: 'alpha-provider', name: 'alpha-provider', count: 1 },
    { id: 'beta-provider', name: 'beta-provider', count: 3 }
  ];
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/') && !req.path.startsWith('/auth/')) return next();
    res.set('Cache-Control', 'no-store');
    const json = data => res.json(data);
    if (req.path === '/auth/me') return json({ id: 7, username: 'Fixture', isAdmin: false, stats_consent: true });
    if (req.path === '/api/instance') {
      return json({ edition: 'personal', runtime: 'server', capabilities: { personalProviders: true, teamAdmin: false, multiUser: false, teamProjects: false, teamAuditLogs: false } });
    }
    if (req.path === '/api/i18n/catalog') {
      return json(JSON.parse(fs.readFileSync(path.join(root, 'lang', 'zh.json'), 'utf8')));
    }
    if (req.path === '/api/user/model-library') {
      const starred = Array.from({ length: 7 }, (_, i) => {
        const model = makeModel(teamId, i % 2 ? 'beta-provider' : 'alpha-provider', i % 2 ? 'beta-provider' : 'alpha-provider', i);
        return { ...model, is_starred: true };
      });
      return json({
        teams: [{
          team_id: teamId,
          team_name: '个人空间',
          is_personal: true,
          is_default: true,
          providers: providerDefs.map(p => ({
            provider_id: p.id,
            provider_name: p.name,
            provider_enabled: true,
            model_count: p.count,
            visible_model_count: p.count,
            models_loaded: false,
            models: [],
            tags: []
          }))
        }],
        personalProviders: [],
        starred_models: starred
      });
    }
    const modelsMatch = req.path.match(/^\/api\/user\/team\/(\d+)\/provider\/([^/]+)\/models$/);
    if (modelsMatch) {
      const def = providerDefs.find(p => p.id === modelsMatch[2]) || { name: modelsMatch[2], count: 2 };
      const models = Array.from({ length: def.count }, (_, i) => makeModel(Number(modelsMatch[1]), modelsMatch[2], def.name, i));
      return json({ models, pagination: { page: 1, limit: 50, total: models.length, total_pages: 1, has_prev: false, has_next: false } });
    }
    if (req.path === '/api/user/current-model') return json({ currentModel: null });
    if (req.path === '/api/user/api-keys' || req.path === '/api/user/teams' || req.path === '/api/user/provider-tags') return json([]);
    if (req.path === '/api/plugins/runtime') return json({ plugins: [], defaultTheme: '' });
    if (req.path === '/api/plugins/user-theme') return json({ themeId: '' });
    if (req.path === '/api/user/providers/quota' || req.path.startsWith('/api/user/trace-sessions')) return json([]);
    return json({});
  });

  const assets = new Map();
  (function snapshot(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) snapshot(file);
      else if (/\.(js|css|html|json|svg)$/.test(entry.name)) {
        assets.set('/' + path.relative(path.join(root, 'public'), file).split(path.sep).join('/'), fs.readFileSync(file));
      }
    }
  })(path.join(root, 'public'));

  app.get('/console', (req, res) => res.type('html').send(assets.get('/pages/app.html')));
  app.use((req, res, next) => (assets.has(req.path) ? res.type(path.extname(req.path)).send(assets.get(req.path)) : next()));
  app.use('/blora', require('../server/blora-resources').createBloraResourceRouter());
  app.use(express.static(path.join(root, 'public')));
  return http.createServer(app);
}

const snapshotExpression = `(() => {
  const box = sel => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return { display: getComputedStyle(el).display, height: Math.round(rect.height), cls: el.className };
  };
  const starredHeader = document.querySelector('.ml-starred-header');
  const h3 = starredHeader?.querySelector('h3')?.getBoundingClientRect();
  const count = starredHeader?.querySelector('.ml-provider-model-count')?.getBoundingClientRect();
  const chevron = starredHeader?.querySelector('.ml-collapse-icon')?.getBoundingClientRect();
  const provider = document.querySelector('.model-library-provider');
  return {
    starred: box('.model-library-starred'),
    starredList: box('.model-library-starred > .model-library-list'),
    starredAria: starredHeader?.getAttribute('aria-expanded'),
    starredOrder: h3 && count && chevron ? { h3Left: Math.round(h3.left), countLeft: Math.round(count.left), chevLeft: Math.round(chevron.left) } : null,
    provider: provider ? { height: Math.round(provider.getBoundingClientRect().height) } : null,
    providerHeaderHeight: provider ? Math.round(provider.querySelector(':scope > .model-library-provider-header').getBoundingClientRect().height) : 0,
    providerList: box('.model-library-provider > .model-library-list'),
    providerSummary: box('.model-library-provider [data-provider-quota-summary]'),
    providerItems: document.querySelectorAll('.model-library-provider .model-library-item').length
  };
})()`;

async function runViewport(cdp, base, width) {
  const tag = `${width}px`;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width <= 640 });
  await cdp.send('Page.navigate', { url: `${base}/console?collapseFixture=${width}&t=${Date.now()}#modelLibrary` });
  await cdp.wait("typeof app !== 'undefined' && typeof app.loadModelLibrary === 'function'");
  await sleep(1500);
  await cdp.evaluate("document.querySelectorAll('blora-dialog[open], dialog[open]').forEach(d => { d.close?.(); d.removeAttribute('open'); })");
  await cdp.evaluate('(async () => { try { await app.loadModelLibrary(); } catch (_) {} })()');
  await cdp.wait("document.querySelectorAll('.model-library-starred .model-library-item').length >= 7");
  await sleep(600);
  const state = () => cdp.evaluate(snapshotExpression);

  let s = await state();
  assert.notEqual(s.starredList.display, 'none', `${tag} 初始已收藏应展开`);

  await cdp.evaluate("document.querySelector('.ml-starred-header').click()");
  await sleep(350);
  s = await state();
  assert.equal(s.starredList.display, 'none', `${tag} 已收藏折叠后列表必须隐藏`);
  assert.equal(s.starredList.height, 0, `${tag} 已收藏折叠后列表高度必须为 0`);
  assert.equal(s.starredAria, 'false', `${tag} 已收藏折叠后 aria-expanded 应为 false`);

  await cdp.evaluate('app.filterAndRenderModelLibrary()');
  await sleep(500);
  s = await state();
  assert.ok(s.starred.cls.includes('collapsed') && s.starredList.display === 'none', `${tag} 筛选重渲染后已收藏应保持折叠`);

  await cdp.evaluate('app._refreshExpandedProviderLists()');
  await sleep(300);
  s = await state();
  assert.ok(s.starred.cls.includes('collapsed') && s.starredList.display === 'none', `${tag} 测试结果刷新后已收藏应保持折叠`);

  await cdp.evaluate("document.querySelector('.ml-starred-header').click()");
  await sleep(350);
  s = await state();
  assert.ok(!s.starred.cls.includes('collapsed') && s.starredList.display !== 'none', `${tag} 再次点击已收藏应展开`);

  if (width <= 640 && s.starredOrder) {
    assert.ok(s.starredOrder.h3Left < 60 && s.starredOrder.countLeft > s.starredOrder.h3Left && s.starredOrder.chevLeft > s.starredOrder.countLeft,
      `${tag} 已收藏头部顺序应为「标题在左、数量与箭头在右」: ${JSON.stringify(s.starredOrder)}`);
  }

  await cdp.evaluate(`(() => {
    const provider = document.querySelector('.model-library-provider');
    provider.classList.add('collapsed');
    const summary = provider.querySelector('[data-provider-quota-summary]');
    summary.hidden = false;
    summary.innerHTML = '<div class="quota-summary-card">5h 额度</div>';
  })()`);
  await sleep(150);
  s = await state();
  assert.equal(s.providerList.display, 'none', `${tag} 供应商折叠后模型列表必须隐藏（不得露出加载中占位）`);
  assert.equal(s.providerSummary.display, 'none', `${tag} 供应商折叠后额度摘要必须隐藏`);
  assert.ok(s.provider.height <= s.providerHeaderHeight + 4, `${tag} 供应商折叠后高度应约等于头部高度: ${JSON.stringify(s)}`);

  await cdp.evaluate("document.querySelector('.model-library-provider > .model-library-provider-header').click()");
  await cdp.wait("document.querySelectorAll('.model-library-provider .model-library-item').length > 0");
  await sleep(400);
  s = await state();
  assert.notEqual(s.providerList.display, 'none', `${tag} 供应商展开后列表应可见`);
  assert.ok(s.providerItems > 0, `${tag} 供应商展开后应渲染模型卡`);
  assert.deepEqual(cdp.exceptions, [], `${tag} 页面不应出现未捕获异常`);
  console.log(`PASS ${tag}: 已收藏与供应商分组折叠不再残留空白/加载占位，折叠状态在重渲染与刷新后保留`);
}

async function main() {
  assert.equal(typeof WebSocket, 'function', '需要 Node.js 22+');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-model-library-collapse-'));
  const server = fixture();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  let chrome, cdp, chromeLog = '';
  try {
    chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
      '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-extensions', '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0', `--user-data-dir=${temp}`,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    chrome.stderr.on('data', chunk => { chromeLog = (chromeLog + chunk).slice(-12000); });
    const portFile = path.join(temp, 'DevToolsActivePort');
    for (let i = 0; !fs.existsSync(portFile) && i < 150; i++) {
      if (chrome.exitCode !== null) throw new Error(chromeLog);
      await sleep(100);
    }
    assert.ok(fs.existsSync(portFile), chromeLog);
    const debug = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').split('\n')[0]}`;
    const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setBlockedURLs', { urls: ['https://*'] });
    for (const width of [390, 1440]) await runViewport(cdp, base, width);
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) chrome.kill('SIGKILL');
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => { console.error(error); process.exit(1); });
