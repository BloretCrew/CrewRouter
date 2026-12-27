#!/usr/bin/env node
'use strict';

// 自包含浏览器验收：管理后台模型库开关在 TEAM 作用域表示 TEAM 授权，在全局作用域表示全局启用。
// 运行：CHROME_BIN=/path/to/chrome node scripts/test-admin-switch-scope-browser.js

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
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return !!hit && (hit === el || el.contains(hit));
      })()`);
      if (ok) { await this.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`); return; }
      await sleep(150);
    }
    throw new Error(`点击目标被遮挡或不可见: ${selector}`);
  }
  async clickSwitch(selector) {
    await this.click(selector);
  }
  close() {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('CDP closed')); }
    this.pending.clear();
    try { this.ws.close(); } catch (_) {}
  }
}

function fixtureApp({ unified = false } = {}) {
  const app = express();
  const state = {
    providerEnabled: { p1: false, p2: true },
    systemEnabled: { m1: true, m2: false, m3: true, m4: true },
    teamGrants: {
      1: { m1: true, m2: false, m3: true, m4: true },
      2: { m1: false, m2: true, m3: false, m4: false }
    },
    writes: [],
    otherWrites: []
  };
  const modelDefs = [
    { id: 'm1', provider: 'p1', name: 'Alpha One' },
    { id: 'm2', provider: 'p1', name: 'Alpha Two' },
    { id: 'm3', provider: 'p2', name: 'Beta One' },
    { id: 'm4', provider: 'p2', name: 'Beta Two' }
  ];
  const providerNames = { p1: 'Alpha Provider', p2: 'Beta Provider' };

  app.use(express.json());
  app.get('/auth/me', (req, res) => res.json({ id: 7, username: 'Admin', isAdmin: true, stats_consent: true }));
  app.use('/api', (req, res) => {
    const p = req.path;
    const json = data => res.json(data);
    if (p === '/instance') return json({ edition: 'team', runtime: 'server', capabilities: { personalProviders: true, teamAdmin: true, multiUser: true } });
    if (p === '/admin/model-library') {
      const teamId = req.query.teamId ? Number(req.query.teamId) : null;
      const view = req.query.view || 'providers';
      const providerFilter = req.query.provider || '';
      const models = modelDefs.filter(m => !providerFilter || m.provider === providerFilter).map(m => ({
        model_id: m.id, id: m.id, name: m.name, provider_id: m.provider, provider_name: providerNames[m.provider],
        provider_enabled: state.providerEnabled[m.provider], system_enabled: state.systemEnabled[m.id],
        enabled: state.systemEnabled[m.id], team_enabled: teamId ? !!state.teamGrants[teamId][m.id] : null,
        system_enabled_count: 1
      }));
      const providers = Object.keys(providerNames).filter(id => !providerFilter || id === providerFilter).map(id => {
        const pm = modelDefs.filter(m => m.provider === id);
        return {
          id, provider_id: id, name: providerNames[id], provider_name: providerNames[id],
          provider_enabled: state.providerEnabled[id], model_count: pm.length,
          system_enabled_count: pm.filter(m => state.systemEnabled[m.id]).length,
          team_enabled_count: teamId ? pm.filter(m => state.teamGrants[teamId][m.id]).length : null,
          tags: []
        };
      });
      return json({
        view, items: view === 'providers' ? providers : models, providers,
        total: view === 'providers' ? providers.length : models.length, page: 1, limit: view === 'providers' ? 20 : 24,
        stats: { provider_count: providers.length, model_count: models.length }, gateways: [],
        provider_options: providers.map(pr => ({ provider_id: pr.id, name: pr.name })), series: []
      });
    }
    if (p === '/admin/teams') return json([{ id: 1, name: 'TEAM 研发', member_count: 3 }, { id: 2, name: 'TEAM 运营', member_count: 2 }]);
    if (p === '/admin/providers/quota' && req.method === 'GET') return json({ providers: [] });
    if (p === '/i18n/catalog') return json({});
    if (req.method !== 'GET') state.writes.push({ method: req.method, path: p, body: req.body });
    const teamModel = p.match(/^\/admin\/teams\/(\d+)\/models\/([^/]+)$/);
    if (teamModel && req.method === 'PUT') {
      const [, teamId, mid] = teamModel;
      state.teamGrants[teamId][mid] = req.body.enabled === true;
      return json({ cleared_keys: 0, enabled: state.teamGrants[teamId][mid] });
    }
    const teamBatch = p.match(/^\/admin\/teams\/(\d+)\/models\/batch$/);
    if (teamBatch && req.method === 'POST') {
      const teamId = teamBatch[1];
      const provider = req.body.provider;
      const ids = modelDefs.filter(m => (!provider || m.provider === provider) && (!Array.isArray(req.body.modelIds) || req.body.modelIds.includes(m.id))).map(m => m.id);
      ids.forEach(id => { state.teamGrants[teamId][id] = req.body.enabled === true; });
      return json({ updated: ids.length, cleared_keys: 0 });
    }
    if (p === '/admin/models/batch-update' && req.method === 'POST') {
      (req.body.ids || []).forEach(id => { state.systemEnabled[id] = req.body.enabled === true; });
      return json({ updated: (req.body.ids || []).length, cleared_keys: 0 });
    }
    const provToggle = p.match(/^\/admin\/providers\/([^/]+)\/toggle-enabled$/);
    if (provToggle && req.method === 'POST') {
      state.providerEnabled[provToggle[1]] = req.body.enabled === true;
      return json({ success: true });
    }
    if (req.method !== 'GET') { state.otherWrites.push({ path: p, body: req.body }); return res.status(400).json({ error: 'unexpected mutation' }); }
    return json({});
  });
  app.use(express.static(path.join(root, 'public')));
  app.get('/admin', (req, res) => res.sendFile(path.join(root, unified ? 'public/pages/app.html' : 'public/pages/admin.html')));
  return { app, state };
}

