#!/usr/bin/env node
'use strict';

// 自包含浏览器验收：管理后台模型库上方「更多」菜单中的“手动激活一次自动倍率”选项。
// 运行：CHROME_BIN=/path/to/chrome node scripts/test-admin-run-auto-rate-browser.js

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
      await sleep(80);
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
  async realClick(selector) {
    await this.wait(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return !!el && !!el.getClientRects().length && !el.disabled; })()`, `可真实点击 ${selector}`);
    await this.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })`);
    await sleep(120);
    const point = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || !el.getClientRects().length) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    assert.ok(point, `找不到真实点击坐标: ${selector}`);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  close() {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('CDP closed')); }
    this.pending.clear();
    try { this.ws.close(); } catch (_) {}
  }
}

function fixtureApp({ unified = false } = {}) {
  const app = express();
  const state = { runNowCalls: 0, enabled: true, multiplier: 1 };
  app.use(express.json());
  app.get('/auth/me', (req, res) => res.json({ id: 7, username: 'Admin', isAdmin: true, stats_consent: true }));
  app.use('/api', (req, res) => {
    const p = req.path;
    const json = data => res.json(data);
    if (p === '/instance') return json({ edition: 'team', runtime: 'server', capabilities: { personalProviders: true, teamAdmin: true, multiUser: true } });
    if (p === '/admin/model-library') {
      const models = [{ model_id: 'm1', id: 'm1', name: 'Model One', provider_id: 'p1', provider_name: 'P1', provider_enabled: true, system_enabled: true, enabled: true, model_multiplier: state.multiplier }];
      const providers = [{ id: 'p1', provider_id: 'p1', name: 'P1', provider_name: 'P1', provider_enabled: true, model_count: 1, system_enabled_count: 1, tags: [] }];
      const isModels = (req.query.view || 'providers') === 'models';
      return json({
        view: isModels ? 'models' : 'providers', items: isModels ? models : providers, providers,
        total: 1, page: 1, limit: 24, stats: { provider_count: 1, model_count: 1 }, gateways: [], series: [], provider_options: []
      });
    }
    if (p === '/admin/teams') return json([{ id: 1, name: 'Team A', member_count: 1 }]);
    if (p === '/admin/billing-rates/run-now' && req.method === 'POST') {
      state.runNowCalls++;
      if (!state.enabled) return res.status(409).json({ error: '自动倍率尚未启用，请先在系统设置中生成预览并确认启用后再手动执行', skipped: 'disabled' });
      state.multiplier = 1.25;
      return json({ success: true, updated: 1 });
    }
    if (p === '/admin/providers/quota') return json({ providers: [] });
    if (p === '/admin/stats/provider-quota') return json({ accounts: [] });
    if (p === '/i18n/catalog') return json({});
    if (req.method !== 'GET') return res.status(200).json({ success: true });
    return json({});
  });
  app.use(express.static(path.join(root, 'public')));
  app.get('/admin', (req, res) => res.sendFile(path.join(root, unified ? 'public/pages/app.html' : 'public/pages/admin.html')));
  return { app, state };
}

