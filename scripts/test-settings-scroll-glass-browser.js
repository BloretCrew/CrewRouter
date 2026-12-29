#!/usr/bin/env node
'use strict';

/**
 * 设置页滚动与晶液玻璃材质回归测试（用户设置 #settingsPage + 管理后台 #adminSettingsPage）。
 *
 * 自启动隔离 fixture 服务与无头浏览器，不依赖外部 demo 服务：
 *   node scripts/test-settings-scroll-glass-browser.js
 * 可选：
 *   --scratch-dir <dir>   保存日志、计算样式转储与截图（默认临时目录）
 *   CHROME_BIN=/path/to/chrome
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
const args = process.argv.slice(2);
const scratchDir = (() => {
  const idx = args.indexOf('--scratch-dir');
  if (idx >= 0 && args[idx + 1]) return path.resolve(args[idx + 1]);
  return fs.mkdtempSync(path.join(os.tmpdir(), 'settings-scroll-glass-'));
})();
fs.mkdirSync(scratchDir, { recursive: true });

class CDP {
  constructor(url) {
    this.id = 0;
    this.pending = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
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
  async wait(expression, label, timeout = 30000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      if (await this.evaluate(expression).catch(() => false)) return;
      await sleep(120);
    }
    throw new Error(`等待超时: ${label}`);
  }
  async screenshot(file) {
    const shot = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  }
  close() {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('CDP closed')); }
    this.pending.clear();
    try { this.ws.close(); } catch (_) {}
  }
}

function settingsFixture() {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const p = req.path;
    if (p === '/auth/me') return res.json({ id: 7, username: 'Fixture', email: 'fixture@example.invalid', isAdmin: true, stats_consent: true });
    if (p === '/api/instance') return res.json({ edition: 'team', runtime: 'server', capabilities: { personalProviders: true, teamAdmin: true, multiUser: true } });
    if (p === '/i18n/catalog') return res.json({});
    if (p === '/api/config') return res.json({ demo: true, name: 'CrewRouter', version: '27.0.0-test' });
    if (p === '/api/version') return res.json({ name: 'CrewRouter', version: '27.0.0-test' });
    if (p === '/api/user/notifications') return res.json({ items: [], notifications: [], unread: 0, total: 0, unreadCount: 0 });
    if (p === '/api/2fa/status') return res.json({ enabled: false });
    if (p === '/api/passkey/list') return res.json([]);
    if (p === '/api/account/bindings') return res.json({ bindings: [] });
    if (p === '/api/user/plugins/preferences') return res.json({ granted: false });
    if (p === '/api/admin/settings') return res.json({ stats_report_enabled: false });
    if (p.startsWith('/api/')) return res.status(200).json({});
    return next();
  });
  app.use('/blora', require('../server/blora-resources').createBloraResourceRouter());
  app.use(express.static(path.join(root, 'public')));
  app.get('/console', (req, res) => res.sendFile(path.join(root, 'public/pages/app.html')));
  app.get('/admin', (req, res) => res.sendFile(path.join(root, 'public/pages/app.html')));
  return app;
}

async function launchChrome(tempDir) {
  const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-extensions', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${tempDir}`, '--window-size=1440,900', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  chrome.stderr.on('data', chunk => { log = (log + chunk).slice(-12000); });
  const portFile = path.join(tempDir, 'DevToolsActivePort');
  for (let i = 0; i < 150 && !fs.existsSync(portFile); i++) {
    if (chrome.exitCode !== null) throw new Error(log || 'Chrome 启动失败');
    await sleep(100);
  }
  assert.ok(fs.existsSync(portFile), log || 'Chrome 未启动');
  return { chrome, debug: `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').split('\n')[0]}` };
}

// Shared in-page helpers: computed-style probes and scroll reachability.
const PAGE_HELPERS = `
  const $q = selector => document.querySelector(selector);
  const $all = selector => [...document.querySelectorAll(selector)];
  const css = el => getComputedStyle(el);
  const rect = el => el ? (() => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, top: r.top, bottom: r.bottom, right: r.right }; })() : null;
  const probeColor = value => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;background:' + value;
    document.body.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  };
  const alphaOf = color => {
    const raw = String(color || '');
    const slash = raw.match(/\\/\\s*([\\d.]+)(%?)\\s*\\)/);
    if (slash) return Number(slash[1]) / (slash[2] ? 100 : 1);
    const rgba = raw.match(/rgba?\\(([^)]+)\\)/);
    if (rgba) { const parts = rgba[1].split(/[ ,/]+/).filter(Boolean); return parts.length > 3 ? Number(parts[3]) : 1; }
    if (/^transparent$|^rgba\\(0, 0, 0, 0\\)$/.test(raw)) return 0;
    return raw ? 1 : 0;
  };
  const hasBackdrop = el => {
    const value = css(el).backdropFilter || css(el).webkitBackdropFilter || '';
    return value && value !== 'none' && /url\\(|blur\\(/.test(value);
  };
  const isPaper = (el, token) => {
    const expected = probeColor('var(' + token + ')');
    return { expected, actual: css(el).backgroundColor, match: css(el).backgroundColor === expected };
  };
  const scrollMetrics = () => {
    const se = document.scrollingElement;
    return {
      scrollHeight: se.scrollHeight,
      clientHeight: se.clientHeight,
      innerHeight,
      scrollY,
      htmlOverflowY: css(document.documentElement).overflowY,
      bodyOverflowY: css(document.body).overflowY,
      mainOverflowY: css($q('.main-content')).overflowY,
      bodyHeight: css(document.body).height,
    };
  };
  const scrollToBottom = async () => {
    const root = document.documentElement;
    const previous = root.style.scrollBehavior;
    root.style.scrollBehavior = 'auto';
    window.scrollTo(0, document.scrollingElement.scrollHeight);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await new Promise(resolve => setTimeout(resolve, 120));
    root.style.scrollBehavior = previous;
    return scrollY;
  };
  const scrollToTop = async () => {
    const root = document.documentElement;
    const previous = root.style.scrollBehavior;
    root.style.scrollBehavior = 'auto';
    window.scrollTo(0, 0);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    root.style.scrollBehavior = previous;
  };
`;

const results = { scratchDir, checks: {}, screenshots: {} };

async function main() {
  // Static guards: the legacy flat overrides and the scroll trap must stay gone from the sources.
  const settingsCss = fs.readFileSync(path.join(root, 'public/css/settings.css'), 'utf8');
  const settingsBloraCss = fs.readFileSync(path.join(root, 'public/css/settings-blora.css'), 'utf8');
  const adminSettingsBloraCss = fs.readFileSync(path.join(root, 'public/css/admin-settings-blora.css'), 'utf8');
  const sidebarBlock = settingsCss.match(/\.settings-sidebar\s*\{[^}]*\}/)?.[0] || '';
  assert.ok(sidebarBlock && !/overscroll-behavior\s*:\s*contain/.test(sidebarBlock), '设置侧栏不得以 overscroll-behavior: contain 截断页面滚动');
  assert.ok(!/\.settings-category-card\s*\{[^}]*border\s*:\s*1px solid var\(--border\)/.test(settingsCss), '分类卡不应使用旧式 --border 扁平描边');
  assert.ok(!/\.settings-category-card\s*\{[^}]*background\s*:\s*var\(--card\)/.test(settingsCss), '分类卡不应使用旧式 --card 扁平背景');
  assert.ok(!/\.settings-panel \.content-section\.cr-notify-card\s*\{[^}]*border\s*:\s*1px solid var\(--border\)/.test(settingsCss), '通知设置分组不应使用旧式 --border 扁平描边');
  for (const [file, css] of [['settings-blora.css', settingsBloraCss], ['admin-settings-blora.css', adminSettingsBloraCss]]) {
    const side = css.match(/\.lg-page\.blora-(?:admin-)?settings-page \.settings-sidebar\s*\{[^}]*\}/)?.[0] || '';
    assert.ok(side, `${file}: 缺少设置侧栏样式`);
    assert.ok(/--g-tint/.test(side), `${file}: 设置侧栏应使用 --g-tint 玻璃填充`);
    assert.ok(/backdrop-filter:\s*var\(--lens,\s*var\(--g-fallback\)\)/.test(side), `${file}: 设置侧栏应使用共享透镜/回退模糊`);
    assert.ok(/--g-depth/.test(side), `${file}: 设置侧栏应带玻璃深度阴影`);
  }
  assert.ok(/\.admin-settings-section\s*\{[^}]*--sheet/.test(adminSettingsBloraCss), '管理后台设置分组应命中 admin-settings-section 纸面规则');
  results.checks.static = { sidebarScrollTrapRemoved: true, flatOverridesRemoved: true, glassSourceRules: true };

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-scroll-glass-chrome-'));
  const server = http.createServer(settingsFixture());
  let chrome;
  let cdp;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const launched = await launchChrome(temp);
    chrome = launched.chrome;
    const target = await fetch(`${launched.debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      try {
        localStorage.setItem('theme', 'light');
        localStorage.setItem('crewrouter-liquid-appearance', JSON.stringify({ v: 3, wallpaper: 'theme', palette: 'mineral', icons: 'frost', performanceMode: false }));
      } catch (_) {}
    ` });

    const navigate = async (url, readyExpression, label) => {
      await cdp.send('Page.navigate', { url });
      await cdp.wait(readyExpression, label, 60000);
      await cdp.evaluate('window.CrewRouterLiquid?.scan?.(document)').catch(() => {});
      await sleep(900);
    };

    const readGlass = async (pageSelector, sectionSelector, isAdmin) => cdp.evaluate(`(() => {
      ${PAGE_HELPERS}
      const page = $q(${JSON.stringify(pageSelector)});
      const sidebar = page.querySelector('.settings-sidebar');
      const panel = page.querySelector('.settings-panel:not([hidden])');
      const section = panel?.querySelector(${JSON.stringify(sectionSelector)}) || null;
      const side = css(sidebar);
      const sec = section ? css(section) : null;
      const probe = document.createElement('button');
      probe.className = 'settings-category-card';
      probe.type = 'button';
      probe.style.cssText = 'position:absolute;left:-9999px;top:0;';
      page.append(probe);
      const card = css(probe);
      const cardStyle = { bg: card.backgroundColor, borderWidth: card.borderTopWidth, radius: card.borderTopLeftRadius, shadow: card.boxShadow };
      probe.remove();
      const input = section?.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea');
      const back = page.querySelector('.settings-back-button');
      return {
        view: page.querySelector('.settings-shell')?.dataset.settingsView || null,
        page: rect(page),
        sidebar: {
          bg: side.backgroundColor,
          bgAlpha: alphaOf(side.backgroundColor),
          gTint: probeColor('var(--g-tint)'),
          backdrop: side.backdropFilter || side.webkitBackdropFilter,
          hasBackdrop: hasBackdrop(sidebar),
          shadow: side.boxShadow,
          borderWidth: side.borderTopWidth,
          radius: side.borderTopLeftRadius,
        },
        section: section ? {
          bg: sec.backgroundColor,
          sheet: probeColor('var(--sheet)'),
          sheet2: probeColor('var(--sheet-2)'),
          borderWidth: sec.borderTopWidth,
          radius: sec.borderTopLeftRadius,
          shadow: sec.boxShadow,
        } : null,
        categoryCard: { ...cardStyle, sheet2: probeColor('var(--sheet-2)'), inset: probeColor('var(--lg-inset-surface)') },
        input: input ? {
          bg: css(input).backgroundColor,
          field: probeColor('var(--field)'),
          borderWidth: css(input).borderTopWidth,
          radius: css(input).borderTopLeftRadius,
          shadow: css(input).boxShadow,
        } : null,
        backButton: back ? {
          bg: css(back).backgroundColor,
          field: probeColor('var(--field)'),
          borderWidth: css(back).borderTopWidth,
          radius: css(back).borderTopLeftRadius,
          visible: back.getClientRects().length > 0,
        } : null,
      };
    })()`);

    const assertGlass = (scope, glass, { checkSidebar = true } = {}) => {
      if (checkSidebar) {
        assert.ok(glass.sidebar.hasBackdrop, `${scope}: 设置侧栏应有透镜/模糊 backdrop-filter (${glass.sidebar.backdrop})`);
        assert.equal(glass.sidebar.bg, glass.sidebar.gTint, `${scope}: 设置侧栏应使用 --g-tint 玻璃填充 (${glass.sidebar.bg} vs ${glass.sidebar.gTint})`);
        assert.ok(glass.sidebar.bgAlpha > 0 && glass.sidebar.bgAlpha < 1, `${scope}: 设置侧栏玻璃填充应为半透明 (alpha=${glass.sidebar.bgAlpha})`);
        assert.notEqual(glass.sidebar.shadow, 'none', `${scope}: 设置侧栏应有玻璃深度阴影`);
        assert.equal(glass.sidebar.borderWidth, '0px', `${scope}: 设置侧栏玻璃不应有描边`);
        assert.ok(parseFloat(glass.sidebar.radius) >= 20, `${scope}: 设置侧栏应保持同心大圆角`);
      }
      if (glass.section) {
        assert.equal(glass.section.borderWidth, '0px', `${scope}: 设置分组不应命中 1px 扁平描边`);
        assert.ok(parseFloat(glass.section.radius) >= 16, `${scope}: 设置分组应有圆角`);
        assert.notEqual(glass.section.shadow, 'none', `${scope}: 设置分组应有纸面阴影`);
        assert.ok(glass.section.bg === glass.section.sheet || glass.section.bg === glass.section.sheet2, `${scope}: 设置分组应使用 --sheet/--sheet-2 纸面色 (${glass.section.bg})`);
      }
      assert.ok(glass.categoryCard.bg === glass.categoryCard.sheet2 || glass.categoryCard.bg === glass.categoryCard.inset, `${scope}: 分类卡应使用 --sheet-2 纸面 (${glass.categoryCard.bg})`);
      assert.equal(glass.categoryCard.borderWidth, '0px', `${scope}: 分类卡不应命中 1px 描边`);
      assert.notEqual(glass.categoryCard.shadow, 'none', `${scope}: 分类卡应带纸面阴影`);
      if (glass.input) {
        assert.equal(glass.input.bg, glass.input.field, `${scope}: 表单字段应使用共享 --field 材质 (${glass.input.bg} vs ${glass.input.field})`);
        assert.ok(parseFloat(glass.input.radius) >= 10, `${scope}: 表单字段应有圆角`);
        assert.notEqual(glass.input.shadow, 'none', `${scope}: 表单字段应保留共享内描边`);
      }
      if (glass.backButton) {
        assert.equal(glass.backButton.bg, glass.backButton.field, `${scope}: 返回按钮应使用共享 --field 控制材质 (${glass.backButton.bg})`);
        assert.equal(glass.backButton.borderWidth, '0px', `${scope}: 返回按钮不应有旧式描边`);
        assert.ok(parseFloat(glass.backButton.radius) >= 999, `${scope}: 返回按钮应为胶囊圆角`);
      }
    };

    const assertScrollable = async (scope, pageSelector, sectionSelector, category, { wheel = false } = {}) => {
      const metrics = await cdp.evaluate(`(() => { ${PAGE_HELPERS} return scrollMetrics(); })()`);
      assert.ok(metrics.scrollHeight > metrics.clientHeight, `${scope}: 设置页内容应可纵向滚动 (${metrics.scrollHeight} <= ${metrics.clientHeight})`);
      for (const [key, value] of [['htmlOverflowY', metrics.htmlOverflowY], ['bodyOverflowY', metrics.bodyOverflowY], ['mainOverflowY', metrics.mainOverflowY]]) {
        assert.ok(!['hidden', 'clip'].includes(value), `${scope}: ${key} 不得截断页面滚动 (${value})`);
      }
      await cdp.evaluate(`(async () => { ${PAGE_HELPERS} await scrollToBottom(); })()`);
      const bottom = await cdp.evaluate(`(() => {
        ${PAGE_HELPERS}
        const page = $q(${JSON.stringify(pageSelector)});
        const panel = page.querySelector('.settings-panel:not([hidden])');
        const visible = panel ? [...panel.querySelectorAll(${JSON.stringify(sectionSelector)})].filter(el => el.getClientRects().length) : [];
        const last = visible[visible.length - 1] || null;
        const lastControl = last ? [...last.querySelectorAll('button, input, select, textarea, .blora-button')].filter(el => el.getClientRects().length).pop() : null;
        return { scrollY, innerHeight, lastBottom: last ? last.getBoundingClientRect().bottom : null, lastControlBottom: lastControl ? lastControl.getBoundingClientRect().bottom : null };
      })()`);
      assert.ok(bottom.scrollY > 0, `${scope}: 设置页应能滚动到底部`);
      assert.ok(bottom.lastBottom != null && bottom.lastBottom <= bottom.innerHeight + 1, `${scope}: 滚动到底后最后一个设置分组底部应进入视口 (${bottom.lastBottom} > ${bottom.innerHeight})`);
      if (bottom.lastControlBottom != null) {
        assert.ok(bottom.lastControlBottom <= bottom.innerHeight + 1, `${scope}: 滚动到底后分组内操作控件应进入视口 (${bottom.lastControlBottom} > ${bottom.innerHeight})`);
      }
      if (wheel) {
        await cdp.evaluate(`(async () => { ${PAGE_HELPERS} await scrollToTop(); })()`);
        const point = await cdp.evaluate(`(() => {
          ${PAGE_HELPERS}
          const page = $q(${JSON.stringify(pageSelector)});
          const sidebar = page.querySelector('.settings-sidebar');
          const sideRect = sidebar && sidebar.getClientRects().length ? sidebar.getBoundingClientRect() : null;
          if (sideRect && sideRect.width > 0 && sideRect.height > 0) {
            if (sidebar.scrollHeight > sidebar.clientHeight) sidebar.scrollTop = sidebar.scrollHeight;
            return { x: Math.round(sideRect.x + sideRect.width / 2), y: Math.round(sideRect.y + Math.min(180, sideRect.height / 2)), area: 'sidebar' };
          }
          const content = page.querySelector('.settings-content');
          const contentRect = content.getBoundingClientRect();
          return { x: Math.round(contentRect.x + contentRect.width / 2), y: Math.round(contentRect.y + Math.min(240, contentRect.height / 2)), area: 'content' };
        })()`);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
        let after = 0;
        for (let attempt = 0; attempt < 3 && after === 0; attempt++) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: 260 });
          for (let i = 0; i < 10; i++) {
            await sleep(120);
            after = await cdp.evaluate('scrollY');
            if (after > 0) break;
          }
        }
        assert.ok(after > 0, `${scope}: 在设置${point.area === 'sidebar' ? '侧栏' : '内容区'}上滚轮应滚动页面，不能被 contain 截断 (scrollY=${after})`);
        await cdp.evaluate(`(async () => { ${PAGE_HELPERS} await scrollToTop(); })()`);
      }
      results.checks[scope] = { ...metrics, ...bottom };
      console.log(`PASS scroll ${scope}: scrollHeight=${metrics.scrollHeight} clientHeight=${metrics.clientHeight} lastBottom=${bottom.lastBottom} innerHeight=${bottom.innerHeight}`);
    };

    // ---------- Console / personal settings, desktop 1280x800 ----------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await navigate(`${base}/console?test=${Date.now()}#settings`, `document.querySelector('#settingsPage.active') && typeof app !== 'undefined' && !!app.user && !!window.SettingsShellController`, '控制台设置页加载');

    await cdp.evaluate(`app.showSettingsCategory('notifications')`);
    await sleep(700);
    const desktopGlass = await readGlass('#settingsPage', '.settings-section', false);
    results.checks.desktopGlass = desktopGlass;
    assertGlass('console-desktop', desktopGlass);
    await assertScrollable('console-desktop-notifications', '#settingsPage', '.settings-section', 'notifications', { wheel: true });
    await cdp.screenshot(path.join(scratchDir, 'settings-console-desktop-notifications.png'));
    results.screenshots.desktop = 'settings-console-desktop-notifications.png';

    // Switch category detail: the new panel must also be scrollable.
    await cdp.evaluate(`app.showSettingsCategory('interface')`);
    await sleep(600);
    await assertScrollable('console-desktop-interface', '#settingsPage', '.settings-section', 'interface');
    await cdp.evaluate(`app.showSettingsCategory('security')`);
    await sleep(600);
    await assertScrollable('console-desktop-security', '#settingsPage', '.settings-section', 'security');
    const securityGlass = await readGlass('#settingsPage', '.settings-section', false);
    results.checks.desktopSecurityGlass = securityGlass;
    assertGlass('console-desktop-security', securityGlass);

    // ---------- Console / personal settings, mobile 390x844 ----------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await navigate(`${base}/console?test=${Date.now()}#settings`, `document.querySelector('#settingsPage.active') && typeof app !== 'undefined' && !!app.user && !!window.SettingsShellController`, '移动端控制台设置页加载');
    await cdp.evaluate(`app.showSettingsOverview()`);
    await sleep(500);
    const mobileList = await cdp.evaluate(`(() => {
      ${PAGE_HELPERS}
      const page = $q('#settingsPage');
      const shell = page.querySelector('.settings-shell');
      const sidebar = page.querySelector('.settings-sidebar');
      const navList = page.querySelector('.settings-nav-list');
      const metrics = scrollMetrics();
      const lastItem = [...page.querySelectorAll('.settings-nav-item:not([hidden])')].filter(el => el.getClientRects().length).pop();
      return {
        view: shell?.dataset.settingsView,
        contentDisplay: css(page.querySelector('.settings-content')).display,
        sidebarBg: css(sidebar).backgroundColor,
        sidebarBackdrop: css(sidebar).backdropFilter,
        navListBg: css(navList).backgroundColor,
        navListBorder: css(navList).borderTopWidth + ' ' + css(navList).borderTopStyle,
        sheet: probeColor('var(--sheet)'),
        metrics,
        lastItemBottom: lastItem ? lastItem.getBoundingClientRect().bottom : null,
      };
    })()`);
    assert.equal(mobileList.view, 'list', '移动端设置初始为分类列表');
    assert.equal(mobileList.contentDisplay, 'none', '移动端列表视图隐藏详情');
    assert.ok(mobileList.metrics.scrollHeight > mobileList.metrics.clientHeight, '移动端设置列表应可纵向滚动');
    assert.ok(!['hidden', 'clip'].includes(mobileList.metrics.htmlOverflowY), `移动端 html overflow-y 不得截断滚动 (${mobileList.metrics.htmlOverflowY})`);
    assert.equal(mobileList.sidebarBg, 'rgba(0, 0, 0, 0)', '移动端设置侧栏容器应透明');
    assert.ok(mobileList.sidebarBackdrop === 'none' || !mobileList.sidebarBackdrop, `移动端设置侧栏容器不应叠模糊 (${mobileList.sidebarBackdrop})`);
    assert.equal(mobileList.navListBg, mobileList.sheet, '移动端设置分类组应使用 --sheet 纸面');
    await cdp.evaluate(`(async () => { ${PAGE_HELPERS} await scrollToBottom(); })()`);
    const mobileListBottom = await cdp.evaluate(`(() => { ${PAGE_HELPERS} const items=[...document.querySelectorAll('#settingsPage .settings-nav-item:not([hidden])')].filter(el=>el.getClientRects().length); const last=items[items.length-1]; return { scrollY, innerHeight, bottom: last?.getBoundingClientRect().bottom }; })()`);
    assert.ok(mobileListBottom.scrollY > 0 && mobileListBottom.bottom <= mobileListBottom.innerHeight + 1, `移动端列表滚动到底后最后一个分类应可见 (${JSON.stringify(mobileListBottom)})`);
    results.checks.consoleMobileList = { ...mobileList, bottom: mobileListBottom };
    console.log(`PASS mobile list scroll: scrollHeight=${mobileList.metrics.scrollHeight} clientHeight=${mobileList.metrics.clientHeight}`);

    await cdp.evaluate(`app.showSettingsCategory('notifications')`);
    await sleep(700);
    const mobileDetailGlass = await readGlass('#settingsPage', '.settings-section', false);
    results.checks.consoleMobileDetailGlass = mobileDetailGlass;
    assertGlass('console-mobile', mobileDetailGlass, { checkSidebar: false });
    assert.ok(mobileDetailGlass.backButton, '移动端详情页应显示返回按钮');
    await assertScrollable('console-mobile-notifications', '#settingsPage', '.settings-section', 'notifications', { wheel: true });
    await cdp.screenshot(path.join(scratchDir, 'settings-console-mobile-notifications.png'));
    results.screenshots.mobile = 'settings-console-mobile-notifications.png';

    // ---------- Admin settings, desktop 1280x800 ----------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await navigate(`${base}/admin?test=${Date.now()}#adminSettings`, `document.querySelector('#adminSettingsPage.active') && typeof adminApp !== 'undefined' && !!adminApp.user && !!window.SettingsShellController`, '管理后台设置页加载');
    await cdp.evaluate(`adminApp.showAdminSettingsCategory('general')`);
    await sleep(700);
    const adminDesktopGlass = await readGlass('#adminSettingsPage', '.admin-settings-section', true);
    results.checks.adminDesktopGlass = adminDesktopGlass;
    assertGlass('admin-desktop', adminDesktopGlass);
    await assertScrollable('admin-desktop-general', '#adminSettingsPage', '.admin-settings-section', 'general', { wheel: true });
    await cdp.screenshot(path.join(scratchDir, 'settings-admin-desktop-general.png'));
    results.screenshots.adminDesktop = 'settings-admin-desktop-general.png';

    // ---------- Admin settings, mobile 390x844 ----------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await navigate(`${base}/admin?test=${Date.now()}#adminSettings`, `document.querySelector('#adminSettingsPage.active') && typeof adminApp !== 'undefined' && !!adminApp.user && !!window.SettingsShellController`, '移动端管理后台设置页加载');
    await cdp.evaluate(`adminApp.showAdminSettingsOverview()`);
    await sleep(500);
    const adminMobileList = await cdp.evaluate(`(() => { ${PAGE_HELPERS} const page=$q('#adminSettingsPage'); const shell=page.querySelector('.settings-shell'); return { view: shell?.dataset.settingsView, scrollHeight: document.scrollingElement.scrollHeight, clientHeight: document.scrollingElement.clientHeight, htmlOverflowY: css(document.documentElement).overflowY }; })()`);
    assert.ok(adminMobileList.scrollHeight > adminMobileList.clientHeight, '移动端管理后台设置列表应可滚动');
    assert.ok(!['hidden', 'clip'].includes(adminMobileList.htmlOverflowY), '移动端管理后台 html overflow-y 不得截断滚动');
    await cdp.evaluate(`adminApp.showAdminSettingsCategory('auth')`);
    await sleep(700);
    const adminMobileGlass = await readGlass('#adminSettingsPage', '.admin-settings-section', true);
    results.checks.adminMobileGlass = adminMobileGlass;
    assertGlass('admin-mobile', adminMobileGlass, { checkSidebar: false });
    assert.ok(adminMobileGlass.backButton, '移动端管理后台设置详情应显示返回按钮');
    await assertScrollable('admin-mobile-auth', '#adminSettingsPage', '.admin-settings-section', 'auth', { wheel: true });
    await cdp.screenshot(path.join(scratchDir, 'settings-admin-mobile-auth.png'));
    results.screenshots.adminMobile = 'settings-admin-mobile-auth.png';

    console.log('PASS settings scroll & liquid glass (console/admin, desktop/mobile)');
  } catch (error) {
    results.failure = { message: error.message, stack: error.stack };
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch (_) {}
    try { chrome?.kill('SIGTERM'); } catch (_) {}
    try { server.close(); } catch (_) {}
  }
  const logFile = path.join(scratchDir, 'settings-scroll-glass.log');
  fs.writeFileSync(logFile, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`LOG ${logFile}`);
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
