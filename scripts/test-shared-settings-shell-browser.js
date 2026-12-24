#!/usr/bin/env node
"use strict";
// 共享设置分栏控制器（SettingsShellController）双 scope 验证测试。
// 前置：BLORA_TEST_URL / BLORA_CDP_URL demo 服务与 Chrome。
const assert = require('node:assert/strict');
const sleep = ms => new Promise(r => setTimeout(r, ms));
class CDP {
  constructor(url) {
    this.id = 0; this.pending = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } };
  }
  async send(method, params = {}) {
    await this.ready;
    return new Promise((resolve, reject) => { const id = ++this.id; const timer = setTimeout(() => reject(new Error('timeout')), 20000); this.pending.set(id, { resolve, reject, timer }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}
(async () => {
  const target = await fetch('http://127.0.0.1:18572/json/new?about:blank', {method:'PUT'}).then(r=>r.json());
  const cdp = new CDP(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    for (const [page, hash, app, isAdmin] of [['console', 'settings', 'app', false], ['admin', 'adminSettings', 'adminApp', true]]) {
      for (const width of [1440, 390]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {width, height: 900, deviceScaleFactor: 1, mobile: width === 390});
        await cdp.send('Page.navigate', {url: `http://127.0.0.1:18571/${page}?sh=${width}#${hash}`});
        for (let i=0;i<120;i++) { if (await cdp.evaluate(`typeof ${app} !== 'undefined' && !!${app}.user && !!window.SettingsShellController`)) break; await sleep(100); }
        await sleep(1500);
        await cdp.evaluate(`${app}.navigateTo('${hash}')`);
        await sleep(800);
        const selCat = isAdmin ? 'data-admin-settings-category' : 'data-settings-category';
        const selPanel = isAdmin ? 'data-admin-settings-panel' : 'data-settings-panel';
        const firstCat = await cdp.evaluate(`document.querySelector('#${hash}Page .settings-nav-item[${selCat}]:not([hidden])')?.getAttribute('${selCat}')`);
        assert.ok(firstCat, 'first category found');
        await cdp.evaluate(`${app}.${isAdmin ? 'showAdminSettingsCategory' : 'showSettingsCategory'}('${firstCat}')`);
        await sleep(400);
        const activeCount = await cdp.evaluate(`document.querySelectorAll('#${hash}Page .settings-panel[${selPanel}]:not([hidden])').length`);
        assert.equal(activeCount, 1, 'exactly one visible settings panel');
        assert.ok(await cdp.evaluate(`location.search.includes('${isAdmin ? 'adminSettings' : 'settings'}=${firstCat}')`), 'query param synced');
        await cdp.evaluate(`${app}.${isAdmin ? 'showAdminSettingsOverview' : 'showSettingsOverview'}()`);
        await sleep(400);
        const afterOverview = await cdp.evaluate(`JSON.stringify({view: document.querySelector('#${hash}Page .settings-shell')?.dataset.settingsView, isDetail: ${app}.${isAdmin ? 'isAdminSettingsDetailOpen' : 'isSettingsDetailOpen'}()})`);
        console.log(`${page} ${width}px overview:`, afterOverview);
        assert.ok(await cdp.evaluate(`document.documentElement.scrollWidth <= innerWidth + 2`), 'no overflow');
      }
    }
    console.log('PASS settings-shell controller both scopes');
  } finally {
    cdp.ws.close();
    await fetch('http://127.0.0.1:18572/json/close/' + target.id);
  }
})().catch(e => { console.error(e); process.exit(1); });
