#!/usr/bin/env node
'use strict';
/*
 * 浏览器测试：API 密钥创建成功弹窗（格式滑块 / 调用地址行 / 示例语言 / 配置客户端入口）。
 * 使用真实 console.html 弹窗骨架与线上 CSS/JS，在隔离 harness 中运行并输出截图。
 * 运行：node scripts/test-api-key-created-dialog-browser.js
 * 截图目录：API_KEY_CREATED_OUT=/path/to/dir（默认 os.tmpdir()/crewrouter-created-key）
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.API_KEY_CREATED_OUT || path.join(os.tmpdir(), 'crewrouter-created-key');
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractElement(html, tag, id) {
  const start = new RegExp(`<${tag}\\b[^>]*\\bid=["']${id}["'][^>]*>`, 'i').exec(html);
  if (!start) throw new Error(`Missing <${tag} id="${id}">`);
  const tagRe = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = start.index + start[0].length;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(html))) {
    if (match[0][1] === '/') depth -= 1;
    else if (!match[0].endsWith('/>')) depth += 1;
    if (depth === 0) return html.slice(start.index, match.index + match[0].length);
  }
  throw new Error(`Unclosed <${tag} id="${id}">`);
}

const consoleHtml = read('public/pages/console.html');
const cssPaths = [...consoleHtml.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi)]
  .map(m => m[1].split('?')[0])
  .filter(href => !href.includes('shell-') && !href.startsWith('http') && fs.existsSync(path.join(ROOT, 'public', href)));
const dialogHtml = [
  extractElement(consoleHtml, 'blora-dialog', 'apiKeyCreatedModal'),
  extractElement(consoleHtml, 'blora-dialog', 'configToolSelectModal'),
].join('\n');

const scripts = [
  '/vendor/blora-2.1.0/blora.global.js',
  '/js/vendor/fluent-icons.js',
  '/js/blora-foundation.js',
  '/js/dom.js',
  '/js/blora-dialog.js',
  '/js/theme-runtime.js',
  '/js/liquid-optics.js',
  '/js/liquid-glass.js',
  '/js/client-config.js',
  '/js/app/core.js',
  '/js/app/client-config.js',
  '/js/app/api-keys-02-sort-model-picker-3.js',
  '/js/app/api-keys-05-inline-rename.js',
].filter(s => fs.existsSync(path.join(ROOT, 'public', s)));

const harnessHtml = `<!doctype html>
<html lang="zh-CN" data-skin="liquid" data-translucency="on">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>API key created dialog test</title>
${cssPaths.map(href => `<link rel="stylesheet" href="${href}">`).join('\n')}
<style>body { margin: 0; min-height: 100vh; }</style>
</head>
<body class="blora-page">
<div class="app-container"><main class="main-content">
  <div id="apiKeysPage" class="page lg-page active">
    <h1 style="padding:40px;color:var(--lg-fg)">API Key 与用量</h1>
  </div>
</main></div>
${dialogHtml}
<script>
  window.t = value => String(value);
  window.I18N = { t: window.t, lang: 'zh', current: () => 'zh', applyDom() {} };
  window.__toasts = [];
  window.addEventListener('error', e => { window.__lastError = e.message; });
</script>
${scripts.map(s => `<script src="${s}"></script>`).join('\n')}
<script>
  window.app = Object.assign({
    _configKey: null,
    showToast(message, type) { window.__toasts.push({ message, type }); },
  }, window.__CR_CONSOLE_PARTS || {});
  const origGenerate = window.app.generateClaudeConfig?.bind(window.app);
  window.__configKeySeen = null;
  window.app.generateClaudeConfig = function (keyId) {
    window.__configKeySeen = keyId;
    this.closeModals();
    this._configKey = { id: keyId };
    const modal = document.getElementById('configToolSelectModal');
    this._ensureConfigWizardBound(modal);
    this.filterConfigTools('');
    this._goConfigWizardPage('list', { immediate: true });
    this.showModal('configToolSelectModal');
  };
  window.__ready = true;
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = decodeURIComponent(url.pathname);
  if (pathname === '/__test') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(harnessHtml);
    return;
  }
  if (pathname.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
    return;
  }
  const file = path.join(ROOT, 'public', pathname);
  if (!file.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); res.end(); return; }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404); res.end('not found'); return; }
    const ext = path.extname(file);
    const types = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
});

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const port = srv.address().port; srv.close(() => resolve(port)); });
  });
}

class CDP {
  constructor(url) {
    this.id = 0; this.pending = new Map(); this.errors = [];
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (!message.id) {
        if (message.method === 'Runtime.exceptionThrown') this.errors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'exception');
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer); this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error))); else pending.resolve(message.result);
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
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text + ': ' + (response.exceptionDetails.exception?.description || ''));
    return response.result.value;
  }
  async wait(expression, label, tries = 100) {
    for (let i = 0; i < tries; i++) {
      try { if (await this.evaluate(expression)) return; } catch (_) {}
      await sleep(100);
    }
    throw new Error(`timeout waiting for ${label || expression}`);
  }
  async screenshot(name) {
    const result = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
    console.log('  saved', file);
  }
}

async function main() {
  const serverPort = await freePort();
  const debugPort = await freePort();
  await new Promise(resolve => server.listen(serverPort, '127.0.0.1', resolve));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crewrouter-created-key-chrome-'));
  const chromeBin = process.env.CHROME_BIN || 'google-chrome';
  const chrome = spawn(chromeBin, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  try {
    let version = null;
    for (let i = 0; i < 200; i++) {
      try { version = await fetch(`http://127.0.0.1:${debugPort}/json/version`).then(r => r.json()); break; } catch (_) { await sleep(150); }
    }
    assert.ok(version, 'Chrome remote debugging did not start');
    const target = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    const cdp = new CDP(target.webSocketDebuggerUrl);
    try {
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
      const testKey = 'sk-9f4a2c7e81b0436d5a1c8e2f7093b4d6a5c1e8f2';

      for (const viewport of [{ width: 1440, height: 960, mobile: false }, { width: 390, height: 844, mobile: true }]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile });
        for (const theme of ['dark', 'light']) {
          await cdp.send('Page.navigate', { url: `http://127.0.0.1:${serverPort}/__test` });
          await cdp.wait('window.__ready === true && !!window.customElements.get("blora-dialog") && !!window.customElements.get("blora-segmented")', 'harness ready');
          await cdp.evaluate(`(() => {
            window.__copied = [];
            try {
              Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: {
                  writeText: async text => { window.__copied.push(String(text)); },
                  readText: async () => window.__copied.at(-1) || '',
                },
              });
            } catch (_) {}
            document.documentElement.dataset.bloraColorScheme = '${theme}';
            document.documentElement.dataset.theme = '${theme}';
            document.documentElement.classList.toggle('dark', '${theme}' === 'dark');
            app.showCreatedApiKey(${JSON.stringify(testKey)}, { id: 123, name: '测试 Key', custom_model_name: 'claude-fable-5' });
          })()`);
          await cdp.wait(`(() => { const modal = document.getElementById('apiKeyCreatedModal'); const track = modal.querySelector('#apiKeyCreatedFormat > .blora-segmented'); const ind = [...track.querySelectorAll(':scope > .indicator, :scope > .blora-segmented__indicator')].find(el => el.getBoundingClientRect().width > 0); const active = track.querySelector('.blora-segmented__item[data-active]'); if (!ind || !active) return false; const ir = ind.getBoundingClientRect(), ar = active.getBoundingClientRect(); return Math.abs(ir.left - ar.left) < 2 && Math.abs(ir.width - ar.width) < 2; })()`, 'indicator settles');
          await sleep(120);

          const initial = await cdp.evaluate(`(() => {
            const modal = document.getElementById('apiKeyCreatedModal');
            const panel = modal.shadowRoot.querySelector('[part="panel"]');
            const pr = panel.getBoundingClientRect();
            const kr = document.getElementById('apiKeyCreatedValue').getBoundingClientRect();
            const track = modal.querySelector('#apiKeyCreatedFormat > .blora-segmented');
            const indicator = [...track.querySelectorAll(':scope > .indicator, :scope > .blora-segmented__indicator')].find(el => el.getBoundingClientRect().width > 0) || track.querySelector(':scope > .blora-segmented__indicator');
            const active = track.querySelector('.blora-segmented__item[data-active]');
            const ir = indicator?.getBoundingClientRect(), ar = active?.getBoundingClientRect();
            return {
              open: modal.hasAttribute('open'),
              keyText: document.getElementById('apiKeyCreatedValue').textContent,
              keyVisible: kr.height > 10 && kr.width > 40,
              endpoint: document.getElementById('apiKeyCreatedEndpoint').textContent,
              code: document.getElementById('apiKeyCreatedExampleCode').textContent,
              segValue: document.getElementById('apiKeyCreatedFormat').value,
              indicatorMatchesActive: !!ir && !!ar && Math.abs(ir.left - ar.left) < 3 && Math.abs(ir.width - ar.width) < 3,
              ir: ir && { x: ir.x, w: ir.width }, ar: ar && { x: ar.x, w: ar.width }, indClass: indicator?.className, indCount: track.querySelectorAll('.indicator').length,
              panelInViewport: pr.top >= -1 && pr.left >= -1 && pr.right <= innerWidth + 1 && pr.bottom <= innerHeight + 1,
              docOverflow: document.documentElement.scrollWidth - innerWidth,
              panelOverflow: panel.scrollWidth - panel.clientWidth,
              pr: { w: pr.width, h: pr.height },
            };
          })()`);
          assert.equal(initial.open, true, 'dialog should be open');
          assert.equal(initial.keyText, testKey);
          assert.equal(initial.keyVisible, true, 'full key must be visibly rendered');
          assert.ok(initial.endpoint.endsWith('/v1/chat/completions'), `openai endpoint expected, got ${initial.endpoint}`);
          assert.ok(initial.code.includes(testKey) && initial.code.startsWith('curl'), 'curl snippet with key expected');
          assert.equal(initial.segValue, 'openai_chat');
          assert.equal(initial.indicatorMatchesActive, true, `sliding indicator aligned with active segment: ${JSON.stringify({ ir: initial.ir, ar: initial.ar })}`);
          assert.equal(initial.panelInViewport, true, `panel inside viewport: ${JSON.stringify(initial.pr)}`);
          assert.ok(initial.docOverflow <= 1, `no document overflow, got ${initial.docOverflow}`);
          assert.ok(initial.panelOverflow <= 1, `no panel horizontal overflow, got ${initial.panelOverflow}`);

          const tag = `${viewport.width}-${theme}`;
          await cdp.screenshot(`created-${tag}-openai.png`);

          // 复制密钥、复制调用地址、复制示例代码
          const copied = await cdp.evaluate(`(async () => {
            const modal = document.getElementById('apiKeyCreatedModal');
            const keyBtn = modal.querySelector('.ak-created-copy-key');
            keyBtn.click();
            await new Promise(r => setTimeout(r, 80));
            const afterKey = { copied: window.__copied.slice(), label: keyBtn.textContent };
            modal.querySelector('.ak-created-endpoint-box .copy-btn').click();
            await new Promise(r => setTimeout(r, 80));
            modal.querySelector('.ak-created-example-bar .copy-btn').click();
            await new Promise(r => setTimeout(r, 80));
            const bgs = ['apiKeyCreatedValue', 'apiKeyCreatedEndpoint', 'apiKeyCreatedExampleCode']
              .map(id => getComputedStyle(document.getElementById(id)).backgroundColor);
            return { afterKey, all: window.__copied.slice(), bgs };
          })()`);
          assert.deepEqual(copied.afterKey.copied, [testKey], 'copy key button copies full key');
          assert.ok(copied.afterKey.label.includes('已复制'), 'copy key button shows copied feedback');
          assert.ok(copied.all[1].endsWith('/v1/chat/completions'), 'endpoint copy copies current endpoint');
          assert.ok(copied.all[2].includes(testKey) && copied.all[2].startsWith('curl'), 'example copy copies visible snippet');
          assert.deepEqual(copied.bgs, ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'], `inner code backgrounds should be transparent: ${copied.bgs}`);
          await sleep(2100);

          // 切换滑块到 Anthropic Messages（模拟真实点击滑块项）
          await cdp.evaluate(`document.querySelector('#apiKeyCreatedFormat .blora-segmented__item[data-value="anthropic_messages"]').click()`);
          await sleep(500);
          const anth = await cdp.evaluate(`(() => {
            const modal = document.getElementById('apiKeyCreatedModal');
            const track = modal.querySelector('#apiKeyCreatedFormat > .blora-segmented');
            const indicator = [...track.querySelectorAll(':scope > .indicator, :scope > .blora-segmented__indicator')].find(el => el.getBoundingClientRect().width > 0) || track.querySelector(':scope > .blora-segmented__indicator');
            const active = track.querySelector('.blora-segmented__item[data-active]');
            const ir = indicator.getBoundingClientRect(), ar = active.getBoundingClientRect();
            return {
              endpoint: document.getElementById('apiKeyCreatedEndpoint').textContent,
              code: document.getElementById('apiKeyCreatedExampleCode').textContent,
              segValue: document.getElementById('apiKeyCreatedFormat').value,
              activeValue: active?.dataset.value,
              indicatorAligned: Math.abs(ir.left - ar.left) < 3 && Math.abs(ir.width - ar.width) < 3,
            };
          })()`);
          assert.equal(anth.segValue, 'anthropic_messages');
          assert.equal(anth.activeValue, 'anthropic_messages');
          assert.ok(anth.endpoint.endsWith('/v1/messages'), `anthropic endpoint expected, got ${anth.endpoint}`);
          assert.ok(anth.code.includes('x-api-key') && anth.code.includes('anthropic-version'), 'anthropic curl headers expected');
          assert.equal(anth.indicatorAligned, true, `indicator should slide to active segment: ${JSON.stringify(anth)}`);
          await cdp.screenshot(`created-${tag}-anthropic.png`);

          // 切换示例语言
          await cdp.evaluate(`app.setCreatedExampleLang('python')`);
          await sleep(120);
          const py = await cdp.evaluate(`document.getElementById('apiKeyCreatedExampleCode').textContent`);
          assert.ok(py.startsWith('import requests') && py.includes(testKey), 'python snippet expected');
          assert.equal(await cdp.evaluate(`document.querySelector('.ak-created-lang[data-created-lang="python"]').getAttribute('aria-pressed')`), 'true');
          await cdp.evaluate(`app.setCreatedExampleLang('node')`);
          await sleep(80);
          assert.ok((await cdp.evaluate(`document.getElementById('apiKeyCreatedExampleCode').textContent`)).startsWith('const res = await fetch('));

          // 再测 Responses 与 Gemini 格式切换后调用地址同步变化
          await cdp.evaluate(`app.setCreatedKeyFormat('openai_responses')`);
          assert.ok((await cdp.evaluate(`document.getElementById('apiKeyCreatedEndpoint').textContent`)).endsWith('/v1/responses'));
          await cdp.evaluate(`app.setCreatedKeyFormat('gemini')`);
          assert.ok((await cdp.evaluate(`document.getElementById('apiKeyCreatedEndpoint').textContent`)).includes('/v1beta/models/'));

          // 重新打开恢复默认 openai_chat + curl，点击“配置客户端”跳到配置向导并带入 keyId
          await cdp.evaluate(`document.getElementById('apiKeyCreatedModal').close('api')`);
          await sleep(400);
          await cdp.evaluate(`app.showCreatedApiKey(${JSON.stringify(testKey)}, { id: 123 })`);
          await sleep(400);
          assert.equal(await cdp.evaluate(`document.getElementById('apiKeyCreatedFormat').value`), 'openai_chat');
          await cdp.evaluate(`document.querySelector('#apiKeyCreatedModal .ak-created-config-btn').click()`);
          await sleep(500);
          const afterConfig = await cdp.evaluate(`({
            createdOpen: document.getElementById('apiKeyCreatedModal').hasAttribute('open'),
            wizardOpen: document.getElementById('configToolSelectModal').hasAttribute('open'),
            keyIdSeen: window.__configKeySeen,
            page: document.getElementById('configToolSelectModal').getAttribute('data-cfg-page'),
          })`);
          assert.deepEqual(afterConfig, { createdOpen: false, wizardOpen: true, keyIdSeen: 123, page: 'list' });
          await cdp.screenshot(`created-${tag}-client-config.png`);

          assert.deepEqual(cdp.errors, [], `page errors: ${cdp.errors.join('; ')}`);
          console.log(`PASS ${tag} (${JSON.stringify(initial.pr)})`);
        }
      }
      console.log('ALL PASSED');
    } finally {
      cdp.ws.close();
    }
  } finally {
    chrome.kill('SIGTERM');
    server.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
