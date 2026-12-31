#!/usr/bin/env node
'use strict';

/**
 * 「管理后台 <-> 返回用户控制台」跨作用域入口显隐与稳定性回归测试。
 *
 * 自启动隔离 fixture 服务与无头 Chrome，无需外部服务：
 *   node scripts/test-admin-switch-entry-browser.js
 *
 * 覆盖：
 *   1. /console 首屏管理员可见「管理后台」入口；
 *   2. 多次来回切换作用域（SPA switchTo 与真实点击）后，「管理后台」与「返回用户控制台」
 *      仍可见、顺序正确且不重复累积源节点；
 *   3. 移动端抽屉打开后同样能看到「管理后台」入口；
 *   4. 直接以 /admin 首次进入后再切回个人控制台，个人控制器首次初始化后入口正常出现。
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
const sleep = ms => new Promise(r => setTimeout(r, ms));

class CDP {
  constructor(url) {
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        clearTimeout(timer);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      } else if (message.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || '');
      }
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
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async wait(expression, label = expression, timeout = 30000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      if (await this.evaluate(expression).catch(() => false)) return;
      await sleep(150);
    }
    throw new Error(`等待超时: ${label}`);
  }
  async click(selector) {
    const point = await this.evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e =>
        e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none' && !e.hidden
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
    await sleep(250);
    return true;
  }
}

function createFixtureApp() {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const p = req.path;
    if (p === '/auth/me') return res.json({ id: 1, username: 'Admin', isAdmin: true, stats_consent: true });
    if (p === '/api/instance') return res.json({
      edition: 'team',
      runtime: 'server',
      capabilities: {
        personalProviders: true, teamAdmin: true, multiUser: true, adminStats: true,
        teamPolicies: true, teamAuditLogs: true, auditLogs: true, projects: true,
      },
    });
    if (p === '/i18n/catalog') return res.json({});
    if (p === '/api/config') return res.json({ demo: true });
    if (p === '/api/admin/settings' && req.method === 'GET') return res.json({ stats_report_enabled: false });
    if (p.startsWith('/api/')) return res.json(Array.isArray(req.body) ? [] : {});
    return next();
  });
  app.use('/blora', require('../server/blora-resources').createBloraResourceRouter());
  app.use(express.static(path.join(root, 'public')));
  const sendShell = (req, res) => res.sendFile(path.join(root, 'public/pages/app.html'));
  app.get('/console', sendShell);
  app.get('/admin', sendShell);
  return app;
}

async function launchChrome(userDataDir) {
  const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-extensions', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--window-size=1440,900', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  chrome.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  try {
    for (let i = 0; i < 150 && !fs.existsSync(portFile); i++) {
      if (chrome.exitCode !== null) throw new Error(stderr || 'Chrome 启动失败');
      await sleep(100);
    }
    assert.ok(fs.existsSync(portFile), stderr || 'Chrome 未启动');
    return { chrome, debug: `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').split('\n')[0]}` };
  } catch (err) {
    chrome.kill('SIGKILL');
    throw err;
  }
}

async function run() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-entry-chrome-'));
  const server = http.createServer(createFixtureApp());
  let chrome;
  let cdp;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const launched = await launchChrome(tempDir);
    chrome = launched.chrome;
    const debug = launched.debug;
    const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(15000) }).then(r => r.json());
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Page.bringToFront').catch(() => {});
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    await cdp.send('Page.navigate', { url: `${base}/console` });
    await cdp.wait(`window.CrewShell?.scope === 'personal' && window.app?.user?.isAdmin === true && document.getElementById('adminLink')?.style.display === 'flex'`, '首屏管理员状态就绪');

    const navState = () => cdp.evaluate(`(() => {
      const vis = el => !!el && !el.hidden && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none';
      const links = [...document.querySelectorAll('.sidebar .business-sidebar-host .blora-sidebar-nav__link')];
      const adminLink = document.getElementById('adminLink');
      const retItem = document.querySelector('.sidebar-nav .nav-item[data-cr-cross-scope="personal"]');
      const adminRendered = links.find(l => l.dataset.value === 'adminLink');
      const retValue = retItem ? (retItem.dataset.page || retItem.id || 'personalConsole') : '';
      const retRendered = links.find(l => {
        const v = l.dataset.value || '';
        return retItem && (v === retValue || v === retItem.id || v === 'external-cross' || (retItem.textContent.trim() === l.textContent.trim()));
      });
      const groups = [...document.querySelectorAll('.sidebar .business-sidebar-host .blora-sidebar-nav__group')];
      const lastGroupLinks = [...(groups[groups.length - 1]?.querySelectorAll('.blora-sidebar-nav__link') || [])].filter(vis);
      return {
        scope: CrewShell.scope,
        adminExists: !!adminLink,
        adminDisplay: adminLink?.style.display || '',
        adminRenderedVisible: vis(adminRendered),
        retRenderedVisible: vis(retRendered),
        lastGroupText: lastGroupLinks.map(l => l.textContent.trim()).join(','),
        navItemCount: document.querySelectorAll('.sidebar-nav .nav-item').length,
        personalConsolePageItems: document.querySelectorAll('.sidebar-nav .nav-item[data-page="personalConsole"]').length,
      };
    })()`);

    const s0 = await navState();
    assert.ok(s0.adminRenderedVisible, `首屏侧边栏应显示管理后台入口: ${JSON.stringify(s0)}`);
    assert.equal(await cdp.click('.sidebar .business-sidebar-host .blora-sidebar-nav__link[data-value="adminLink"]'), true, '点击侧边栏管理后台入口');
    await cdp.wait(`CrewShell.scope === 'team'`, '切换到管理后台作用域');
    await sleep(400);

    for (let round = 1; round <= 3; round++) {
      const tState = await navState();
      assert.ok(tState.retRenderedVisible, `第 ${round} 轮管理端应显示返回用户控制台入口: ${JSON.stringify(tState)}`);

      // 交替使用真实点击「返回用户控制台」和 SPA switchTo
      if (round % 2 === 1) {
        assert.ok(await cdp.evaluate(`(() => { const l = [...document.querySelectorAll('.sidebar .business-sidebar-host .blora-sidebar-nav__link')].find(x => x.textContent.trim() === '返回用户控制台' && x.getClientRects().length > 0 && getComputedStyle(x).display !== 'none'); if (!l) return false; l.click(); return true; })()`), '点击返回用户控制台入口');
      } else {
        await cdp.evaluate(`CrewShell.switchTo('personal')`);
      }
      await cdp.wait(`CrewShell.scope === 'personal'`, '切回个人作用域');
      await sleep(400);

      const pState = await navState();
      assert.ok(pState.adminExists, `第 ${round} 轮切回后源 #adminLink 不应被删除`);
      assert.ok(pState.adminRenderedVisible, `第 ${round} 轮切回个人后管理后台入口应仍然可见: ${JSON.stringify(pState)}`);
      assert.equal(tState.personalConsolePageItems, 0, '跨作用域入口不应被标记为 data-page="personalConsole"');
      assert.equal(pState.lastGroupText, '管理后台', `第 ${round} 轮管理后台入口应位于个人侧栏最后分组: ${JSON.stringify(pState)}`);
      assert.equal(tState.lastGroupText, '返回用户控制台', `第 ${round} 轮管理端返回入口应位于侧栏最后分组末尾: ${JSON.stringify(tState)}`);


      if (round < 3) {
        await cdp.evaluate(`CrewShell.switchTo('team')`);
        await cdp.wait(`CrewShell.scope === 'team'`, '再次进入管理后台');
        await sleep(400);
      }
    }

    const countAfter3 = (await navState()).navItemCount;
    await cdp.evaluate(`CrewShell.switchTo('team')`);
    await cdp.wait(`CrewShell.scope === 'team'`);
    await cdp.evaluate(`CrewShell.switchTo('personal')`);
    await cdp.wait(`CrewShell.scope === 'personal'`);
    await sleep(300);
    const countAfter4 = (await navState()).navItemCount;
    assert.equal(countAfter4, countAfter3, `来回切换不应持续累积源导航项 (${countAfter3} -> ${countAfter4})`);
    console.log('PASS 桌面端多轮来回切换后管理后台与返回入口均稳定可见');

    // 非管理员不应看到管理后台入口（即使来回切换也不能泄漏显示）
    await cdp.evaluate(`app.user.isAdmin = false; app.checkAdminStatus(); CrewShellNav.syncNavigation();`);
    await cdp.wait(`(() => {
      const l = [...document.querySelectorAll('.sidebar .business-sidebar-host .blora-sidebar-nav__link')].find(x => x.dataset.value === 'adminLink');
      return !l || l.hidden || getComputedStyle(l).display === 'none';
    })()`, '非管理员隐藏管理后台入口', 5000);
    await cdp.evaluate(`app.user.isAdmin = true; app.checkAdminStatus(); CrewShellNav.syncNavigation();`);
    await cdp.wait(`(() => {
      const l = [...document.querySelectorAll('.sidebar .business-sidebar-host .blora-sidebar-nav__link')].find(x => x.dataset.value === 'adminLink');
      return !!l && !l.hidden && getComputedStyle(l).display !== 'none';
    })()`, '恢复管理员显示管理后台入口', 5000);

    // 移动端抽屉验证
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true });
    await cdp.send('Page.bringToFront').catch(() => {});
    await sleep(200);
    await cdp.evaluate(`document.getElementById('mobileSidebarDrawer')?.open?.()`);
    await cdp.wait(`(() => {
      const l = [...document.querySelectorAll('#mobileSidebarDrawer .blora-sidebar-nav__link')].find(x => x.dataset.value === 'adminLink');
      return !!l && !l.hidden && getComputedStyle(l).display !== 'none' && l.getBoundingClientRect().height > 0;
    })()`, '移动端抽屉中管理后台入口可见', 10000);
    await cdp.evaluate(`document.getElementById('mobileSidebarDrawer')?.close?.()`);
    console.log('PASS 移动端抽屉中管理后台入口可见（非管理员不显示）');

    // <=640px 手机端「更多」浏览页也应提供管理后台入口
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(200);
    await cdp.evaluate(`CrewShellNav.openMobileBrowse?.()`);
    await cdp.wait(`(() => {
      const row = document.querySelector('#mobileBrowseGroups .mobile-browse-row[data-browse-target="adminLink"]');
      return !!row && row.getClientRects().length > 0;
    })()`, '手机端更多页显示管理后台入口', 5000);
    await cdp.evaluate(`CrewShellNav.closeBrowseOverlay?.()`);

    // 直接从 /admin 进入（个人控制器尚未实例化），首次切回个人也应显示管理后台入口
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${base}/admin` });
    await cdp.wait(`window.CrewShell?.scope === 'team' && window.adminApp?.user?.isAdmin === true`, '/admin 直接加载就绪');
    assert.equal(await cdp.evaluate(`CrewShell.controllers.personal === null`), true, '初始 /admin 未实例化个人控制器');
    await cdp.evaluate(`CrewShell.switchTo('personal', { page: 'settings' })`);
    await cdp.wait(`CrewShell.scope === 'personal' && window.app?.user?.isAdmin === true`, '从 /admin 切到个人作用域');
    await cdp.wait(`(() => {
      const l = [...document.querySelectorAll('.sidebar .business-sidebar-host .blora-sidebar-nav__link')].find(x => x.dataset.value === 'adminLink');
      return !!l && !l.hidden && getComputedStyle(l).display !== 'none' && l.getClientRects().length > 0;
    })()`, '/admin 首次切到个人后管理后台入口可见');
    console.log('PASS 直接从 /admin 首次切回个人后管理后台入口可见');

    assert.deepEqual(cdp.exceptions, [], '全过程无未捕获运行时异常');
    console.log('全部通过');
  } finally {
    cdp?.ws?.close();
    if (chrome) chrome.kill('SIGKILL');
    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}


run().catch(err => { console.error(err); process.exitCode = 1; });
