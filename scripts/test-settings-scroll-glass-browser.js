#!/usr/bin/env node
'use strict';

/**
 * 设置页滚动与晶液玻璃材质回归测试（用户设置 #settingsPage + 管理后台 #adminSettingsPage）。
 *
 * 自启动隔离 fixture 服务与无头浏览器，遍历全部设置分类（桌面 1280x800 与移动 390x844）：
 *   - 设置侧栏为半透明 --g-tint 玻璃控制层（backdrop-filter + 深度阴影）
 *   - 设置分组使用 --sheet/--sheet-2 纸面，无 1px 扁平描边
 *   - 动态渲染块/表单字段/按钮/开关/复选框/返回按钮命中共享晶液令牌，无旧式扁平样式
 *   - 每类详情可滚动到底且最后分组/操作控件进入视口；侧栏滚轮不被截断；移动端无横向溢出
 *
 * 运行：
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

const CONSOLE_CATEGORIES = ['profile', 'security', 'devices', 'interface', 'notifications', 'signature', 'masking', 'plugins', 'desktop', 'about'];
const ADMIN_CATEGORIES = ['general', 'billing', 'models', 'appearance', 'notifications', 'updates', 'auth', 'network', 'agent', 'data', 'privacy', 'masking'];
const REPRESENTATIVE_SCREENSHOTS = {
  'console:desktop': new Set(['profile', 'notifications', 'masking', 'desktop']),
  'console:mobile': new Set(['notifications', 'masking', 'desktop']),
  'admin:desktop': new Set(['general', 'auth', 'network', 'masking']),
  'admin:mobile': new Set(['auth', 'network', 'agent', 'masking']),
};

class CDP {
  constructor(url) {
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (!message.id) {
        this.events.push(message);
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
    const json = payload => res.json(payload);
    if (p === '/auth/me') return json({ id: 7, username: 'Fixture', email: 'fixture@example.invalid', isAdmin: true, stats_consent: true });
    if (p === '/api/instance') return json({ edition: 'team', runtime: 'server', capabilities: { personalProviders: true, teamAdmin: true, multiUser: true } });
    if (p === '/i18n/catalog') return json({});
    if (p === '/api/config') return json({ demo: true, name: 'CrewRouter', version: '27.0.0-test' });
    if (p === '/api/version') return json({ name: 'CrewRouter', version: '27.0.0-test' });
    if (p === '/api/user/notifications') return json({ items: [], notifications: [], unread: 0, total: 0, unreadCount: 0 });
    if (p === '/api/account-bindings' || p === '/api/account/bindings') {
      return json({
        providers: [
          { provider: 'github', label: 'GitHub', bound: true, canUnbind: true, available: true, detail: 'octocat · 已绑定' },
          { provider: 'google', label: 'Google 登录', bound: false, canBind: true, available: true },
          { provider: 'wechat', label: '微信登录', bound: false, canBind: false, available: false },
        ],
      });
    }
    if (p === '/api/2fa/status') return json({ enabled: true });
    if (p === '/api/passkey/list') return json([
      { credentialID: 'cred-1', deviceType: 'multiDevice', createdAt: '2026-12-01T00:00:00Z' },
      { credentialID: 'cred-2', deviceType: 'singleDevice', createdAt: '2026-11-01T00:00:00Z' },
    ]);
    if (p === '/api/user/login-devices') {
      return json({
        devices: [
          { id: 'd1', name: 'Chrome on macOS', ip: '203.0.113.10', created_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-30T00:00:00Z', expires_at: '2027-01-30T00:00:00Z', current: true },
          { id: 'd2', name: 'Safari on iPhone', ip: '203.0.113.20', created_at: '2026-11-20T00:00:00Z', last_seen_at: '2026-12-28T00:00:00Z', expires_at: '2027-01-20T00:00:00Z', current: false },
        ],
      });
    }
    if (p === '/api/user/notification-settings') return json({ barkEnabled: true, barkServerKey: 'fixture', barkEndpoint: 'https://api.day.app', notifyQuota: true, notifyErrors: true });
    if (p === '/api/user/hook-notify-rules') return json({ pushEnabled: true, digest: { enabled: true, windowSeconds: 90 }, selection: { harnesses: ['claude_code', 'codex'], eventTypes: ['session_start', 'tool_use'] } });
    if (p === '/api/client-events/live') {
      return json({
        harnesses: [
          { harness: 'claude_code', label: 'Claude Code', lastEventAt: new Date().toISOString(), active: true, count: 12 },
          { harness: 'codex', label: 'Codex', lastEventAt: new Date(Date.now() - 3600000).toISOString(), active: false, count: 3 },
        ],
      });
    }
    if (p === '/api/user/signature') return json({ enabled: true, template: 'CrewRouter · {{model}}' });
    if (p === '/api/user/plugin-pref-optin' || p === '/api/user/plugins/preferences') return json({ granted: false });
    if (p === '/api/user/plugins') return json({ plugins: [] });
    if (p === '/api/user/masking') {
      return json({
        personalized: true,
        meta: { maxRules: 32 },
        config: {
          enabled: true, secrets: true, personal: true,
          kinds: { EMAIL: true, PHONE: true, ID_CARD: true, BANK_CARD: true, IP: true },
          words: ['nightjar'], wordsAnyCase: true, wordsWhole: false,
          rules: [{ kind: 'CUSTOM', prefix: 'acme_', regex: '' }],
          actions: { API_KEY: 'mask', EMAIL: 'mask', PHONE: 'warn', ID_CARD: 'block', BANK_CARD: 'mask', IP: 'mask', TERM: 'mask', CUSTOM: 'mask' },
          allow: ['support@example.com'],
        },
      });
    }
    if (p === '/api/admin/masking') {
      return json({
        meta: { maxRules: 32 },
        config: {
          enabled: true, secrets: true, personal: false,
          kinds: { EMAIL: true, PHONE: true },
          words: ['nightjar'], rules: [], actions: { API_MASK: 'mask' }, allow: [],
        },
      });
    }
    if (p === '/api/admin/settings') {
      return json({
        'app.name': 'CrewRouter', defaultBalance: 10, defaultKeyExpiry: 30, billing_mode: 'token',
        rate_price_per_request: 0.01, stats_refresh_interval_sec: 10,
        provider_private_origins: 'https://api.example.com,https://upstream.example.org',
        model_sync_enabled: true, model_sync_interval_sec: 21600, model_list: ['claude-fable-5', 'crew-router'],
        system_proxy_enabled: false, system_proxy_url: '',
        login_report_enabled: true, stats_report_enabled: true, stats_report_granularity: 'detailed',
      });
    }
    if (p === '/api/admin/retention-config') return json({ compress_days: 30, compress_size_gb: 10, purge_days: 365, purge_size_gb: 100, provider_quota_days: 90, agg_enabled: true });
    if (p === '/api/admin/provider-private-origins') return json({ origins: ['https://api.example.com', 'https://upstream.example.org'] });
    if (p === '/api/admin/billing-rates') {
      return json({
        items: [{ model_name: 'claude-fable-5', provider_name: 'Anthropic', source: 'public', source_status: 'fresh', prices: '$3 / $15', rate: '7.2', fetched_at: '2026-12-30T00:00:00Z' }],
        total: 1, page: 1, page_size: 20,
        summary: { auto_enabled: true, last_run: '2026-12-29T00:00:00Z', next_run: '2027-01-05T00:00:00Z', pending: 2 },
      });
    }
    if (p === '/api/admin/billing-rates/aliases') return json({ aliases: [{ model_name: 'claude-fable-5', model_id: 'claude-fable-5', provider_name: 'Anthropic', target: 'public', status: 'ok' }] });
    if (p === '/api/admin/database-stats') {
      return json({
        connections: { database_total: 12, max: 100, instance_total: 10, running: 2, idle: 8, idle_in_transaction: 1, waiting_on_lock: 0, unknown: 1 },
        activity: { cache_hit_ratio: 0.98, commits: 1234, rollbacks: 3, deadlocks: 0, stats_reset: '2026-12-01T00:00:00Z' },
        tables: [{ schema: 'public', name: 'usage_logs', size_bytes: 10485760, index_bytes: 2097152, estimated_rows: 100000, estimated_dead_rows: 10, last_vacuum_at: '2026-12-20T00:00:00Z' }],
        updated_at: '2026-12-30T00:00:00Z',
      });
    }
    if (p === '/api/admin/popup-notices') return json({ items: [{ id: 1, title: '维护通知', body: '今晚维护', enabled: true, seenCount: 12, closeText: '知道了' }] });
    if (/^\/api\/admin\/(?:feishu|claude|google|apple|x|openai|linuxdo|github|discord|microsoft|qq|wechat|dingtalk)-login$/.test(p)) {
      return json({ enabled: true, configured: true, clientId: 'fixture', hasAppSecret: true, hasClientSecret: true, privateKeyConfigured: true });
    }
    if (p === '/api/admin/github-actions-oidc') {
      return json({ active: true, source: 'settings', publicOrigin: 'https://router.example.com', audience: 'crewrouter', repositories: ['org/repo'], refs: ['refs/heads/main'], workflows: ['ci.yml'], subjects: ['repo:org/repo:ref:refs/heads/main'], rateLimit: 60 });
    }
    if (p === '/api/admin/oauth-clients') return json({ clients: [] });
    if (p === '/api/admin/gateway-console') return json({});
    if (p === '/api/admin/cloud-agent-host') return json({ workers: [{ userId: 1, username: 'alice', mode: 'light', quotaMb: 512, status: 'running', host: 'h1', containerName: 'c1' }] });
    if (p.startsWith('/api/')) return json({});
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
  const visible = el => !!el && el.getClientRects().length > 0;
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
  const scrollMetrics = () => {
    const se = document.scrollingElement;
    return {
      scrollHeight: se.scrollHeight,
      clientHeight: se.clientHeight,
      scrollWidth: se.scrollWidth,
      clientWidth: se.clientWidth,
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
  const legacyColorProbes = () => ({
    card: probeColor('var(--card)'),
    border: probeColor('var(--border)'),
    muted: probeColor('var(--muted)'),
    mutedFg: probeColor('var(--muted-foreground)'),
    foreground: probeColor('var(--foreground)'),
    background: probeColor('var(--background)'),
    bloraCard: probeColor('var(--blora-color-surface-default)'),
  });
  const liquidColorProbes = () => ({
    sheet: probeColor('var(--sheet)'),
    sheet2: probeColor('var(--sheet-2)'),
    inset: probeColor('var(--lg-inset-surface)'),
    group: probeColor('var(--lg-group-bg)'),
    field: probeColor('var(--field)'),
    fieldHover: probeColor('var(--field-hover)'),
    surface: probeColor('var(--lg-surface)'),
    divider: probeColor('var(--lg-divider)'),
    fg: probeColor('var(--lg-fg)'),
    fgSecondary: probeColor('var(--lg-fg-secondary)'),
    accent: probeColor('var(--lg-accent)'),
    accentToken: probeColor('var(--accent)'),
    onAccent: probeColor('var(--lg-on-accent)'),
    chip: probeColor('var(--lg-chip-bg)'),
    dangerSoft: probeColor('var(--danger-soft)'),
  });
`;

function extractElementHtml(html, id) {
  const marker = `id="${id}"`;
  const markerIndex = html.indexOf(marker);
  assert.ok(markerIndex >= 0, `未找到 #${id}`);
  const tagStart = html.lastIndexOf('<', markerIndex);
  const tagMatch = html.slice(tagStart).match(/^<([a-zA-Z0-9-]+)/);
  assert.ok(tagMatch, `无法解析 #${id} 标签`);
  const tag = tagMatch[1];
  const re = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = tagStart;
  let depth = 0;
  let match;
  while ((match = re.exec(html))) {
    if (match[0].startsWith('</')) depth -= 1;
    else if (!match[0].endsWith('/>')) depth += 1;
    if (depth === 0) return html.slice(tagStart, re.lastIndex);
  }
  throw new Error(`#${id} 标签未闭合`);
}

function scanCssLegacyRules(css, label) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const bad = [];
  for (const match of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim().replace(/\s+/g, ' ');
    const body = match[2];
    if (!/settings|#settingsPage|#adminSettingsPage/i.test(selector)) continue;
    const legacyTokens = body.match(/var\(--(?:card|border|muted|muted-foreground|foreground|background|destructive|success|primary|ring|blora-[a-z-]+)\)/g);
    if (legacyTokens) bad.push({ selector: selector.slice(0, 140), tokens: [...new Set(legacyTokens)] });
    if (/1px\s+solid\s+var\(--border\)/i.test(body)) bad.push({ selector: selector.slice(0, 140), tokens: ['1px solid var(--border)'] });
    if (/#(?:1c1c1e|2c2c2e|3a3a3c|f2f2f7|000000)\b/i.test(body)) bad.push({ selector: selector.slice(0, 140), tokens: ['apple-hardcoded-color'] });
    if (/#[0-9a-fA-F]{3,8}\b/.test(body) && !/qr/i.test(selector)) bad.push({ selector: selector.slice(0, 140), tokens: ['hardcoded-hex'] });
  }
  return bad.map(item => ({ file: label, ...item }));
}

const results = {
  scratchDir,
  checks: { static: {}, categories: [], mobileLists: {}, sidebarWheel: {}, desktopGlass: {}, mobileGlass: {} },
  screenshots: {},
  exceptions: [],
};

async function main() {
  // ---------- Static guards: legacy flat overrides, hardcoded colors and inline legacy tokens must stay gone. ----------
  const cssFiles = ['settings.css', 'settings-blora.css', 'admin-settings-blora.css', 'mobile-pages.css'];
  const cssSources = Object.fromEntries(cssFiles.map(name => [name, fs.readFileSync(path.join(root, 'public/css', name), 'utf8')]));
  const settingsCss = cssSources['settings.css'];
  const settingsBloraCss = cssSources['settings-blora.css'];
  const adminSettingsBloraCss = cssSources['admin-settings-blora.css'];
  const mobilePagesCss = cssSources['mobile-pages.css'];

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
    assert.ok(/data-translucency="off"/.test(css), `${file}: 缺少减少透明度回退`);
  }
  assert.ok(/\.lg-page\.blora-settings-page \.settings-section\s*\{[^}]*--sheet/.test(settingsBloraCss), '用户设置分组应使用 --sheet 纸面');
  assert.ok(/\.lg-page\.blora-admin-settings-page \.admin-settings-section\s*\{[^}]*--sheet/.test(adminSettingsBloraCss), '管理后台设置分组应使用 --sheet 纸面');
  assert.ok(/min-height:\s*calc\(100dvh - 56px\)/.test(mobilePagesCss), '移动端设置详情应保持整屏最小高度');

  const legacyCss = cssFiles.flatMap(name => scanCssLegacyRules(cssSources[name], name));
  assert.deepEqual(legacyCss, [], `设置相关 CSS 不得残留旧式扁平令牌/硬编码颜色: ${JSON.stringify(legacyCss.slice(0, 10))}`);

  const consoleHtml = fs.readFileSync(path.join(root, 'public/pages/console.html'), 'utf8');
  const adminHtml = fs.readFileSync(path.join(root, 'public/pages/admin.html'), 'utf8');
  for (const [file, html, id] of [['console.html', consoleHtml, 'settingsPage'], ['admin.html', adminHtml, 'adminSettingsPage']]) {
    const settingsHtml = extractElementHtml(html, id);
    const legacyInline = settingsHtml.match(/var\(--(?:card|border|muted|muted-foreground|foreground|background|destructive|success|primary|accent|ring|blora-[a-z-]+)\)/g) || [];
    assert.deepEqual(legacyInline, [], `${file} #${id} 不应残留内联旧式令牌`);
    assert.ok(!/#(?:1c1c1e|2c2c2e|3a3a3c|f2f2f7|000000)\b/i.test(settingsHtml), `${file} #${id} 不应残留硬编码 Apple 色块`);
    assert.ok(!/background\s*:\s*var\(--card\)|border\s*:\s*1px solid var\(--border\)/i.test(settingsHtml), `${file} #${id} 不应残留内联扁平卡片样式`);
  }
  results.checks.static = { sidebarScrollTrapRemoved: true, flatOverridesRemoved: true, glassSourceRules: true, legacyCssRules: 0, legacyInlineTokens: 0 };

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
      if (location.pathname.indexOf('/console') === 0 && !window.crewrouterDesktop) {
        window.crewrouterDesktop = {
          getDesktopSettings: async () => ({
            settings: { autoConnect: true, notifications: true, updateChecks: true, theme: 'system' },
            status: { mode: 'remote', runtime: 'remote', target: 'https://router.example.com', edition: 'team', profile: { id: 'p1' } },
            profiles: [{ id: 'p1', name: 'Local', url: 'https://router.example.com', mode: 'remote' }],
            local: { ready: true, pid: 4242, port: 8080 },
          }),
          openSettings() {}, openOobe() {},
          saveDesktopSettings: async () => ({}),
          switchProfile: async () => {}, renameProfile: async () => {}, deleteProfile: async () => {},
          getDiagnostics: async () => ({}),
          restartApp: async () => {}, quit: async () => {}, restartLocal: async () => {}, stopLocal: async () => {},
        };
      }
    ` });

    const navigate = async (url, readyExpression, label) => {
      await cdp.send('Page.navigate', { url });
      await cdp.wait(readyExpression, label, 60000);
      await cdp.evaluate('window.CrewRouterLiquid?.scan?.(document)').catch(() => {});
      await sleep(900);
    };

    const readGlass = async (pageSelector, sectionSelector) => cdp.evaluate(`(() => {
      ${PAGE_HELPERS}
      const page = $q(${JSON.stringify(pageSelector)});
      const sidebar = page.querySelector('.settings-sidebar');
      const panel = page.querySelector('.settings-panel:not([hidden])');
      const sectionEls = panel ? [...panel.querySelectorAll(${JSON.stringify(sectionSelector)})].filter(visible) : [];
      const side = css(sidebar);
      const probe = document.createElement('button');
      probe.className = 'settings-category-card';
      probe.type = 'button';
      probe.style.cssText = 'position:absolute;left:-9999px;top:0;';
      page.append(probe);
      const card = css(probe);
      const cardStyle = { bg: card.backgroundColor, borderWidth: card.borderTopWidth, radius: card.borderTopLeftRadius, shadow: card.boxShadow };
      probe.remove();
      const input = panel?.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="file"]):not([type="color"]), textarea');
      const back = page.querySelector('.settings-back-button');
      const mobileBack = document.querySelector('#mobileBackBtn:not([hidden])');
      const sections = sectionEls.map(section => {
        const sec = css(section);
        return {
          bg: sec.backgroundColor,
          sheet: probeColor('var(--sheet)'),
          sheet2: probeColor('var(--sheet-2)'),
          borderWidth: sec.borderTopWidth,
          radius: sec.borderTopLeftRadius,
          shadow: sec.boxShadow,
        };
      });
      const cards = panel ? [...panel.querySelectorAll('.settings-version-card')].filter(visible).map(cardEl => {
        const cardCss = css(cardEl);
        return {
          bg: cardCss.backgroundColor,
          inset: probeColor('var(--lg-inset-surface)'),
          group: probeColor('var(--lg-group-bg)'),
          sheet: probeColor('var(--sheet)'),
          sheet2: probeColor('var(--sheet-2)'),
          borderWidth: cardCss.borderTopWidth,
          radius: cardCss.borderTopLeftRadius,
          shadow: cardCss.boxShadow,
        };
      }) : [];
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
        sections,
        cards,
        section: sections[0] || null,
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
          display: css(back).display,
          headerDisplay: back.closest('.settings-mobile-header') ? css(back.closest('.settings-mobile-header')).display : null,
          rects: back.getClientRects().length,
        } : null,
        mobileBack: mobileBack ? {
          visible: visible(mobileBack),
          bg: css(mobileBack).backgroundColor,
          gTintBar: probeColor('var(--g-tint-bar)'),
          backdrop: css(mobileBack).backdropFilter || css(mobileBack).webkitBackdropFilter,
          hasBackdrop: hasBackdrop(mobileBack),
          shadow: css(mobileBack).boxShadow,
          borderWidth: css(mobileBack).borderTopWidth,
          radius: css(mobileBack).borderTopLeftRadius,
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
      if (glass.sections.length > 0) {
        for (const section of glass.sections) {
          assert.equal(section.borderWidth, '0px', `${scope}: 设置分组不应命中 1px 扁平描边`);
          assert.ok(parseFloat(section.radius) >= 16, `${scope}: 设置分组应有圆角`);
          assert.notEqual(section.shadow, 'none', `${scope}: 设置分组应有纸面阴影`);
          assert.ok(section.bg === section.sheet || section.bg === section.sheet2, `${scope}: 设置分组应使用 --sheet/--sheet-2 纸面色 (${section.bg})`);
        }
      } else {
        assert.ok(glass.cards.length > 0, `${scope}: 设置详情应包含至少一个纸面分组或版本卡`);
        for (const card of glass.cards) {
          assert.ok([card.inset, card.group, card.sheet, card.sheet2].includes(card.bg), `${scope}: 版本卡应使用共享纸面/内嵌材质 (${card.bg})`);
          assert.ok(parseFloat(card.radius) >= 12, `${scope}: 版本卡应有圆角`);
        }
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

    const auditCategory = async (pageSelector, label) => cdp.evaluate(`(() => {
      ${PAGE_HELPERS}
      const page = $q(${JSON.stringify(pageSelector)});
      const panel = page.querySelector('.settings-panel:not([hidden])');
      if (!panel) return { label: ${JSON.stringify(label)}, error: 'no visible settings panel' };
      const L = legacyColorProbes();
      const liquid = liquidColorProbes();
      const liquidPapers = [liquid.sheet, liquid.sheet2, liquid.surface, liquid.inset, liquid.field, liquid.group];
      const roots = [panel];
      const sidebar = page.querySelector('.settings-sidebar');
      if (visible(sidebar)) roots.push(sidebar);
      const suspects = [];
      const seen = new Set();
      for (const root of roots) {
        for (const el of root.querySelectorAll('*')) {
          if (!visible(el)) continue;
          const st = el.getAttribute('style') || '';
          const cs = css(el);
          const reasons = [];
          if (/var\\(--(border|card|muted|muted-foreground|foreground|background|primary|accent|ring|shadow-card|blora-|m-)/.test(st)) reasons.push('inline-legacy-token');
          if (/#[0-9a-fA-F]{3,8}\\b|rgba?\\(/.test(st) && !/display|width|height|margin|padding|gap|font-size/.test(st.replace(/color:[^;]+|background:[^;]+/g, ''))) reasons.push('inline-color');
          const bg = cs.backgroundColor;
          const bc = cs.borderTopColor;
          const bw = parseFloat(cs.borderTopWidth);
          if (bg === L.card && !liquidPapers.includes(bg)) reasons.push('bg-card');
          if (bg === L.muted && !liquidPapers.includes(bg)) reasons.push('bg-muted');
          if (bg === L.background && !liquidPapers.includes(bg)) reasons.push('bg-background');
          if (bg === L.bloraCard && !liquidPapers.includes(bg)) reasons.push('bg-blora-card');
          if (bw > 0 && cs.borderTopStyle === 'solid' && bc === L.border && bc !== liquid.divider) reasons.push('border-legacy');
          if (cs.color === L.mutedFg && cs.color !== liquid.fgSecondary) reasons.push('text-muted-fg');
          if (cs.color === L.foreground && cs.color !== liquid.fg) reasons.push('text-foreground');
          if (['rgb(28, 28, 30)', 'rgb(44, 44, 46)', 'rgb(38, 38, 37)', 'rgb(242, 242, 247)', 'rgb(255, 255, 255)', 'rgb(0, 0, 0)'].includes(bg) && !/qr|avatar/i.test(el.id)) reasons.push('apple-block-bg');
          if (reasons.length) {
            const key = reasons.join(',') + '|' + el.tagName + '|' + (el.id || '') + '|' + String(el.className || '').slice(0, 80) + '|' + st.slice(0, 100);
            if (seen.has(key)) continue;
            seen.add(key);
            suspects.push({ tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 120), reasons, style: st.slice(0, 220), bg, color: cs.color, text: (el.innerText || '').trim().slice(0, 40) });
          }
        }
      }

      const fieldBg = probeColor('var(--field)');
      const fieldHoverBg = probeColor('var(--field-hover)');
      const sheetBg = probeColor('var(--sheet)');
      const accentBg = probeColor('var(--accent)');
      const lgAccentBg = probeColor('var(--lg-accent)');
      const allowedFieldBgs = [fieldBg, fieldHoverBg, sheetBg];
      const fields = [...panel.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="file"]):not([type="color"]), textarea, select.blora-input')].filter(visible);
      const badFields = fields.filter(el => !allowedFieldBgs.includes(css(el).backgroundColor)).map(el => ({ tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 80), bg: css(el).backgroundColor }));
      const switches = [...panel.querySelectorAll('.blora-switch__track')].filter(visible);
      const badSwitchBorders = switches.filter(track => parseFloat(css(track).borderTopWidth) > 0).map(track => ({ cls: String(track.className || ''), border: css(track).borderTopWidth }));
      const checkedSwitches = switches.filter(track => track.parentElement?.querySelector('input[type="checkbox"]:checked'));
      const badCheckedSwitches = checkedSwitches.filter(track => getComputedStyle(track, '::before').backgroundColor !== lgAccentBg).map(track => ({ cls: String(track.className || ''), beforeBg: getComputedStyle(track, '::before').backgroundColor }));
      const buttons = [...panel.querySelectorAll('.blora-button')].filter(visible);
      const badButtons = buttons.filter(btn => {
        const cs = css(btn);
        if (parseFloat(cs.borderTopWidth) > 0) return true;
        const variant = btn.getAttribute('data-variant') || '';
        if (['secondary', 'outline', ''].includes(variant) && cs.backgroundColor !== fieldBg && cs.backgroundColor !== fieldHoverBg) return true;
        if (variant === 'primary' && cs.backgroundColor !== accentBg && cs.backgroundColor !== lgAccentBg) return true;
        return false;
      }).map(btn => ({ variant: btn.getAttribute('data-variant') || '', cls: String(btn.className || '').slice(0, 80), bg: css(btn).backgroundColor, border: css(btn).borderTopWidth }));

      const checkboxes = [...panel.querySelectorAll('input[type="checkbox"]:not(.blora-switch input):not(.blora-checkbox > input):not(.masking-switch), .blora-checkbox__box')].filter(visible);
      const badCheckboxes = checkboxes.filter(el => {
        const cs = css(el);
        const radius = parseFloat(cs.borderTopLeftRadius);
        if (el.matches('.blora-checkbox__box')) {
          const bw = parseFloat(cs.borderTopWidth);
          return !(bw > 0 && bw <= 2) || radius < 4;
        }
        return cs.appearance === 'auto' || radius < 3;
      }).map(el => ({ tag: el.tagName, cls: String(el.className || '').slice(0, 80), radius: css(el).borderTopLeftRadius, border: css(el).borderTopWidth }));
      const customTracks = [...panel.querySelectorAll('.masking-switch-track')].filter(visible);
      const badCustomSwitches = customTracks.filter(track => {
        const input = track.previousElementSibling;
        const cs = css(track);
        if (!input || !input.matches('input.masking-switch')) return true;
        if (parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderTopLeftRadius) < 10) return true;
        if (input.checked && cs.backgroundColor !== lgAccentBg) return true;
        return false;
      }).map(track => ({ checked: !!track.previousElementSibling?.checked, bg: css(track).backgroundColor, border: css(track).borderTopWidth }));

      const se = document.scrollingElement;
      const overflow = se.scrollWidth - se.clientWidth;
      const offenders = overflow > 1 ? [...panel.querySelectorAll('*')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.right > innerWidth + 1;
      }).slice(0, 20).map(el => ({ tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 100), right: Math.round(el.getBoundingClientRect().right), width: Math.round(el.getBoundingClientRect().width) })) : [];
      return {
        label: ${JSON.stringify(label)},
        suspectCount: suspects.length,
        suspects: suspects.slice(0, 30),
        controls: {
          fieldCount: fields.length,
          badFields: badFields.slice(0, 10),
          switchCount: switches.length,
          badSwitchBorders: badSwitchBorders.slice(0, 10),
          checkedSwitchCount: checkedSwitches.length,
          badCheckedSwitches: badCheckedSwitches.slice(0, 10),
          buttonCount: buttons.length,
          badButtons: badButtons.slice(0, 10),
          checkboxCount: checkboxes.length,
          badCheckboxes: badCheckboxes.slice(0, 10),
          customSwitchCount: customTracks.length,
          badCustomSwitches: badCustomSwitches.slice(0, 10),
        },
        metrics: {
          scrollHeight: se.scrollHeight,
          clientHeight: se.clientHeight,
          scrollWidth: se.scrollWidth,
          clientWidth: se.clientWidth,
          innerHeight,
          overflow,
          offenders,
          view: page.querySelector('.settings-shell')?.dataset.settingsView || null,
        },
      };
    })()`);

    const assertCategoryAudit = (scope, audit) => {
      assert.ok(!audit.error, `${scope}: ${audit.error || '审计失败'}`);
      assert.equal(audit.suspectCount, 0, `${scope}: 设置区不应残留旧式扁平样式/旧令牌: ${JSON.stringify(audit.suspects)}`);
      assert.deepEqual(audit.controls.badFields, [], `${scope}: 表单字段应使用共享 --field 材质`);
      assert.deepEqual(audit.controls.badSwitchBorders, [], `${scope}: 开关轨道不应有旧式描边`);
      assert.deepEqual(audit.controls.badCheckedSwitches, [], `${scope}: 开启态开关应使用 --lg-accent`);
      assert.deepEqual(audit.controls.badButtons, [], `${scope}: 按钮应使用共享 --field/--lg-accent 且无旧式描边`);
      assert.deepEqual(audit.controls.badCheckboxes, [], `${scope}: 复选框应使用共享晶液样式`);
      assert.deepEqual(audit.controls.badCustomSwitches, [], `${scope}: 脱敏开关应使用共享 --lg-accent/--lg-surface 材质`);
      assert.equal(audit.metrics.overflow <= 1, true, `${scope}: 设置详情不得横向溢出 (${audit.metrics.scrollWidth} > ${audit.metrics.clientWidth})`);
      assert.deepEqual(audit.metrics.offenders, [], `${scope}: 设置详情不得有元素超出视口`);
    };

    const assertScrollable = async (scope, pageSelector, sectionSelector, { wheel = false } = {}) => {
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
        let visibleSections = panel ? [...panel.querySelectorAll(${JSON.stringify(sectionSelector)})].filter(visible) : [];
        if (panel && !visibleSections.length) visibleSections = [...panel.querySelectorAll('.settings-version-card')].filter(visible);
        const last = visibleSections[visibleSections.length - 1] || null;
        const lastControl = last ? [...last.querySelectorAll('button, input, select, textarea, .blora-button')].filter(visible).pop() : null;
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
          const sideRect = visible(sidebar) ? sidebar.getBoundingClientRect() : null;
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
        results.checks.sidebarWheel[scope] = { area: point.area, scrollY: after };
        await cdp.evaluate(`(async () => { ${PAGE_HELPERS} await scrollToTop(); })()`);
      }
      results.checks.categories[results.checks.categories.length - 1].scroll = { ...metrics, ...bottom };
      console.log(`PASS scroll ${scope}: scrollHeight=${metrics.scrollHeight} clientHeight=${metrics.clientHeight} lastBottom=${bottom.lastBottom} innerHeight=${bottom.innerHeight}`);
    };

    const capture = async (scope, name) => {
      const file = path.join(scratchDir, `${name}.png`);
      await cdp.screenshot(file);
      results.screenshots[name] = path.basename(file);
    };

    const iterateCategories = async ({ pageSelector, sectionSelector, scopeKey, categories, showCategory, viewportLabel, wheel }) => {
      for (const category of categories) {
        await cdp.evaluate(`(${showCategory})(${JSON.stringify(category)})`);
        await sleep(700);
        const scope = `${scopeKey}-${viewportLabel}-${category}`;
        const audit = await auditCategory(pageSelector, scope);
        assertCategoryAudit(scope, audit);
        results.checks.categories.push({ ...audit, scope });
        const glass = await readGlass(pageSelector, sectionSelector);
        assertGlass(scope, glass, { checkSidebar: viewportLabel === 'desktop' });
        if (viewportLabel === 'mobile') {
          assert.ok(glass.mobileBack?.visible, `${scope}: 移动端详情页应显示顶栏返回按钮 (${JSON.stringify(glass.mobileBack)})`);
          assert.ok(glass.mobileBack.hasBackdrop, `${scope}: 移动端顶栏返回按钮应有透镜/模糊背景 (${glass.mobileBack.backdrop})`);
          assert.equal(glass.mobileBack.bg, glass.mobileBack.gTintBar, `${scope}: 移动端顶栏返回按钮应使用 --g-tint-bar 玻璃填充 (${glass.mobileBack.bg} vs ${glass.mobileBack.gTintBar})`);
          assert.notEqual(glass.mobileBack.shadow, 'none', `${scope}: 移动端顶栏返回按钮应有玻璃阴影`);
          assert.equal(glass.mobileBack.borderWidth, '0px', `${scope}: 移动端顶栏返回按钮不应有描边`);
          assert.ok(parseFloat(glass.mobileBack.radius) >= 999, `${scope}: 移动端顶栏返回按钮应为胶囊圆角`);
        }
        await assertScrollable(scope, pageSelector, sectionSelector, { wheel });
        if (REPRESENTATIVE_SCREENSHOTS[`${scopeKey}:${viewportLabel}`]?.has(category)) {
          await capture(scope, `settings-${scopeKey}-${viewportLabel}-${category}`);
        }
      }
    };

    // ---------- Console / personal settings, desktop 1280x800 ----------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await navigate(`${base}/console?test=${Date.now()}#settings`, `document.querySelector('#settingsPage.active') && typeof app !== 'undefined' && !!app.user && !!window.SettingsShellController`, '控制台设置页加载');
    const consoleDesktopCategories = await cdp.evaluate(`[...document.querySelectorAll('#settingsPage [data-settings-category]')].filter(b => !b.hidden).map(b => b.dataset.settingsCategory)`);
    assert.deepEqual(consoleDesktopCategories, CONSOLE_CATEGORIES, `控制台设置应包含全部用户设置分类: ${consoleDesktopCategories.join(',')}`);
    await iterateCategories({
      pageSelector: '#settingsPage', sectionSelector: '.settings-section', scopeKey: 'console', categories: consoleDesktopCategories,
      showCategory: "cat => app.showSettingsCategory(cat)", viewportLabel: 'desktop', wheel: true,
    });
    await cdp.evaluate(`app.showSettingsCategory('notifications')`);
    await sleep(600);
    const desktopGlass = await readGlass('#settingsPage', '.settings-section');
    results.checks.desktopGlass.console = desktopGlass;
    console.log(`PASS glass console-desktop: ${desktopGlass.sections.length} section(s)`);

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
      const lastItem = [...page.querySelectorAll('.settings-nav-item:not([hidden])')].filter(visible).pop();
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
    assert.ok(mobileList.metrics.scrollWidth <= mobileList.metrics.clientWidth + 1, '移动端设置列表不得横向溢出');
    assert.ok(!['hidden', 'clip'].includes(mobileList.metrics.htmlOverflowY), `移动端 html overflow-y 不得截断滚动 (${mobileList.metrics.htmlOverflowY})`);
    assert.equal(mobileList.sidebarBg, 'rgba(0, 0, 0, 0)', '移动端设置侧栏容器应透明');
    assert.ok(mobileList.sidebarBackdrop === 'none' || !mobileList.sidebarBackdrop, `移动端设置侧栏容器不应叠模糊 (${mobileList.sidebarBackdrop})`);
    assert.equal(mobileList.navListBg, mobileList.sheet, '移动端设置分类组应使用 --sheet 纸面');
    assert.equal(mobileList.navListBorder, '0px none', '移动端设置分类组不应有旧式描边');
    await cdp.evaluate(`(async () => { ${PAGE_HELPERS} await scrollToBottom(); })()`);
    const mobileListBottom = await cdp.evaluate(`(() => { ${PAGE_HELPERS} const items = [...document.querySelectorAll('#settingsPage .settings-nav-item:not([hidden])')].filter(visible); const last = items[items.length - 1]; return { scrollY, innerHeight, bottom: last?.getBoundingClientRect().bottom }; })()`);
    assert.ok(mobileListBottom.scrollY > 0 && mobileListBottom.bottom <= mobileListBottom.innerHeight + 1, `移动端列表滚动到底后最后一个分类应可见 (${JSON.stringify(mobileListBottom)})`);
    results.checks.mobileLists.console = { ...mobileList, bottom: mobileListBottom };
    await capture('console-mobile-list', 'settings-console-mobile-list');
    console.log(`PASS mobile list console: scrollHeight=${mobileList.metrics.scrollHeight} clientHeight=${mobileList.metrics.clientHeight}`);

    await iterateCategories({
      pageSelector: '#settingsPage', sectionSelector: '.settings-section', scopeKey: 'console', categories: CONSOLE_CATEGORIES,
      showCategory: "cat => app.showSettingsCategory(cat)", viewportLabel: 'mobile', wheel: true,
    });
    await cdp.evaluate(`app.showSettingsCategory('notifications')`);
    await sleep(600);
    const mobileGlass = await readGlass('#settingsPage', '.settings-section');
    results.checks.mobileGlass.console = mobileGlass;
    console.log(`PASS glass console-mobile: ${mobileGlass.sections.length} section(s)`);

    // ---------- Admin settings, desktop 1280x800 ----------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await navigate(`${base}/admin?test=${Date.now()}#adminSettings`, `document.querySelector('#adminSettingsPage.active') && typeof adminApp !== 'undefined' && !!adminApp.user && !!window.SettingsShellController`, '管理后台设置页加载');
    const adminDesktopCategories = await cdp.evaluate(`[...document.querySelectorAll('#adminSettingsPage [data-admin-settings-category]')].filter(b => !b.hidden).map(b => b.dataset.adminSettingsCategory)`);
    assert.deepEqual(adminDesktopCategories, ADMIN_CATEGORIES, `管理后台设置应包含全部分类: ${adminDesktopCategories.join(',')}`);
    await iterateCategories({
      pageSelector: '#adminSettingsPage', sectionSelector: '.admin-settings-section', scopeKey: 'admin', categories: adminDesktopCategories,
      showCategory: "cat => adminApp.showAdminSettingsCategory(cat)", viewportLabel: 'desktop', wheel: true,
    });
    await cdp.evaluate(`adminApp.showAdminSettingsCategory('general')`);
    await sleep(600);
    const adminDesktopGlass = await readGlass('#adminSettingsPage', '.admin-settings-section');
    results.checks.desktopGlass.admin = adminDesktopGlass;
    console.log(`PASS glass admin-desktop: ${adminDesktopGlass.sections.length} section(s)`);

    // ---------- Admin settings, mobile 390x844 ----------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await navigate(`${base}/admin?test=${Date.now()}#adminSettings`, `document.querySelector('#adminSettingsPage.active') && typeof adminApp !== 'undefined' && !!adminApp.user && !!window.SettingsShellController`, '移动端管理后台设置页加载');
    await cdp.evaluate(`adminApp.showAdminSettingsOverview()`);
    await sleep(500);
    const adminMobileList = await cdp.evaluate(`(() => { ${PAGE_HELPERS} const page = $q('#adminSettingsPage'); const shell = page.querySelector('.settings-shell'); const metrics = scrollMetrics(); const lastItem = [...page.querySelectorAll('.settings-nav-item:not([hidden])')].filter(visible).pop(); return { view: shell?.dataset.settingsView, metrics, lastItemBottom: lastItem ? lastItem.getBoundingClientRect().bottom : null }; })()`);
    assert.equal(adminMobileList.view, 'list', '移动端管理后台设置初始为分类列表');
    assert.ok(adminMobileList.metrics.scrollHeight > adminMobileList.metrics.clientHeight, '移动端管理后台设置列表应可滚动');
    assert.ok(adminMobileList.metrics.scrollWidth <= adminMobileList.metrics.clientWidth + 1, '移动端管理后台设置列表不得横向溢出');
    assert.ok(!['hidden', 'clip'].includes(adminMobileList.metrics.htmlOverflowY), '移动端管理后台 html overflow-y 不得截断滚动');
    await cdp.evaluate(`(async () => { ${PAGE_HELPERS} await scrollToBottom(); })()`);
    const adminMobileListBottom = await cdp.evaluate(`(() => { ${PAGE_HELPERS} const items = [...document.querySelectorAll('#adminSettingsPage .settings-nav-item:not([hidden])')].filter(visible); const last = items[items.length - 1]; return { scrollY, innerHeight, bottom: last?.getBoundingClientRect().bottom }; })()`);
    assert.ok(adminMobileListBottom.scrollY > 0 && adminMobileListBottom.bottom <= adminMobileListBottom.innerHeight + 1, `移动端管理后台列表滚动到底后最后一个分类应可见 (${JSON.stringify(adminMobileListBottom)})`);
    results.checks.mobileLists.admin = { ...adminMobileList, bottom: adminMobileListBottom };
    await capture('admin-mobile-list', 'settings-admin-mobile-list');
    console.log(`PASS mobile list admin: scrollHeight=${adminMobileList.metrics.scrollHeight} clientHeight=${adminMobileList.metrics.clientHeight}`);

    await iterateCategories({
      pageSelector: '#adminSettingsPage', sectionSelector: '.admin-settings-section', scopeKey: 'admin', categories: ADMIN_CATEGORIES,
      showCategory: "cat => adminApp.showAdminSettingsCategory(cat)", viewportLabel: 'mobile', wheel: true,
    });
    await cdp.evaluate(`adminApp.showAdminSettingsCategory('auth')`);
    await sleep(600);
    const adminMobileGlass = await readGlass('#adminSettingsPage', '.admin-settings-section');
    results.checks.mobileGlass.admin = adminMobileGlass;
    console.log(`PASS glass admin-mobile: ${adminMobileGlass.sections.length} section(s)`);

    const exceptions = cdp.events.filter(event => event.method === 'Runtime.exceptionThrown').map(event => ({
      text: event.params?.exceptionDetails?.exception?.description || event.params?.exceptionDetails?.text,
      url: event.params?.exceptionDetails?.url,
      line: event.params?.exceptionDetails?.lineNumber,
    }));
    results.exceptions = exceptions;
    assert.deepEqual(exceptions, [], `页面运行期间不应有未捕获异常: ${JSON.stringify(exceptions.slice(0, 5))}`);

    console.log('PASS settings scroll & liquid glass (all categories, console/admin, desktop/mobile)');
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
  fs.writeFileSync(path.join(scratchDir, 'computed-styles.json'), `${JSON.stringify({ static: results.checks.static, categories: results.checks.categories, desktopGlass: results.checks.desktopGlass, mobileGlass: results.checks.mobileGlass }, null, 2)}\n`);
  console.log(`LOG ${logFile}`);
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
