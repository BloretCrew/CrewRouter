#!/usr/bin/env node
'use strict';

/**
 * 快捷指令页（/console#shortcuts）的浏览器验收测试。
 *
 * 自启动隔离 demo 服务与无头浏览器，不依赖外部服务：
 *   node scripts/test-shortcuts-liquid-browser.js
 * 可选：
 *   --scratch-dir <dir>   保存日志和截图（默认临时目录）
 *   --baseline            仅输出当前状态诊断（用于改版前基线）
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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shortcuts-liquid-'));
})();
const baselineOnly = args.includes('--baseline');
fs.mkdirSync(scratchDir, { recursive: true });

class CDP {
  constructor(url) {
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (!message.id) {
        if (message.method === 'Runtime.exceptionThrown') this.exceptions.push(message.params.exceptionDetails);
        if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          this.consoleErrors.push(message.params.args?.map(a => a.value ?? a.description ?? '').join(' '));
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
    const preview = String(expression).replace(/\s+/g, ' ').slice(0, 120);
    try {
      const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
      return response.result.value;
    } catch (error) {
      if (/CDP timeout/.test(error.message)) console.error('[evaluate timeout]', preview);
      throw error;
    }
  }
  async wait(expression, label = expression, timeout = 30000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      if (await this.evaluate(expression).catch(() => false)) return;
      await sleep(120);
    }
    throw new Error(`等待超时: ${label}`);
  }
  async click(selector) {
    const point = await this.evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && !e.disabled && !e.hidden);
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(hit === el || el.contains(hit))) return null;
      return { x, y };
    })()`);
    if (!point) throw new Error(`无法点击: ${selector}`);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    await sleep(180);
  }
  async fill(selector, text) {
    await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return;
      el.focus();
      el.select?.();
    })()`);
    await this.send('Input.insertText', { text });
    await sleep(180);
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

function shortcutFixture() {
  const routeConfig = {
    routing: 'order',
    members: [
      { model_id: 'm-cheap', enabled: true, weight: 1 },
      { model_id: 'm-strong', enabled: true, weight: 1 },
    ],
    rules: [],
    classifier: 'm-strong',
    template: 'smart',
  };
  const now = new Date().toISOString();
  const shortcuts = [
    {
      id: 'task-split',
      name: '任务难度分流',
      description: '按任务难度选择模型，复杂任务使用强模型。',
      icon: 'flash-20-regular',
      enabled: true,
      triggers: [{ id: 'tr-tpl', type: 'virtual_model', enabled: true, config: { name: '任务难度分流', description: '按任务难度选择模型' } }],
      config: { version: 1, variables: {}, actions: [{ id: 'route', type: 'route', config: routeConfig }], output: { source: '', format: 'auto' } },
      virtual_model: { ref: 'virtual/task-split', name: '任务难度分流', description: '按任务难度选择模型', enabled: true },
      last_run: { id: '9', status: 'success', started_at: now, finished_at: now, duration_ms: 18, error: '' },
      created_at: now,
      updated_at: now,
    },
    {
      id: 'daily-notify',
      name: '每日用量通知',
      description: '每天定时汇总用量并发送通知。',
      icon: 'clock-20-regular',
      enabled: true,
      triggers: [{ id: 'tr-sched', type: 'schedule', enabled: true, config: { type: 'daily', time: '09:00', timezone: 'Asia/Shanghai' } }],
      config: { version: 1, variables: {}, actions: [{ id: 'a1', type: 'notify', config: { title: '日报', body: '{{last}}', channel: 'inapp' } }], output: { source: '', format: 'auto' } },
      virtual_model: null,
      last_run: { id: '8', status: 'failed', started_at: now, finished_at: now, duration_ms: 32, error: 'fixture failure' },
      created_at: now,
      updated_at: now,
    },
    {
      id: 'quick-http',
      name: '快速 HTTP 检查',
      description: '手动触发 HTTP 健康检查。',
      icon: 'globe-20-regular',
      enabled: false,
      triggers: [{ id: 'tr-manual', type: 'manual', enabled: true, config: {} }, { id: 'tr-hook', type: 'webhook', enabled: true, config: {}, webhook_url: '/api/shortcuts/hooks/quick-http/token' }],
      config: { version: 1, variables: {}, actions: [{ id: 'a1', type: 'http', config: { method: 'GET', url: 'https://example.com/health', headers: {}, timeout_ms: 15000 } }], output: { source: '', format: 'auto' } },
      virtual_model: null,
      last_run: null,
      created_at: now,
      updated_at: now,
    },
  ];
  const templates = [
    {
      kind: 'smart',
      name: '任务难度分流',
      desc: '按任务难度选择模型：复杂任务使用强模型，普通请求使用便宜模型。',
      need: '',
      group: { routing: 'order', rules: [], classifier: 'm-strong', members: [{ model_id: 'm-cheap', name: 'Fixture Cheap', provider_name: 'Fixture' }, { model_id: 'm-strong', name: 'Fixture Strong', provider_name: 'Fixture' }] },
    },
    {
      kind: 'fast',
      name: '响应速度排序',
      desc: '根据最近的响应速度排列成员，优先尝试速度较快的供应商。',
      need: 'providers',
      group: null,
    },
    {
      kind: 'even',
      name: '同模型轮询',
      desc: '同一模型在多个供应商之间轮流使用，均衡分配请求。',
      need: '',
      group: { routing: 'rotate', rules: [], members: [{ model_id: 'm-cheap', name: 'Fixture Cheap', provider_name: 'Fixture' }] },
    },
  ];
  const catalog = [
    { id: 'm-cheap', name: 'Fixture Cheap', provider_id: 'p1', provider_name: 'Fixture', upstream_model_id: 'cheap-1', series: 'Fixture' },
    { id: 'm-strong', name: 'Fixture Strong', provider_id: 'p1', provider_name: 'Fixture', upstream_model_id: 'strong-1', series: 'Fixture' },
  ];
  const shortcutView = item => ({
    ...item,
    virtual_model: item.virtual_model ? { ...item.virtual_model } : null,
    triggers: item.triggers.map(tr => ({ ...tr, config: { ...(tr.config || {}) } })),
    config: JSON.parse(JSON.stringify(item.config || {})),
  });
  const hasIncompleteAction = body => (body?.config?.actions || []).some(action => {
    const cfg = action?.config || {};
    if (action?.type === 'generate') return !cfg.model_id || !cfg.prompt;
    if (action?.type === 'http') return !/^https?:\/\//i.test(String(cfg.url || ''));
    if (action?.type === 'route') return !(cfg.members || []).length;
    if (action?.type === 'modify_request') return !cfg.model && !cfg.system_append && cfg.temperature === undefined && !cfg.reasoning_effort;
    return false;
  });
  const state = { shortcuts, templates, catalog, writes: [], runs: [], generated: [] };
  let nextId = 100;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const p = req.path;
    if (p === '/auth/me') return res.json({ id: 7, username: 'Fixture', isAdmin: false, stats_consent: true });
    if (p === '/api/instance') return res.json({ edition: 'personal', runtime: 'server', capabilities: { personalProviders: true, teamAdmin: false, multiUser: false } });
    if (p === '/i18n/catalog') return res.json({});
    if (p === '/api/config') return res.json({ demo: true });
    if (p === '/api/admin/settings' && req.method === 'GET') return res.json({ stats_report_enabled: false });
    if (p === '/api/user/shortcuts' && req.method === 'GET') {
      return res.json({
        shortcuts: state.shortcuts.map(shortcutView),
        templates: state.templates,
        template_needs: { provider: '请先接入至少一个供应商', providers: '需要至少两家供应商的模型：目前只有 Fixture 提供', cheap: '需要一个价格低于 Fixture Strong 的模型', plan: '需要至少一个订阅或 Token 套餐供应商' },
        strategies: [{ value: 'order', label: '顺序回退' }, { value: 'fastest', label: '速度优先' }, { value: 'rotate', label: '轮询' }, { value: 'weighted', label: '权重随机' }],
        classifier_options: state.catalog,
        catalog: state.catalog,
        agents: [{ id: 'codex', label: 'Codex' }],
        intents: [{ value: 'hard', label: '难题' }, { value: 'easy', label: '简单' }],
        trigger_types: ['manual', 'schedule', 'webhook', 'gateway', 'virtual_model'].map(value => ({ value, label: value })),
        action_types: ['route', 'generate', 'if', 'set_variable', 'format_text', 'delay', 'http', 'notify', 'plugin_tool', 'modify_request'].map(value => ({ value })),
        plugin_tools: [],
        catalog_size: state.catalog.length,
      });
    }
    if (p === '/api/user/shortcuts' && req.method === 'POST') {
      state.writes.push({ method: 'POST', url: p, body: req.body });
      if (req.body?.fromTemplate) {
        const template = state.templates.find(t => t.kind === req.body.fromTemplate);
        const item = {
          id: `tpl-${nextId++}`,
          name: template?.name || req.body.fromTemplate,
          description: template?.desc || '',
          icon: 'flash-20-regular',
          enabled: true,
          triggers: [{ id: 'tr-1', type: 'virtual_model', enabled: true, config: { name: template?.name || '' } }],
          config: { version: 1, variables: {}, actions: [{ id: 'route', type: 'route', config: routeConfig }], output: { source: '', format: 'auto' } },
          virtual_model: { ref: `virtual/tpl-${nextId}`, name: template?.name || '' },
          last_run: null,
        };
        state.shortcuts.push(item);
        return res.json({ success: true, shortcut: shortcutView(item) });
      }
      const auto = req.body?.auto === true;
      const savedAsDraft = auto && (!req.body?.name || hasIncompleteAction(req.body));
      const item = {
        id: `sc-${nextId++}`,
        name: req.body?.name || '',
        description: req.body?.description || '',
        icon: req.body?.icon || 'flash-20-regular',
        enabled: req.body?.enabled !== false,
        triggers: req.body?.triggers || [{ id: 'tr-1', type: 'manual', enabled: true, config: {} }],
        config: req.body?.config || { version: 1, variables: {}, actions: [], output: { source: '', format: 'auto' } },
        virtual_model: null,
        draft: savedAsDraft,
        pending_draft: false,
        draft_payload: null,
        last_run: null,
      };
      state.shortcuts.push(item);
      return res.json({ success: true, draft: savedAsDraft, ...(savedAsDraft ? { error: '配置尚未完成' } : {}), shortcut: shortcutView(item), id: item.id });
    }
    let match = p.match(/^\/api\/user\/shortcuts\/([^/]+)\/run$/);
    if (match && req.method === 'POST') {
      state.runs.push({ id: match[1], body: req.body });
      return res.json({ run: { status: 'success', durationMs: 12, runId: `run-${state.runs.length}`, output: { text: 'Fixture run output' }, variables: {}, steps: [{ step_index: 1, action_type: 'notify', action_id: 'a1', status: 'success', duration_ms: 12, input: req.body?.input, output: 'ok' }] } });
    }
    match = p.match(/^\/api\/user\/shortcuts\/([^/]+)\/runs$/);
    if (match && req.method === 'GET') {
      return res.json({ runs: [{ id: 9, status: 'success', trigger_type: 'manual', started_at: now, duration_ms: 18 }, { id: 8, status: 'failed', trigger_type: 'schedule', started_at: now, duration_ms: 32 }] });
    }
    match = p.match(/^\/api\/user\/shortcuts\/runs\/([^/]+)$/);
    if (match && req.method === 'GET') {
      return res.json({ run: { id: Number(match[1]), status: 'success', input: { text: 'hello' }, output: { text: 'world' }, duration_ms: 18 }, artifacts: [], steps: [{ step_index: 1, action_type: 'http', action_id: 'a1', status: 'success', duration_ms: 18, input: { url: 'https://example.com' }, output: 'ok' }] });
    }
    if (p === '/api/user/shortcuts/preview' && req.method === 'POST') {
      return res.json({ output: { text: 'preview ok' }, members: [{ model_id: 'm-cheap', name: 'Fixture Cheap' }], meta: { routing: 'order' }, variables: {}, requestPatch: {} });
    }
    if (p === '/api/user/shortcuts/generate' && req.method === 'POST') {
      state.generated.push(req.body);
      return res.json({
        draft: {
          name: 'Agent 草稿',
          description: req.body?.prompt || '',
          icon: 'sparkle-20-regular',
          enabled: true,
          triggers: [{ id: 'tr-gen', type: 'manual', enabled: true, config: {} }],
          config: { version: 1, variables: {}, actions: [{ id: 'gen-1', type: 'notify', config: { title: 'Agent 草稿', body: '{{last}}', channel: 'inapp' } }], output: { source: '', format: 'auto' } },
        },
        warnings: ['Fixture warning'],
      });
    }
    match = p.match(/^\/api\/user\/shortcuts\/([^/]+)$/);
    if (match && req.method === 'PUT') {
      state.writes.push({ method: 'PUT', url: p, body: req.body });
      const item = state.shortcuts.find(s => s.id === match[1]);
      if (!item) return res.status(404).json({ error: 'not found' });
      const auto = req.body?.auto === true;
      if (auto && (!req.body?.name || hasIncompleteAction(req.body))) {
        item.pending_draft = true;
        item.draft_payload = {
          name: req.body?.name || '',
          description: req.body?.description || '',
          icon: req.body?.icon || 'flash-20-regular',
          enabled: req.body?.enabled !== false,
          config: req.body?.config,
          triggers: req.body?.triggers || [],
        };
        return res.json({ success: true, draft: true, error: '配置尚未完成', shortcut: shortcutView(item) });
      }
      Object.assign(item, {
        name: req.body?.name ?? item.name,
        description: req.body?.description ?? item.description,
        icon: req.body?.icon ?? item.icon,
        enabled: req.body?.enabled !== undefined ? !!req.body.enabled : item.enabled,
        config: req.body?.config ?? item.config,
        triggers: req.body?.triggers ?? item.triggers,
        ...(auto ? { draft: false, pending_draft: false, draft_payload: null } : {}),
      });
      return res.json({ success: true, ...(auto ? { draft: false } : {}), shortcut: shortcutView(item) });
    }
    if (match && req.method === 'DELETE') {
      state.writes.push({ method: 'DELETE', url: p });
      state.shortcuts = state.shortcuts.filter(s => s.id !== match[1]);
      return res.json({ success: true });
    }
    if (p.startsWith('/api/')) return res.status(200).json({});
    return next();
  });
  app.use((req, res, next) => {
    if (req.path === '/blora' || req.path.startsWith('/blora/')) return next();
    return next();
  });
  app.use('/blora', require('../server/blora-resources').createBloraResourceRouter());
  app.use(express.static(path.join(root, 'public')));
  app.get('/console', (req, res) => res.sendFile(path.join(root, 'public/pages/app.html')));
  const assets = new Map();
  const snapshot = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) snapshot(file);
      else if (/\.(js|css|html)$/.test(file)) assets.set('/' + path.relative(path.join(root, 'public'), file).split(path.sep).join('/'), fs.readFileSync(file));
    }
  };
  snapshot(path.join(root, 'public'));
  app.get('/static-snapshot/*splat', (req, res) => res.status(404).end());
  state.assets = assets;
  return { app, state };
}

async function launchChrome(tempDir) {
  const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-extensions', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${tempDir}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--window-size=1440,900', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeLog = '';
  chrome.stderr.on('data', chunk => { chromeLog = (chromeLog + chunk).slice(-12000); });
  const portFile = path.join(tempDir, 'DevToolsActivePort');
  for (let i = 0; i < 150 && !fs.existsSync(portFile); i++) {
    if (chrome.exitCode !== null) throw new Error(chromeLog || 'Chrome 启动失败');
    await sleep(100);
  }
  assert.ok(fs.existsSync(portFile), chromeLog || 'Chrome 未启动');
  const debug = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').split('\n')[0]}`;
  return { chrome, debug };
}

const cssColor = value => {
  const raw = String(value || '');
  const m = raw.match(/rgba?\(([^)]+)\)/);
  if (m) {
    const parts = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1, l: (parts[0] + parts[1] + parts[2]) / 765 };
  }
  const ok = raw.match(/oklch\(([^)]+)\)/);
  if (ok) {
    const parts = ok[1].split(/[ /]+/).filter(Boolean);
    const l = parseFloat(parts[0]);
    const a = parts.length > 3 ? parseFloat(parts[3]) : 1;
    return { r: l * 255, g: l * 255, b: l * 255, a, l };
  }
  return null;
};
const isDarkColor = value => {
  const c = cssColor(value);
  if (!c || c.a === 0) return false;
  return c.l < 0.5;
};

async function main() {
  // 单壳入口的缓存版本必须与构建常量一致，避免旧 CSS/JS 被长期缓存。
  const buildScript = fs.readFileSync(path.join(root, 'scripts/build-unified-shell.py'), 'utf8');
  const shellVersion = buildScript.match(/^V = '([^']+)'/m)?.[1];
  assert.ok(shellVersion, 'build-unified-shell.py 缺少版本常量 V');
  const appHtml = fs.readFileSync(path.join(root, 'public/pages/app.html'), 'utf8');
  const consoleHtml = fs.readFileSync(path.join(root, 'public/pages/console.html'), 'utf8');
  const templatesJs = fs.readFileSync(path.join(root, 'public/js/shell/templates.js'), 'utf8');
  assert.ok(appHtml.includes(`/js/shell/templates.js?v=${shellVersion}`), `app.html templates.js 版本应为 ${shellVersion}`);
  assert.ok(appHtml.includes(`/css/shell-personal.min.css?v=${shellVersion}`), `app.html shell-personal 版本应为 ${shellVersion}`);
  assert.ok(appHtml.includes(`/css/shell-shared.min.css?v=${shellVersion}`), `app.html shell-shared 版本应为 ${shellVersion}`);
  assert.ok(appHtml.includes(`/js/shell/bundles.js?v=${shellVersion}`), `app.html bundles.js 版本应为 ${shellVersion}`);
  assert.ok(appHtml.includes(`/js/shell/early.js?v=${shellVersion}`), `app.html early.js 版本应为 ${shellVersion}`);
  assert.ok(!appHtml.includes('admin-lazy-team-20261228a') || shellVersion !== 'admin-lazy-team-20261228b', 'app.html 不应残留旧版 shell 版本号');
  assert.ok(consoleHtml.includes('shortcuts.css?v=shortcuts-autosave-20261229a'), 'console.html 应引用新的快捷指令样式版本');
  assert.ok(templatesJs.includes(`/js/app/shortcuts-00-core.js?v=${shellVersion}`), 'templates.js 快捷指令脚本版本应与单壳版本一致');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'shortcuts-liquid-chrome-'));
  const { app, state } = shortcutFixture();
  const server = http.createServer(app);
  let chrome;
  let cdp;
  const results = { scratchDir, baseline: baselineOnly, checks: {}, errors: [], screenshots: {} };
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const launched = await launchChrome(temp);
    chrome = launched.chrome;
    const debug = launched.debug;
    const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      try {
        localStorage.setItem('theme', 'light');
        localStorage.setItem('crewrouter-liquid-appearance', JSON.stringify({ v: 3, wallpaper: 'theme', palette: 'mineral', icons: 'frost', performanceMode: false }));
      } catch (_) {}
    ` });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const navigate = async (url, waitFor) => {
      await cdp.send('Page.navigate', { url });
      await cdp.wait(waitFor, `页面加载 ${url}`, 60000);
      await cdp.evaluate(`window.CrewRouterLiquid?.scan?.()`).catch(() => {});
      await sleep(500);
    };
    await navigate(`${base}/console#shortcuts`, `window.CrewShell?.scope === 'personal' && app?.currentPage === 'shortcuts' && !!document.querySelector('#shortcutsPage.active #shortcutsRoot .sc-workbench--library')`);

    const layout = await cdp.evaluate(`(() => {
      const page = document.querySelector('#shortcutsPage');
      const main = document.querySelector('.main-content');
      const sidebar = document.querySelector('.sidebar');
      const topbar = document.querySelector('.mobile-topbar');
      const tabbar = document.querySelector('.mobile-bottom-tabbar');
      const wallpaper = document.querySelector('.lg-wallpaper');
      const workbench = page.querySelector('.sc-workbench');
      const toolbar = page.querySelector('.sc-toolbar');
      const search = page.querySelector('.sc-search');
      const tile = page.querySelector('.sc-tile');
      const xSide = page.querySelector('.sc-sidebar');
      const r = el => el ? (() => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom }; })() : null;
      const cs = el => el ? getComputedStyle(el) : null;
      return {
        page: r(page), main: r(main), sidebar: r(sidebar), topbar: r(topbar), tabbar: r(tabbar), workbench: r(workbench),
        sidebarDisplay: sidebar && cs(sidebar).display,
        topbarDisplay: topbar && cs(topbar).display,
        tabbarDisplay: tabbar && cs(tabbar).display,
        wallpaperOpacity: wallpaper && cs(wallpaper).opacity,
        pagePosition: cs(page).position,
        pageOverflow: cs(page).overflow,
        mainOverflow: cs(main).overflow,
        mainHeight: main && cs(main).height,
        sidebarPosition: cs(sidebar).position,
        background: {
          page: cs(page).backgroundColor,
          workbench: workbench && cs(workbench).backgroundColor,
          main: page.querySelector('.sc-main') && cs(page.querySelector('.sc-main')).backgroundColor,
          toolbar: toolbar && cs(toolbar).backgroundColor,
          toolbarFilter: toolbar && cs(toolbar).backdropFilter,
          toolbarLens: toolbar && toolbar.style.getPropertyValue('--lens'),
          sidebar: xSide && cs(xSide).backgroundColor,
          tile: tile && cs(tile).backgroundColor,
          tileImage: tile && cs(tile).backgroundImage,
          search: search && cs(search).backgroundColor,
          searchFilter: search && cs(search).backdropFilter,
          text: cs(page).color,
          title: page.querySelector('.sc-toolbar__title') && cs(page.querySelector('.sc-toolbar__title')).color,
        },
        tokens: {
          sheet: cs(page).getPropertyValue('--sheet').trim(),
          text: cs(page).getPropertyValue('--text').trim(),
          line: cs(page).getPropertyValue('--line').trim(),
          accent: cs(page).getPropertyValue('--accent').trim(),
        },
        skin: document.documentElement.dataset.skin,
        hasLens: !!document.querySelector('#lg-lens-defs'),
        windowDots: document.querySelectorAll('.sc-window-dots').length,
      };
    })()`);
    results.checks.layout = layout;
    console.log(JSON.stringify({ reachable: true, layout }, null, 2));

    await cdp.screenshot(path.join(scratchDir, 'shortcuts-baseline.png'));

    if (!baselineOnly) {
      // 1. 页面位于控制台主内容区，不覆盖导航、不隐藏壁纸和移动端让位。
      assert.notEqual(layout.pagePosition, 'fixed', '#shortcutsPage 不应脱离文档流');
      assert.ok(layout.page.x >= layout.main.x - 1 && layout.page.right <= layout.main.right + 1, `#shortcutsPage 应位于 .main-content 内: ${JSON.stringify({ page: layout.page, main: layout.main })}`);
      assert.ok(layout.sidebar && layout.sidebar.w > 100 && layout.sidebarDisplay !== 'none', '控制台侧栏应保持可见');
      assert.ok(layout.topbar && layout.tabbar, '移动端顶栏/底栏节点应保留');
      const desktopChrome = await cdp.evaluate(`(() => {
        const title = document.querySelector('#pageTitle');
        const header = document.querySelector('.content-header');
        return {
          titleText: title?.textContent?.trim(),
          titleDisplay: title ? getComputedStyle(title).display : null,
          headerDisplay: header ? getComputedStyle(header).display : null,
          headerHeight: header ? header.getBoundingClientRect().height : 0,
        };
      })()`);
      results.checks.desktopChrome = desktopChrome;
      assert.ok(desktopChrome.titleText && desktopChrome.titleDisplay !== 'none' && desktopChrome.headerHeight > 0, `桌面端页面标题应可见: ${JSON.stringify(desktopChrome)}`);
      assert.notEqual(layout.wallpaperOpacity, '0', '壁纸不应被隐藏');
      assert.ok(layout.mainOverflow !== 'hidden', '主内容区不应强制 overflow hidden');
      assert.equal(layout.windowDots, 0, '不应保留 macOS 窗口红黄绿圆点');
      assert.equal(layout.skin, 'liquid', '页面应启用液体皮肤');
      assert.equal(layout.hasLens, true, '应挂载液体透镜定义');

      // 2. 晶液令牌与分层
      for (const key of ['page', 'workbench', 'main', 'toolbar', 'sidebar', 'tile', 'search']) {
        assert.ok(!/rgb\(30, 30, 30\)|rgb\(38, 38, 37\)|rgb\(44, 44, 46\)/.test(layout.background[key] || ''), `${key} 不应保留 Apple 深色块: ${layout.background[key]}`);
      }
      assert.ok(layout.tokens.sheet && layout.tokens.text && layout.tokens.line && layout.tokens.accent, `应解析晶液令牌: ${JSON.stringify(layout.tokens)}`);
      assert.ok(/url\(/.test(layout.background.toolbarLens) || /blur\(/.test(layout.background.toolbarFilter), '工具栏应有液体透镜或模糊');
      assert.ok(/blur\(/.test(layout.background.searchFilter), `搜索框应有液体控制层材质: ${layout.background.searchFilter}`);
      assert.ok(!/rgb\(30, 30, 30\)|rgb\(38, 38, 37\)|rgb\(44, 44, 46\)/.test(layout.background.search || ''), `搜索框不应保留 Apple 深色块: ${layout.background.search}`);

      // 3. 浅/深色切换
      const readThemeState = () => cdp.evaluate(`(() => {
        const page = document.querySelector('#shortcutsPage');
        const cs = el => el ? getComputedStyle(el) : null;
        return {
          theme: document.documentElement.dataset.theme,
          pageBg: cs(page).backgroundColor,
          contentBg: cs(page.querySelector('.sc-content')).backgroundColor,
          text: cs(page).color,
          title: cs(page.querySelector('.sc-toolbar__title')).color,
          tileBg: cs(page.querySelector('.sc-tile')).backgroundColor,
          searchBg: cs(page.querySelector('.sc-search')).backgroundColor,
          sheet: cs(page).getPropertyValue('--sheet').trim(),
        };
      })()`);
      const lightState = await readThemeState();
      await cdp.evaluate(`window.themeManager.toggle()`);
      await cdp.wait(`document.documentElement.dataset.theme === 'dark'`, '切换到深色');
      await sleep(300);
      const darkState = await readThemeState();
      const light = { state: lightState, sheet: lightState.sheet };
      const dark = { state: darkState, sheet: darkState.sheet };
      results.checks.theme = { light, dark };
      assert.notEqual(light.state.text, dark.state.text, '文字颜色应随主题变化');
      assert.notEqual(light.state.title, dark.state.title, '标题颜色应随主题变化');
      assert.notEqual(light.state.sheet, dark.state.sheet, '纸面令牌应随主题变化');
      assert.notEqual(light.state.contentBg, dark.contentBg, '内容纸面背景应随主题变化');
      assert.notEqual(light.state.tileBg, dark.tileBg, '卡片背景应随主题变化');
      assert.ok(!isDarkColor(light.state.contentBg), `浅色模式内容面不应残留暗色背景: ${light.state.contentBg}`);
      assert.ok(!isDarkColor(light.state.tileBg), `浅色模式卡片不应残留暗色背景: ${light.state.tileBg}`);
      assert.ok(isDarkColor(light.state.title), `浅色模式标题应为深色文字: ${light.state.title}`);
      assert.ok(!isDarkColor(dark.state.title), `深色模式标题应为浅色文字: ${dark.state.title}`);
      assert.ok(cssColor(light.state.text) && cssColor(light.state.text).a > 0.3, `文字应可读: ${light.state.text}`);
      await cdp.screenshot(path.join(scratchDir, 'shortcuts-liquid-dark.png'));
      await cdp.evaluate(`(() => { window.themeManager.theme = 'light'; window.themeManager.applyTheme(); })()`);
      await cdp.wait(`document.documentElement.dataset.theme === 'light'`, '切回浅色');
      await sleep(350);
      await cdp.screenshot(path.join(scratchDir, 'shortcuts-liquid-light.png'));

      // 3b. 侧栏与视图切换的水滴指示器、编辑器纸面/玻璃层、搜索框控制层
      const controls = await cdp.evaluate(`(() => {
        const nav = document.querySelector('#shortcutsRoot .sc-sidebar__nav');
        const indicator = nav?.querySelector(':scope > .indicator');
        const rim = nav?.querySelector(':scope > .ind-rim');
        const viewToggle = document.querySelector('#shortcutsRoot .sc-view-toggle');
        const viewIndicator = viewToggle?.querySelector(':scope > .indicator');
        return {
          navIndicator: !!indicator,
          navRim: !!rim,
          navLens: rim?.style.getPropertyValue('--lens') || '',
          navReady: nav?.hasAttribute('data-ind-ready') === true,
          viewIndicator: !!viewIndicator,
          viewReady: viewToggle?.hasAttribute('data-ind-ready') === true,
          searchBackdrop: getComputedStyle(document.querySelector('#shortcutsRoot .sc-search')).backdropFilter,
          toolbarBackdrop: getComputedStyle(document.querySelector('#shortcutsRoot .sc-toolbar')).backdropFilter,
        };
      })()`);
      results.checks.controls = controls;
      assert.ok(controls.navIndicator && controls.navReady, `侧栏应挂载水滴指示器: ${JSON.stringify(controls)}`);
      assert.ok(controls.viewIndicator && controls.viewReady, `视图切换应挂载水滴指示器: ${JSON.stringify(controls)}`);
      assert.ok(/blur\(|url\(/.test(controls.searchBackdrop) || /blur\(|url\(/.test(controls.toolbarBackdrop), `控制层应具备皮质材质: ${JSON.stringify(controls)}`);

      // 4. 核心交互回归
      const functional = await cdp.evaluate(`(async () => {
        const page = document.querySelector('#shortcutsPage');
        const state = app._scState();
        const out = {};
        out.initial = { view: state.view, layout: state.layout, cards: page.querySelectorAll('.sc-tile[data-sc-id]').length };
        app._scSetView('automation');
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        out.automation = { view: app._scState().view, cards: page.querySelectorAll('.sc-tile[data-sc-id]').length, title: page.querySelector('#scToolbarTitle')?.textContent };
        app._scSetView('center');
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        out.center = { view: app._scState().view, templates: page.querySelectorAll('.sc-tile--template').length, title: page.querySelector('#scToolbarTitle')?.textContent };
        app._scSetView('shared');
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        out.shared = { view: app._scState().view, cards: page.querySelectorAll('.sc-tile[data-sc-id]').length };
        app._scSetView('quick');
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        out.quick = { view: app._scState().view, cards: page.querySelectorAll('.sc-tile[data-sc-id]').length };
        app._scSetView('all');
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        out.all = { view: app._scState().view, cards: page.querySelectorAll('.sc-tile[data-sc-id]').length };
        return out;
      })()`);
      results.checks.functional = functional;
      assert.equal(functional.initial.cards, 3, '全部视图应显示 3 张卡片');
      assert.equal(functional.automation.cards, 3, '自动化视图应显示 3 张卡片（含 webhook 触发器）');
      assert.equal(functional.center.templates, 3, '中心视图应显示 3 个模板');
      assert.equal(functional.shared.cards, 1, '共享视图应显示 1 张卡片');
      assert.equal(functional.quick.cards, 1, '快速操作视图应显示 1 张卡片（仅含手动触发器）');

      // 搜索、网格/列表切换
      await cdp.fill('#scSearchInput', '通知');
      await cdp.evaluate(`app._scFlushFilterNow()`);
      await cdp.wait(`document.querySelectorAll('#shortcutsRoot .sc-tile[data-sc-id]').length === 1`, '搜索过滤');
      await cdp.evaluate(`app.filterShortcuts('')`);
      await cdp.wait(`document.querySelectorAll('#shortcutsRoot .sc-tile[data-sc-id]').length === 3`, '清除搜索');
      await cdp.click('.sc-view-toggle button:nth-of-type(2)');
      await cdp.wait(`document.querySelectorAll('#shortcutsRoot .sc-row[data-sc-id]').length === 3`, '列表视图渲染');
      await cdp.click('.sc-view-toggle button:nth-of-type(1)');
      await cdp.wait(`document.querySelectorAll('#shortcutsRoot .sc-tile[data-sc-id]').length === 3`, '网格视图恢复');

      // 桌面侧栏折叠与展开入口回归
      const beforeCollapse = await cdp.evaluate(`(() => {
        const wb = document.querySelector('#shortcutsRoot .sc-workbench--library');
        const expand = wb.querySelector('.sc-toolbar__expand');
        return { collapsed: wb.classList.contains('is-sidebar-collapsed'), expandDisplay: getComputedStyle(expand).display };
      })()`);
      await cdp.click('.sc-sidebar__collapse');
      await cdp.wait(`document.querySelector('#shortcutsRoot .sc-workbench--library')?.classList.contains('is-sidebar-collapsed')`, '侧栏收起');
      const collapsed = await cdp.evaluate(`(() => {
        const wb = document.querySelector('#shortcutsRoot .sc-workbench--library');
        const sidebar = wb.querySelector('.sc-sidebar');
        const expand = wb.querySelector('.sc-toolbar__expand');
        return {
          sidebarDisplay: getComputedStyle(sidebar).display,
          expandDisplay: getComputedStyle(expand).display,
          expandVisible: expand.getClientRects().length > 0,
          expandBox: expand.getBoundingClientRect().width,
        };
      })()`);
      assert.ok(beforeCollapse.expandDisplay === 'none', `展开按钮应在未折叠时隐藏: ${JSON.stringify(beforeCollapse)}`);
      assert.equal(collapsed.sidebarDisplay, 'none', '收起后快捷指令侧栏应隐藏');
      assert.ok(collapsed.expandVisible && collapsed.expandBox > 0, `收起后必须保留可见的展开入口: ${JSON.stringify(collapsed)}`);
      await cdp.click('.sc-toolbar__expand');
      await cdp.wait(`!document.querySelector('#shortcutsRoot .sc-workbench--library')?.classList.contains('is-sidebar-collapsed')`, '侧栏展开');
      const expanded = await cdp.evaluate(`(() => {
        const wb = document.querySelector('#shortcutsRoot .sc-workbench--library');
        const sidebar = wb.querySelector('.sc-sidebar');
        return { sidebarDisplay: getComputedStyle(sidebar).display, sidebarWidth: sidebar.getBoundingClientRect().width };
      })()`);
      assert.ok(expanded.sidebarDisplay !== 'none' && expanded.sidebarWidth > 150, `展开后快捷指令侧栏应恢复: ${JSON.stringify(expanded)}`);

      // 路由动作预览错误：不应有重复 class，且错误色随主题变化
      await cdp.evaluate(`app.openRoutingGroupEditor(null)`);
      await cdp.wait(`!!document.querySelector('blora-dialog[open] #rgEditorBody')`, '路由动作编辑器打开');
      await sleep(300);
      await cdp.evaluate(`(() => {
        const editor = app._rgEditorState();
        if (!editor) return;
        if (editor.previewTimer) { clearTimeout(editor.previewTimer); editor.previewTimer = null; }
        editor.preview = null;
        editor.previewError = '路由成员不可用';
        app._rgRenderPreviewBox();
      })()`);
      const previewError = await cdp.evaluate(`(() => {
        const box = document.querySelector('#rgPreviewBox');
        const note = box?.querySelector('.rg-preview__note');
        return { cls: note?.className || '', color: note ? getComputedStyle(note).color : '', html: note?.outerHTML.slice(0, 200) || '' };
      })()`);
      assert.ok(!/class=.*class=/.test(previewError.html), `预览错误标记不应含重复 class: ${previewError.html}`);
      assert.ok(previewError.cls.split(/\s+/).includes('sc-preview__error'), `预览错误应带 sc-preview__error: ${previewError.cls}`);
      assert.ok(cssColor(previewError.color) && cssColor(previewError.color).l < 0.62, `预览错误应使用 danger 色: ${previewError.color}`);
      await cdp.evaluate(`(() => { const editor = app._rgEditorState(); if (editor?.previewTimer) clearTimeout(editor.previewTimer); app._rgCloseEditor?.(); })()`);
      await cdp.wait(`document.querySelectorAll('blora-dialog[open]').length === 0`, '关闭路由动作编辑对话框');
      await sleep(200);

      // 新建编辑器、操作库、保存、返回
      await cdp.click('.sc-toolbar__add');
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--editor')`, '编辑器打开');
      await cdp.fill('#scEditorTitleInput', '浏览器新快捷指令');
      await cdp.wait(`document.querySelector('#scEditorSaveStatus')?.dataset.saveState === 'saved'`, '新建快捷指令自动保存');
      assert.ok(state.writes.some(w => w.method === 'POST' && w.body?.name === '浏览器新快捷指令' && w.body?.auto === true), '自动保存应提交 POST 到 API');
      await cdp.click('.sc-editor-save');
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--library')`, '保存后返回资料库');
      assert.ok(await cdp.evaluate(`document.querySelectorAll('#shortcutsRoot .sc-tile[data-sc-id]').length === 4`), '新建后应显示 4 张卡片');

      // 打开已有编辑器，检查晶液样式，再关闭
      await cdp.evaluate(`app.openShortcutEditor('task-split')`);
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--editor')`, '编辑已有快捷指令');
      const editor = await cdp.evaluate(`(() => {
        const page = document.querySelector('#shortcutsPage');
        const cs = el => el ? getComputedStyle(el) : null;
        const canvas = page.querySelector('.sc-editor-canvas');
        const panel = page.querySelector('.sc-editor-panel');
        const top = page.querySelector('.sc-editor-top');
        return {
          canvasBg: cs(canvas)?.backgroundColor,
          panelBg: cs(panel)?.backgroundColor,
          topBg: cs(top)?.backgroundColor,
          topFilter: cs(top)?.backdropFilter,
          titleColor: cs(page.querySelector('.sc-editor-title'))?.color,
          windowDots: page.querySelectorAll('.sc-window-dots').length,
        };
      })()`);
      results.checks.editor = editor;
      assert.ok(!isDarkColor(editor.canvasBg), `浅色编辑器画布不应残留暗色: ${editor.canvasBg}`);
      assert.ok(!isDarkColor(editor.panelBg), `浅色编辑器面板不应残留暗色: ${editor.panelBg}`);
      assert.ok(!isDarkColor(editor.topBg), `浅色编辑器顶栏不应残留暗色: ${editor.topBg}`);
      assert.equal(editor.windowDots, 0, '编辑器不应保留窗口圆点');
      await cdp.screenshot(path.join(scratchDir, 'shortcuts-liquid-editor.png'));
      await cdp.click('.sc-editor-back');
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--library')`, '编辑器返回资料库');

      // 自动保存：编辑已有快捷指令后无需点击保存，状态更新并写入 API
      await cdp.evaluate(`app.openShortcutEditor('task-split')`);
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--editor')`, '编辑已有快捷指令（自动保存）');
      await cdp.fill('#scEditorTitleInput', '任务难度分流·自动保存');
      await cdp.wait(`document.querySelector('#scEditorSaveStatus')?.dataset.saveState === 'saved'`, '自动保存完成');
      assert.ok(await cdp.evaluate(`app._scState().data.shortcuts.find(s => s.id === 'task-split')?.name === '任务难度分流·自动保存'`), '自动保存应更新本地列表');
      assert.ok(state.writes.some(w => w.method === 'PUT' && w.url.endsWith('/task-split') && w.body?.name === '任务难度分流·自动保存' && w.body?.auto === true), '自动保存应发送带 auto 标记的 PUT');
      await cdp.click('.sc-editor-back');
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--library')`, '自动保存后返回资料库');
      await cdp.wait(`[...document.querySelectorAll('#shortcutsRoot .sc-tile[data-sc-id]')].some(el => el.dataset.scId === 'task-split' && el.textContent.includes('任务难度分流·自动保存'))`, '资料库显示自动保存后的标题');

      // 关闭编辑器时立即落盘尚未触发的自动保存
      await cdp.evaluate(`app.openShortcutEditor('daily-notify')`);
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--editor')`, '编辑每日通知');
      await cdp.fill('#scEditorTitleInput', '每日用量通知·关闭前保存');
      await cdp.click('.sc-editor-back');
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--library')`, '关闭前保存并返回资料库');
      assert.ok(state.writes.some(w => w.method === 'PUT' && w.url.endsWith('/daily-notify') && w.body?.name === '每日用量通知·关闭前保存' && w.body?.auto === true), '返回时应立即保存未落盘修改');
      assert.ok(await cdp.evaluate(`app._scState().data.shortcuts.find(s => s.id === 'daily-notify')?.name === '每日用量通知·关闭前保存'`), '关闭前保存应更新本地列表');

      // 不完整配置自动保存为草稿，补全后自动转为已保存
      await cdp.evaluate(`app.openShortcutEditor('daily-notify')`);
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--editor')`, '编辑每日通知添加动作');
      await cdp.evaluate(`app._scAddAction('generate')`);
      await cdp.wait(`document.querySelector('#scEditorSaveStatus')?.dataset.saveState === 'draft'`, '不完整配置保存为草稿');
      assert.ok(state.writes.some(w => w.method === 'PUT' && w.url.endsWith('/daily-notify') && w.body?.auto === true && w.body?.config?.actions?.some(a => a.type === 'generate' && !a.config?.model_id)), '草稿保存应提交不完整动作');
      assert.ok(await cdp.evaluate(`app._scState().data.shortcuts.find(s => s.id === 'daily-notify')?.pending_draft === true`), '列表状态应标记待发布草稿');
      await cdp.click('.sc-editor-back');
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--library')`, '草稿保存后返回资料库');
      await cdp.wait(`[...document.querySelectorAll('#shortcutsRoot .sc-tile[data-sc-id]')].some(el => el.dataset.scId === 'daily-notify' && el.textContent.includes('草稿'))`, '资料库显示草稿徽章');
      await cdp.evaluate(`app.openShortcutEditor('daily-notify')`);
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--editor')`, '重新打开草稿');
      assert.ok(await cdp.evaluate(`app._scEditorState()?.draft?.config?.actions?.[1]?.type === 'generate' && !app._scEditorState()?.draft?.config?.actions?.[1]?.config?.model_id`), '重新打开应恢复未完成草稿');
      await cdp.evaluate(`app._scToggleActionExpand(1)`);
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-action-item[data-sc-action-index="1"] select')`, '展开恢复的生成动作');
      await cdp.evaluate(`(() => {
        const sel = document.querySelector('#shortcutsRoot .sc-action-item[data-sc-action-index="1"] select');
        if (!sel) return;
        sel.value = 'm-cheap';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await cdp.wait(`document.querySelector('#scEditorSaveStatus')?.dataset.saveState === 'saved'`, '补全后转为已保存');
      assert.ok(await cdp.evaluate(`app._scState().data.shortcuts.find(s => s.id === 'daily-notify')?.pending_draft !== true`), '补全后应清除草稿标记');
      await cdp.click('.sc-editor-back');
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--library')`, '草稿补全后返回资料库');

      // 内嵌路由动作编辑器：无需名称即可应用，并自动保存
      await cdp.evaluate(`app.openShortcutEditor('task-split')`);
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--editor')`, '打开任务分流编辑路由');
      await cdp.evaluate(`app._scToggleActionExpand(0)`);
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-action-item[data-sc-action-index="0"] .sc-action-card__body')`, '展开路由动作');
      await cdp.evaluate(`document.querySelector('#shortcutsRoot .sc-action-item[data-sc-action-index="0"] .sc-mini-btn--accent')?.click()`);
      await cdp.wait(`!!document.querySelector('blora-dialog[open] #rgEditorBody')`, '打开路由动作配置');
      await cdp.evaluate(`app._rgSetField('routing', 'rotate')`);
      await cdp.evaluate(`document.querySelector('#rgEditorSaveBtn')?.click()`);
      await cdp.wait(`!document.querySelector('blora-dialog[open] #rgEditorBody')`, '应用路由配置');
      await cdp.wait(`document.querySelector('#scEditorSaveStatus')?.dataset.saveState === 'saved'`, '路由配置自动保存');
      assert.ok(await cdp.evaluate(`app._scEditorState()?.draft?.config?.actions?.[0]?.config?.routing === 'rotate'`), '路由动作应更新为轮换策略');
      assert.ok(state.writes.some(w => w.method === 'PUT' && w.url.endsWith('/task-split') && w.body?.config?.actions?.[0]?.config?.routing === 'rotate' && w.body?.auto === true), '路由配置变更应自动保存');
      await cdp.click('.sc-editor-back');
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--library')`, '路由编辑后返回资料库');

      // 模板添加
      await cdp.evaluate(`app._scSetView('center')`);
      await cdp.wait(`document.querySelectorAll('#shortcutsRoot .sc-tile--template').length === 3`, '模板中心');
      await cdp.evaluate(`document.querySelector('#shortcutsRoot .sc-tile--template:not(.is-missing) .sc-template-btn')?.click()`);
      await sleep(600);
      assert.ok(state.writes.some(w => w.method === 'POST' && w.body?.fromTemplate === 'smart'), '模板添加应提交 fromTemplate');
      await cdp.wait(`app._scState().data.shortcuts.length === 5`, '模板添加后数据更新');
      await cdp.evaluate(`app._scSetView('all')`);
      await cdp.wait(`document.querySelectorAll('#shortcutsRoot .sc-tile[data-sc-id]').length === 5`, '返回全部后卡片数');

      // Blora Agent 生成入口
      await cdp.evaluate(`app.openShortcutGenerateDialog()`);
      await cdp.wait(`!!document.querySelector('blora-dialog[open] #scGeneratePrompt')`, '生成对话框打开');
      await cdp.fill('#scGeneratePrompt', '每天晚上汇总用量');
      await cdp.evaluate(`document.querySelector('#scGenerateBtn').click()`);
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--editor #scEditorTitleInput')`, '生成草稿进入编辑器');
      assert.ok(state.generated.some(g => g.prompt === '每天晚上汇总用量'), '生成请求应命中 API');
      await cdp.click('.sc-editor-back');
      await cdp.wait(`!!document.querySelector('#shortcutsRoot .sc-workbench--library')`, '关闭生成草稿');

      // 手动运行、运行历史、停用与删除
      await cdp.evaluate(`app.openShortcutRun('task-split')`);
      await cdp.wait(`!!document.querySelector('blora-dialog[open] #scRunInput')`, '运行对话框打开');
      await cdp.evaluate(`document.querySelector('blora-dialog[open] .blora-button[data-variant="primary"]').click()`);
      await cdp.wait(`!!document.querySelector('blora-dialog[open] .sc-run-result')`, '运行结果渲染');
      await cdp.evaluate(`document.querySelector('blora-dialog[open] .blora-button[data-variant="secondary"]')?.click()`);
      await cdp.wait(`!document.querySelector('blora-dialog[open] #scRunInput')`, '关闭运行对话框');
      assert.ok(state.runs.some(r => r.id === 'task-split'), '运行请求应命中 API');

      await cdp.evaluate(`app.openShortcutRuns('task-split')`);
      await cdp.wait(`!!document.querySelector('blora-dialog[open] #scRunsBody .sc-run-item')`, '运行历史列表');
      await cdp.evaluate(`document.querySelector('blora-dialog[open] #scRunsBody .sc-run-item')?.click()`);
      await cdp.wait(`!!document.querySelector('blora-dialog[open] #scRunsBody .sc-run-detail')`, '运行历史详情');
      await cdp.evaluate(`document.querySelector('blora-dialog[open] .dialog-close, blora-dialog[open] [data-dialog-close]')?.click()`);
      await sleep(250);
      await cdp.evaluate(`document.querySelectorAll('blora-dialog[open]').forEach(d => d.close?.())`);
      await sleep(200);

      await cdp.evaluate(`app.toggleShortcutEnabled('daily-notify', false)`);
      await cdp.wait(`app._scState().data.shortcuts.find(s => s.id === 'daily-notify')?.enabled === false`, '停用快捷指令');
      assert.ok(state.writes.some(w => w.method === 'PUT' && w.url.endsWith('/daily-notify')), '停用请求应命中 API');

      const beforeDelete = state.shortcuts.length;
      await cdp.evaluate(`void app.deleteShortcut('quick-http')`);
      await cdp.wait(`!!document.querySelector('blora-dialog[open]')`, '删除确认对话框');
      await cdp.evaluate(`document.querySelector('blora-dialog[open] [data-dialog-confirm]')?.click()`);
      await cdp.wait(`app._scState().data.shortcuts.length === ${beforeDelete - 1}`, '删除后列表更新');
      assert.ok(state.writes.some(w => w.method === 'DELETE' && w.url.endsWith('/quick-http')), '删除请求应命中 API');

      // 移动端页面流检查：顶栏、底栏和页面位置
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await sleep(450);
      const mobile = await cdp.evaluate(`(() => {
        const page = document.querySelector('#shortcutsPage');
        const topbar = document.querySelector('.mobile-topbar');
        const tabbar = document.querySelector('.mobile-bottom-tabbar');
        const sidebar = document.querySelector('.sidebar');
        const r = el => el ? (() => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom }; })() : null;
        return {
          page: r(page), topbar: r(topbar), tabbar: r(tabbar), sidebar: r(sidebar),
          topbarDisplay: topbar && getComputedStyle(topbar).display,
          tabbarDisplay: tabbar && getComputedStyle(tabbar).display,
          overflow: document.documentElement.scrollWidth <= innerWidth + 2,
          pagePosition: getComputedStyle(page).position,
        };
      })()`);
      results.checks.mobile = mobile;
      assert.equal(mobile.pagePosition, 'relative', '移动端快捷指令页仍在页面流中');
      assert.notEqual(mobile.topbarDisplay, 'none', '移动端顶栏可见');
      assert.notEqual(mobile.tabbarDisplay, 'none', '移动端底栏可见');
      assert.equal(mobile.overflow, true, '移动端无横向溢出');
      await cdp.screenshot(path.join(scratchDir, 'shortcuts-mobile.png'));

      const errors = [
        ...cdp.exceptions.map(e => e.exception?.description || e.text),
        ...cdp.consoleErrors,
      ];
      results.errors = errors;
      assert.deepEqual(cdp.exceptions.map(e => e.exception?.description || e.text), [], '应无未捕获异常');
    }
  } catch (error) {
    results.failure = { message: error.message, stack: error.stack };
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch (_) {}
    try { chrome?.kill('SIGTERM'); } catch (_) {}
    try { server.close(); } catch (_) {}
  }
  const logFile = path.join(scratchDir, baselineOnly ? 'shortcuts-baseline.log' : 'shortcuts-liquid-check.log');
  fs.writeFileSync(logFile, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`LOG ${logFile}`);
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