async function runCase(width, height, unified) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-auto-rate-'));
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

    const openMenuAndClick = async () => {
      const trigger = '#adminModelLibraryPage .aml-header blora-dropdown.library-header-more button[slot="trigger"]';
      let opened = false;
      for (let attempt = 0; attempt < 5 && !opened; attempt++) {
        await cdp.wait(`!!document.querySelector(${JSON.stringify(trigger)})`, '模型库更多菜单触发器');
        await cdp.evaluate(`(() => { const t = document.querySelector(${JSON.stringify(trigger)}); t.scrollIntoView({ block: 'center', behavior: 'instant' }); t.click(); })()`);
        await sleep(250);
        opened = await cdp.evaluate(`document.querySelector('#adminModelLibraryPage .aml-header blora-dropdown.library-header-more')?.hasAttribute('data-open') === true`);
      }
      assert.ok(opened, '模型库更多菜单展开');
      const itemSel = '#adminModelLibraryPage .library-header-more .blora-dropdown__item[data-value*="run-auto-multiplier"]';
      await cdp.wait(`!!document.querySelector(${JSON.stringify(itemSel)})`, '菜单项“手动激活一次自动倍率”渲染');
      await cdp.evaluate(`document.querySelector(${JSON.stringify(itemSel)}).click()`);
      await sleep(150);
    };
    const confirmDialog = async (textPattern, accept = true) => {
      try {
        await cdp.wait(`(() => { const dlg = document.querySelector('blora-dialog[open]'); return !!dlg && ${textPattern ? `new RegExp(${JSON.stringify(textPattern)}).test(dlg.textContent)` : 'true'} && !!dlg.querySelector('[data-dialog-confirm]'); })()`, `确认弹窗 ${textPattern || ''}`);
      } catch (err) {
        console.error('confirm diag:', JSON.stringify({
          dialogs: await cdp.evaluate(`[...document.querySelectorAll('blora-dialog, dialog')].map(d => ({ open: d.hasAttribute('open'), text: d.textContent.slice(0, 100), html: d.outerHTML.slice(0, 200) }))`),
          toast: await cdp.evaluate(`document.querySelector('#lg-toast-stack')?.textContent || ''`),
          running: await cdp.evaluate(`adminApp?.modelLibrary?._autoMultiplierRunning`),
          calls: state.runNowCalls,
          dropdowns: await cdp.evaluate(`[...document.querySelectorAll('blora-dropdown')].map(d => ({ cls: d.className, open: d.hasAttribute('data-open') }))`)
        }));
        throw err;
      }
      await cdp.evaluate(`document.querySelector('blora-dialog[open] ${accept ? '[data-dialog-confirm]' : '[data-dialog-cancel]'}').click()`);
    };

    await cdp.send('Page.navigate', { url: `${base}/admin#adminModelLibrary` });
    await cdp.wait(`typeof adminApp !== 'undefined' && !!adminApp.modelLibrary && document.querySelectorAll('#adminModelLibraryPage .aml-provider').length === 1`, '模型库就绪');

    // 1. 正常执行：顶部菜单点击 -> 确认 -> 调用一次 run-now -> 成功 Toast -> 静默刷新模型倍率
    await openMenuAndClick();
    await confirmDialog('手动激活一次自动倍率');
    for (let i = 0; i < 50 && state.runNowCalls < 1; i++) await sleep(100);
    assert.equal(state.runNowCalls, 1, '点击菜单项并确认后调用一次 run-now');
    await cdp.wait(`document.querySelector('#lg-toast-stack')?.textContent.includes('已手动完成一次自动倍率调整，更新 1 个模型')`, '成功 Toast 提示');
    await cdp.wait(`document.querySelector('.aml-directory').getAttribute('aria-busy') === 'false'`, '静默刷新完成');
    await cdp.click('[data-action="expand"][data-id="p1"]');
    await cdp.wait(`document.querySelector('#adminModelLibraryPage .aml-card')?.textContent.includes('1.25')`, '模型卡片倍率刷新为 1.25');

    // 2. 未启用分支：错误 Toast + 询问是否前往系统设置；取消后留在模型库
    state.enabled = false;
    await openMenuAndClick();
    await confirmDialog('手动激活一次自动倍率');
    for (let i = 0; i < 50 && state.runNowCalls < 2; i++) await sleep(100);
    assert.equal(state.runNowCalls, 2);
    await cdp.wait(`document.querySelector('#lg-toast-stack')?.textContent.includes('自动倍率尚未启用')`, '未启用错误 Toast');
    await confirmDialog('系统设置 → 计费与倍率', false);
    await sleep(200);
    assert.equal(await cdp.evaluate(`adminApp.currentPage`), 'adminModelLibrary', '取消跳转后留在模型库');

    // 3. 未启用分支再次执行并确认跳转 -> 进入系统设置 billing 分类
    await openMenuAndClick();
    await confirmDialog('手动激活一次自动倍率');
    for (let i = 0; i < 50 && state.runNowCalls < 3; i++) await sleep(100);
    await confirmDialog('系统设置 → 计费与倍率', true);
    await cdp.wait(`adminApp.currentPage === 'adminSettings' && adminApp._activeAdminSettingsCategory === 'billing'`, '跳转到系统设置计费与倍率面板');

    assert.deepEqual(cdp.exceptions, [], '无未捕获异常');
    console.log(`PASS ${width}x${height}${unified ? ' (unified shell)' : ''}: 顶部菜单可手动激活一次自动倍率、刷新倍率并引导开启`);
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
    await runCase(width, height, unified);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
