#!/usr/bin/env node
'use strict';
// 浏览器回归测试：模型库开关模型、取消确认、测试模型与目录变更通知后走静默刷新，
// 不清空目录闪骨架屏、不丢失展开状态，取消确认时开关视觉状态恢复正确。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const express = require('express');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class CDP {
  constructor(url) {
    this.id = 0;
    this.pending = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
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
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  }
  close() { this.ws.close(); }
}

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function main() {
  const serverApp = express();
  serverApp.use(express.static(path.resolve(__dirname, '../public')));
  serverApp.get('/', (_req, res) => res.send(`<!doctype html><meta charset="utf-8">
    <style>.blora-switch{display:inline-block;width:36px;height:20px;background:#ccc;cursor:pointer}</style>
    <div id="host"></div><script src="/vendor/blora-2.1.0/blora.global.js"></script>
    <script src="/js/admin-library-console-view.js"></script>
    <script src="/js/admin-model-library.js"></script>`));
  const server = serverApp.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = await freePort();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-silent-refresh-'));
  const chrome = spawn(process.env.CHROME_BIN || '/usr/local/bin/google-chrome', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run',
    '--disable-background-networking', '--disable-extensions', '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`, `--user-data-dir=${directory}`, 'about:blank',
  ], { stdio: 'ignore' });

  let cdp;
  try {
    let target;
    for (let i = 0; i < 100 && !target; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        const list = await res.json();
        target = list.find(item => item.type === 'page');
      } catch (_) {}
      if (!target) await sleep(100);
    }
    assert.ok(target, 'Chrome CDP target not found');
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    for (let i = 0; i < 50; i++) {
      if (await cdp.evaluate(`typeof window.AdminModelLibrary === 'function' && Boolean(customElements.get('blora-switch'))`).catch(() => false)) break;
      await sleep(100);
    }
    await cdp.evaluate(`(async () => {
      window.__state = { enabled: true, batchCalls: 0, testCalls: 0, skeletonSeen: false };
      window.__confirmAnswer = true;
      window.confirm = () => window.__confirmAnswer;
      await customElements.whenDefined('blora-switch');
      window.AdminLibraryText = (key, vars) => String(key).replace(/\\{(\\w+)\\}/g, (m, n) => vars && vars[n] != null ? vars[n] : m);
      const s = window.__state;
      window.fetch = async (url, options = {}) => {
        const textUrl = String(url);
        if (textUrl.startsWith('/api/admin/model-library?')) {
          await new Promise(r => setTimeout(r, 100));
          if (textUrl.includes('view=models')) {
            return { ok: true, json: async () => ({ items: [{ model_id: 'm1', provider_id: 'p1', name: 'Model One', system_enabled: s.enabled, enabled: s.enabled, provider_enabled: true, model_kind: 'chat' }], total: 1, limit: 24, page: 1 }) };
          }
          return { ok: true, json: async () => ({
            view: 'providers',
            items: [{ id: 'p1', name: 'Provider One', enabled: true, provider_enabled: true, model_count: 1, system_enabled_count: s.enabled ? 1 : 0 }],
            total: 1, page: 1, limit: 20, gateways: [], stats: { provider_count: 1, model_count: 1 },
            provider_options: [{ id: 'p1', name: 'Provider One' }], series: [], series_options: [],
          }) };
        }
        if (textUrl === '/api/admin/models/batch-update') {
          s.batchCalls++;
          await new Promise(r => setTimeout(r, 200));
          s.enabled = false;
          return { ok: true, json: async () => ({ updated: 1, cleared_keys: 0 }) };
        }
        return { ok: true, json: async () => ({ providers: [], items: [] }) };
      };
      const app = {
        _instance: { capabilities: { teamAdmin: false } },
        _parseAdminHash: () => ({}),
        testModel: async (id, btn) => { s.testCalls++; window.__testBtn = btn; },
      };
      const lib = new window.AdminModelLibrary(app);
      window.__lib = lib;
      lib.mount(document.querySelector('#host'));
      await lib.load();
      lib.expanded.add('p1');
      lib.renderDirectory();
      await lib.loadProvider('p1');
      lib._skeletonWatch = new MutationObserver(() => {
        if (lib.container.querySelector('.aml-directory .aml-skeleton, .aml-directory .aml-skeleton-grid')) s.skeletonSeen = true;
      });
      lib._skeletonWatch.observe(lib.container.querySelector('.aml-directory'), { childList: true, subtree: true });
      return true;
    })()`);

    const swSelector = 'blora-switch[data-action="toggle-model"]';
    // 真实鼠标点击开关，模拟用户操作
    const clickSwitch = async () => {
      await cdp.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(swSelector)});
        el.click();
        return true;
      })()`);
    };

    // 1. 关闭模型开关：异步执行期间及完成后都不能闪骨架屏，展开状态保留
    await clickSwitch();
    await sleep(50);
    const midCheck = await cdp.evaluate(`({ batchCalls: __state.batchCalls, skeletons: document.querySelectorAll('.aml-skeleton, .aml-skeleton-grid').length })`);
    assert.equal(midCheck.batchCalls, 1, 'toggle should send one batch update request');
    assert.equal(midCheck.skeletons, 0, 'skeleton shown mid-toggle');
    await sleep(700);
    const afterToggle = await cdp.evaluate(`(() => {
      const sw = document.querySelector(${JSON.stringify(swSelector)});
      return { enabled: __state.enabled, checked: sw.hasAttribute('checked'), dataEnabled: sw.dataset.enabled, skeletonSeen: __state.skeletonSeen, expanded: __lib.expanded.has('p1'), contentHidden: document.querySelector('.aml-provider-content').hidden };
    })()`);
    assert.deepEqual(afterToggle, { enabled: false, checked: false, dataEnabled: 'true', skeletonSeen: false, expanded: true, contentHidden: false });

    // 2. 取消确认：先把模型恢复为启用，再点击关闭并在 confirm 中取消，开关应恢复勾选且不发送请求
    await cdp.evaluate(`(async () => { window.__confirmAnswer = true; window.__state.enabled = true; await window.__lib.load({ silent: true }); window.__confirmAnswer = false; window.__beforeCancelCalls = window.__state.batchCalls; })()`);
    await clickSwitch();
    await sleep(300);
    const afterCancel = await cdp.evaluate(`(() => {
      const sw = document.querySelector(${JSON.stringify(swSelector)});
      return { delta: window.__state.batchCalls - window.__beforeCancelCalls, checked: sw.hasAttribute('checked'), inputChecked: sw.querySelector('input')?.checked };
    })()`);
    assert.deepEqual(afterCancel, { delta: 0, checked: true, inputChecked: true });

    // 3. 测试模型与目录变更通知不闪骨架屏
    await cdp.evaluate(`(() => {
      const btn = document.createElement('button');
      btn.dataset.action = 'test-model';
      btn.dataset.id = 'm1';
      document.querySelector('.aml-directory').appendChild(btn);
      btn.click();
      btn.remove();
    })()`);
    await sleep(300);
    const afterTest = await cdp.evaluate(`({ testCalls: __state.testCalls, btnArg: window.__testBtn === null, skeletonSeen: __state.skeletonSeen, cards: document.querySelectorAll('.aml-card').length })`);
    assert.deepEqual(afterTest, { testCalls: 1, btnArg: true, skeletonSeen: false, cards: 1 });

    await cdp.evaluate(`window.__lib.catalogChanged()`);
    await sleep(300);
    const afterCatalog = await cdp.evaluate(`({ skeletonSeen: __state.skeletonSeen, providers: document.querySelectorAll('.aml-provider').length })`);
    assert.deepEqual(afterCatalog, { skeletonSeen: false, providers: 1 });

    console.log('PASS admin model library silent refresh browser flow');
  } finally {
    cdp?.close();
    chrome.kill('SIGKILL');
    server.closeAllConnections(); server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exit(1); });
