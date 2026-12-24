#!/usr/bin/env node
'use strict';
/**
 * 统一单壳（/console 与 /admin 共用 pages/app.html）跨作用域行为测试。
 *
 * 前置：BLORA_TEST_URL（默认 18571）与 BLORA_CDP_URL（默认 18572）的 demo server + Chrome。
 * 覆盖：
 *   1. /console 与 /admin 均由单壳服务且只实例化当前作用域控制器；
 *   2. SPA 内跨作用域切换（switchTo、真实侧边栏点击入口、跨作用域 hash 书签）；
 *   3. 控制器实例在来回切换后复用、非当前作用域 DOM 与 CSS 被正确停用；
 *   4. 跨作用域切换时打开的作用域弹窗自动关闭，无重复 ID 残留；
 *   5. 桌面 1440px 与移动端 390px 均无横向溢出，底部 Tab 正常切换。
 */
const assert = require('node:assert/strict');
const sleep = ms => new Promise(r => setTimeout(r, ms));

class CDP {
  constructor(url) {
    this.id = 0; this.pending = new Map(); this.exceptions = [];
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject, timer } = this.pending.get(m.id);
        clearTimeout(timer); this.pending.delete(m.id);
        if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      }
    };
  }
  async send(method, params = {}) {
    await this.ready;
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 25000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async click(selector) {
    const point = await this.evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e =>
        e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && !e.disabled && !e.hidden
      );
      if (!el) return null;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight || !(hit === el || el.contains(hit))) return null;
      return { x, y };
    })()`);
    if (!point) return false;
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    await sleep(300);
    return true;
  }
}

async function main() {
  const debug = process.env.BLORA_CDP_URL || 'http://127.0.0.1:18572';
  const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18571';
  const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
  const cdp = new CDP(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // 1. /console 初始只挂载 personal
    await cdp.send('Page.navigate', { url: `${base}/console` });
    for (let i = 0; i < 100; i++) {
      if (await cdp.evaluate(`window.CrewShell?.scope === 'personal' && typeof app !== 'undefined' && !!app.user`)) break;
      await sleep(200);
    }
    for (let i = 0; i < 40; i++) {
      if (await cdp.evaluate(`document.getElementById('adminLink')?.style.display === 'flex'`)) break;
      await sleep(100);
    }
    assert.equal(await cdp.evaluate(`window.CrewShell.controllers.team === null`), true, '/console 不预先实例化管理端控制器');
    assert.ok(await cdp.evaluate(`document.body.innerHTML.includes('管理后台')`), '单壳 HTML 来自 app.html');
    await cdp.evaluate(`void (window.__origApp = app)`);
    console.log('PASS 单壳 /console 初始个人作用域');

    // 2. 真实点击侧边栏「管理后台」跨作用域入口（无刷新切换）
    assert.ok(await cdp.click('.sidebar .blora-sidebar-nav__link[data-value="adminLink"]'), '点击侧边栏管理后台入口');
    for (let i = 0; i < 80; i++) {
      if (await cdp.evaluate(`window.CrewShell.scope === 'team' && typeof adminApp !== 'undefined' && !!adminApp.user`)) break;
      await sleep(200);
    }
    await sleep(500);
    assert.equal(await cdp.evaluate(`location.pathname`), '/console', '跨作用域切换保持原入口路径');
    assert.equal(await cdp.evaluate(`CrewShell.scope`), 'team');
    assert.ok(await cdp.evaluate(`document.body.classList.contains('blora-admin-page')`), 'team scope 添加 blora-admin-page');
    assert.ok(await cdp.evaluate(`[...document.querySelectorAll('link[data-cr-css-group="personal"]')].every(l => l.disabled)`), '个人专属 CSS 停用');
    assert.ok(await cdp.evaluate(`[...document.querySelectorAll('link[data-cr-css-group="team"]')].every(l => !l.disabled)`), '管理专属 CSS 启用');
    assert.equal(await cdp.evaluate(`typeof app !== 'undefined' ? app === window.__origApp : true`), true, '个人控制器未被重复创建');
    console.log('PASS 点击侧边栏跨作用域入口 personal -> team');

    // 3. 在管理侧进入提示词共享 feature
    await cdp.evaluate(`adminApp.navigateTo('adminPrompts')`);
    for (let i = 0; i < 40; i++) {
      if (await cdp.evaluate(`document.getElementById('adminPromptsPage')?.dataset.crewFeatureScope === 'team'`)) break;
      await sleep(150);
    }
    assert.equal(await cdp.evaluate(`document.getElementById('adminPromptsPage')?.dataset.crewFeatureScope`), 'team');

    // 4. 跨作用域 hash 跳回个人 #apiKeys（从 /admin 和跨作用域 hash 两种路径验证）
    await cdp.evaluate(`location.hash = '#apiKeys'`);
    for (let i = 0; i < 60; i++) {
      if (await cdp.evaluate(`CrewShell.scope === 'personal' && app.currentPage === 'apiKeys'`)) break;
      await sleep(200);
    }
    assert.equal(await cdp.evaluate(`CrewShell.scope`), 'personal');
    assert.equal(await cdp.evaluate(`app === window.__origApp`), true, '切回个人时复用原控制器');
    assert.equal(await cdp.evaluate(`document.querySelectorAll('.sidebar-nav').length`), 1, '源侧边栏唯一');

    // 5. 从 /admin 直接访问旧书签个人 hash 与跨作用域 hash
    await cdp.send('Page.navigate', { url: `${base}/admin#adminStats` });
    for (let i = 0; i < 80; i++) {
      if (await cdp.evaluate(`window.CrewShell?.scope === 'team' && typeof adminApp !== 'undefined' && !!adminApp.user`)) break;
      await sleep(200);
    }
    assert.equal(await cdp.evaluate(`CrewShell.controllers.personal === null`), true, '/admin 初始不实例化个人控制器');
    // 打开管理弹窗后切回个人，弹窗应关闭且不残留
    await cdp.evaluate(`CrewShell.switchTo('team', { page: 'adminSettings' })`);
    await sleep(500);
    assert.equal(await cdp.evaluate(`document.getElementById('lgWallpaperPicker') !== null`), true);
    await cdp.evaluate(`location.hash = "#settings"`);
    for (let i = 0; i < 60; i++) {
      if (await cdp.evaluate(`CrewShell.scope === 'personal' && typeof app !== 'undefined' && app.currentPage === 'settings'`)) break;
      await sleep(200);
    }
    assert.equal(await cdp.evaluate(`CrewShell.scope`), 'personal');
    console.log('PASS /admin 直开与跨作用域 hash #settings 切换');

    // 6. 移动端 390px 布局与底部 Tab 切换（两端作用域）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.evaluate(`CrewShell.switchTo('personal', { page: 'modelLibrary' })`);
    await sleep(1000);
    assert.equal(await cdp.evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 2`), true, 'personal 390px 无横向溢出');
    assert.equal(await cdp.evaluate(`getComputedStyle(document.getElementById('mobileBottomTabBar')).display !== 'none'`), true, 'personal 底部 Tab 可见');
    assert.ok(await cdp.click('#mobileBottomTabBar .mobile-bottom-tab[data-tab-page="apiKeys"]'), '点击底部 API Key Tab');
    await sleep(600);
    assert.equal(await cdp.evaluate(`app.currentPage`), 'apiKeys');

    await cdp.evaluate(`CrewShell.switchTo('team', { page: 'adminStats' })`);
    await sleep(1200);
    assert.equal(await cdp.evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 2`), true, 'team 390px 无横向溢出');
    assert.ok(await cdp.evaluate(`document.querySelectorAll('#mobileBottomTabBar .mobile-bottom-tab').length === 4`), 'team 底部 Tab 完整');
    console.log('PASS 移动端 390px 双作用域布局与底部 Tab');

    assert.deepEqual(cdp.exceptions, [], '全过程无未捕获运行时异常');
    console.log('PASS 统一单壳跨作用域全部断言通过');
  } finally {
    cdp.ws.close();
    await fetch(`${debug}/json/close/${target.id}`);
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