async function runViewport(width, height, unified) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-switch-scope-'));
  const { app, state } = fixtureApp({ unified });
  const server = http.createServer(app);
  let chrome, cdp;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    chrome = spawn(process.env.CHROME_BIN || 'google-chrome', ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${temp}`, `--window-size=${width},${height}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    chrome.stderr.resume();
    const portFile = path.join(temp, 'DevToolsActivePort');
    for (let i = 0; i < 150 && !fs.existsSync(portFile); i++) await sleep(100);
    assert.ok(fs.existsSync(portFile), 'Chrome 未启动');
    const debug = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').split('\n')[0]}`;
    const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });

    await cdp.send('Page.navigate', { url: `${base}/admin#adminModelLibrary` });
    await cdp.wait(`typeof adminApp !== 'undefined' && !!adminApp.modelLibrary && document.querySelectorAll('#adminModelLibraryPage .aml-provider').length === 2 && document.querySelector('.aml-directory').getAttribute('aria-busy') === 'false'`, '模型库就绪');

    const switchState = (action, id) => `document.querySelector('#adminModelLibraryPage [data-action="${action}"][data-id="${id}"]')?.getAttribute('aria-checked')`;
    const providerSwitch = id => `#adminModelLibraryPage .aml-provider[data-provider="${id}"] blora-switch[data-action="toggle-provider"]`;
    const modelSwitch = id => `[data-action="toggle-model"][data-id="${id}"]`;
    const clickSwitch = async (id, action) => {
      const sel = action === 'provider' ? providerSwitch(id) : modelSwitch(id);
      const beforeWrites = state.writes.length;
      await cdp.wait(`!!document.querySelector(${JSON.stringify(sel)})`, `开关存在 ${id}`);
      await cdp.evaluate(`(() => { const sw = document.querySelector(${JSON.stringify(sel)}); sw.scrollIntoView({ block: 'center', behavior: 'instant' }); const track = sw.querySelector('.blora-switch__track') || sw; track.click(); })()`);
      await sleep(150);
      const delta = state.writes.length - beforeWrites;
      assert.ok(delta <= 1, `单次点击只触发至多一次写请求（${id}）`);
      return delta;
    };
    const acceptDialogIfShown = async () => {
      for (let i = 0; i < 25; i++) {
        if (await cdp.evaluate(`!!document.querySelector('blora-dialog[open] [data-dialog-confirm], .modal-overlay.open [data-dialog-confirm], [data-dialog-confirm]')`)) {
          await cdp.evaluate(`(document.querySelector('blora-dialog[open] [data-dialog-confirm]') || document.querySelector('[data-dialog-confirm]')).click()`);
          return true;
        }
        await sleep(60);
      }
      return false;
    };
    const expand = async id => {
      if (await cdp.evaluate(`document.querySelector('[data-action="expand"][data-id="${id}"]').getAttribute('aria-expanded') !== 'true'`)) {
        await cdp.click(`[data-action="expand"][data-id="${id}"]`);
      }
      await cdp.wait(`!!document.querySelector('[data-provider="${id}"] .aml-model-grid .aml-card')`, `展开 ${id}`);
    };
    const directoryReady = () => cdp.wait(`document.querySelector('.aml-directory').getAttribute('aria-busy') === 'false'`, '目录加载完成');

    // 1. 全局（未选 TEAM）：开关表示全局启用（供应商全局开关、模型全局系统启用）
    assert.equal(await cdp.evaluate(switchState('toggle-provider', 'p1')), 'false', '全局：供应商全局关闭 -> 开关未勾选');
    assert.equal(await cdp.evaluate(switchState('toggle-provider', 'p2')), 'true', '全局：供应商全局开启 -> 开关已勾选');
    assert.ok(await cdp.evaluate(`document.querySelector('#adminModelLibraryPage [data-action="toggle-provider"][data-id="p1"]').getAttribute('aria-label').includes('全局启用供应商')`));
    await expand('p1');
    assert.equal(await cdp.evaluate(switchState('toggle-model', 'm1')), 'true');
    assert.equal(await cdp.evaluate(switchState('toggle-model', 'm2')), 'false');

    // 2. 切到 TEAM 1：开关改为表示 TEAM 授权，不读取 provider_enabled
    await cdp.click('[data-action="team"][data-team="1"]');
    await cdp.wait(`adminApp.modelLibrary.teamId === '1'`, '切换到 TEAM 1');
    await directoryReady();
    assert.equal(await cdp.evaluate(switchState('toggle-provider', 'p1')), 'false', 'TEAM 1：p1 部分授权 -> 供应商开关未勾选（即使全局关闭状态不变）');
    assert.equal(await cdp.evaluate(switchState('toggle-provider', 'p2')), 'true', 'TEAM 1：p2 全部模型已授权 -> 供应商开关勾选');
    assert.ok(await cdp.evaluate(`document.querySelector('#adminModelLibraryPage [data-action="toggle-provider"][data-id="p1"]').getAttribute('aria-label').includes('TEAM 授权供应商')`));
    assert.ok(await cdp.evaluate(`!document.querySelector('#adminModelLibraryPage [data-provider="p1"]').classList.contains('provider-disabled')`), 'TEAM 模式下供应商开关不受全局关闭遮罩影响');

    await expand('p1');
    assert.equal(await cdp.evaluate(switchState('toggle-model', 'm1')), 'true');
    assert.equal(await cdp.evaluate(switchState('toggle-model', 'm2')), 'false');

    // 3. TEAM 模型开关：授权 m2（系统全局未启用，但 TEAM 授权开关可以打开，且不影响全局启用）
    await clickSwitch('m2', 'model');
    await acceptDialogIfShown();
    await cdp.wait(`adminApp.modelLibrary.mutating === false && document.querySelector('.aml-directory').getAttribute('aria-busy') === 'false'`, '模型授权完成');
    await cdp.wait(`document.querySelector('${modelSwitch('m2')}')?.getAttribute('aria-checked') === 'true'`, 'm2 TEAM 授权后开关保持勾选');
    assert.equal(state.systemEnabled.m2, false, 'TEAM 授权不修改模型全局启用');
    assert.equal(state.teamGrants[1].m2, true);
    assert.ok(state.writes.some(w => w.path === '/admin/teams/1/models/m2' && w.body.enabled === true));

    // 供应商开关此时变为全选（m1、m2 均已授权给 TEAM 1）
    await cdp.wait(`document.querySelector('${providerSwitch('p1')}')?.getAttribute('aria-checked') === 'true'`, '模型全部授权后供应商开关联动勾选');
    assert.ok(await cdp.evaluate(`document.querySelector('#adminModelLibraryPage [data-provider="p1"]').textContent.includes('全局已关闭')`), '显示全局已关闭徽标区分状态');

    // 4. TEAM 供应商开关：取消该供应商给 TEAM 1 的授权，不改全局启用，也不影响其它模型或其它 TEAM
    await clickSwitch('p1', 'provider');
    assert.ok(await acceptDialogIfShown(), '出现取消授权确认框');
    await cdp.wait(`adminApp.modelLibrary.mutating === false && document.querySelector('.aml-directory').getAttribute('aria-busy') === 'false'`, '供应商取消授权完成');
    await cdp.wait(`document.querySelector('${providerSwitch('p1')}')?.getAttribute('aria-checked') === 'false'`, '取消后供应商开关变为未勾选');
    assert.equal(state.teamGrants[1].m1, false);
    assert.equal(state.teamGrants[1].m2, false);
    assert.equal(state.teamGrants[2].m1, false);
    assert.equal(state.teamGrants[2].m2, true, '不影响 TEAM 2 的授权');
    assert.equal(state.teamGrants[1].m3, true, '不影响其它供应商的模型授权');
    assert.equal(state.providerEnabled.p1, false, '不修改供应商全局启用');
    assert.ok(state.writes.some(w => w.path === '/admin/teams/1/models/batch' && w.body.enabled === false && w.body.provider === 'p1'));
    assert.ok(!state.writes.some(w => w.path.includes('toggle-enabled')), 'TEAM 模式不调用全局供应商开关接口');

    // 5. 切回全局：开关恢复表示全局启用；全局启用供应商 p1 后 p1 开关打开但 TEAM 授权保持未授权
    await cdp.click('[data-action="team"][data-team=""]');
    await cdp.wait(`adminApp.modelLibrary.teamId === ''`, '切回全局');
    await directoryReady();
    assert.equal(await cdp.evaluate(switchState('toggle-provider', 'p1')), 'false');
    await expand('p1');
    assert.equal(await cdp.evaluate(switchState('toggle-model', 'm2')), 'false', '全局模型开关显示 system_enabled（仍为 false）');

    await clickSwitch('p1', 'provider');
    await cdp.wait(`adminApp.modelLibrary.teamId === '' && document.querySelector('${providerSwitch('p1')}')?.getAttribute('aria-checked') === 'true'`, '全局供应商开关变为开启');
    await directoryReady();
    assert.equal(state.providerEnabled.p1, true, '全局模式调用全局供应商启用');
    assert.ok(state.writes.some(w => w.path === '/admin/providers/p1/toggle-enabled' && w.body.enabled === true));
    assert.equal(state.teamGrants[1].m1, false, '全局启用不改变 TEAM 授权');
    assert.deepEqual(state.otherWrites, [], '无未预期的变更请求');
    assert.deepEqual(cdp.exceptions, [], '无未捕获浏览器异常');
    console.log(`PASS ${width}x${height}${unified ? ' (unified shell)' : ''}: 开关在 TEAM 模式仅控制 TEAM 授权，在全局模式仅控制全局启用`);
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) chrome.kill('SIGKILL');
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
