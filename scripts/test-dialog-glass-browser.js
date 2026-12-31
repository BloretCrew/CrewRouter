#!/usr/bin/env node
'use strict';
/*
 * Repeatable browser audit for CrewRouter dialog glass.
 *
 * The audit serves the real shipped CSS/JS and injects the real dialog markup
 * extracted from console.html / admin.html / playground.html into an isolated
 * harness. It drives real dialog entry points (Dialog.*, static Blora dialogs,
 * model attribution, quota/report/model-picker overlays, native popup notices,
 * and the admin library drawer) and checks computed glass, layout, scrim,
 * focus, scroll and lens lifecycle at desktop/mobile in light/dark themes.
 *
 * Run: node scripts/test-dialog-glass-browser.js
 * Evidence: set DIALOG_AUDIT_OUT=/path/to/scratch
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
const OUT = process.env.DIALOG_AUDIT_OUT || path.join(os.tmpdir(), 'crewrouter-dialog-audit');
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
const adminHtml = read('public/pages/admin.html');
const playgroundHtml = read('public/pages/playground.html');
const appHtml = read('public/pages/app.html');

const staticDialogs = [
  extractElement(consoleHtml, 'blora-dialog', 'sessionSummaryModal'),
  extractElement(consoleHtml, 'blora-dialog', 'statsConsentModal'),
  extractElement(consoleHtml, 'blora-dialog', 'keySignatureModal'),
  extractElement(consoleHtml, 'blora-dialog', 'createApiKeyModal'),
  extractElement(consoleHtml, 'blora-dialog', 'configToolSelectModal'),
  extractElement(consoleHtml, 'blora-dialog', 'modelUptimeModal'),
  extractElement(consoleHtml, 'blora-dialog', 'batchEditMyModelsModal'),
  extractElement(adminHtml, 'blora-dialog', 'gatewayRequestDetailModal'),
  extractElement(adminHtml, 'blora-dialog', 'addProviderModal'),
  extractElement(adminHtml, 'blora-dialog', 'adminTestResultModal'),
  extractElement(adminHtml, 'blora-dialog', 'popupNoticeEditorModal'),
  extractElement(adminHtml, 'blora-dialog', 'editUserModal'),
  extractElement(playgroundHtml, 'blora-dialog', 'pgHistoryModal'),
];
const adminLibraryManagerHtml = extractElement(adminHtml, 'div', 'adminLibraryManager');

function stylesheetPaths(file) {
  const html = read(file);
  return [...html.matchAll(/<link\b[^>]*>/gi)].map(m => m[0])
    .filter(tag => /rel=["']stylesheet["']/i.test(tag))
    .map(tag => (tag.match(/href=["']([^"']+)["']/i) || [])[1])
    .filter(Boolean)
    .map(href => href.split('?')[0]);
}
const cssPaths = [];
for (const href of [
  ...stylesheetPaths('public/pages/console.html'),
  ...stylesheetPaths('public/pages/admin.html'),
  '/css/playground.css',
  '/css/popup-notices.css',
  '/css/model-trace.css',
  '/css/stats-bento-desktop.css',
  '/css/admin-library-manager.css',
  '/css/provider-model-picker.css',
  '/css/admin-dialogs-blora.css',
  '/css/admin-providers-blora.css',
  '/css/admin-gateway-console.css',
  '/css/api-keys.css',
  '/css/config-dialog-blora.css',
  '/css/provider-quota-stats.css',
  '/css/quota-cycle-report.css',
  '/css/mobile-tabbar.css',
  '/css/mobile-pages.css',
  '/css/liquid-glass-pages.css',
]) {
  if (!href || href.includes('shell-') || href.startsWith('http')) continue;
  if (cssPaths.includes(href)) continue;
  cssPaths.push(href);
}

const harnessHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dialog glass audit</title>
${cssPaths.map(href => `<link rel="stylesheet" href="${href}">`).join('\n')}
<link rel="stylesheet" data-crewrouter-skin="liquid" href="/css/liquid-glass.css">
<link rel="stylesheet" data-crewrouter-skin="liquid" href="/css/liquid-material.css">
<style>
  body { margin: 0; min-height: 100vh; }
  .audit-background { padding: 32px; }
  .audit-background .audit-bg-card { max-width: 900px; padding: 26px; border-radius: 28px; background: var(--lg-inset-surface, var(--card)); box-shadow: var(--lg-shadow-card, none); }
  .audit-background h1 { margin: 0 0 10px; }
  .audit-background p { color: var(--lg-fg-secondary, var(--muted-foreground)); line-height: 1.7; }
</style>
</head>
<body class="blora-page">
<div class="audit-background">
  <div class="audit-bg-card">
    <h1>对话框玻璃审计背景</h1>
    <p>真实页面内容作为背景，用于验证对话框的折射、着色、阴影和文字可读性。</p>
    <p>对话框打开后应保持视口内、无横向溢出，并在关闭时释放透镜。</p>
  </div>
</div>
<main class="main-content">
  <div class="page active lg-page" id="modelLibraryPage"></div>
  <div class="page" id="adminProvidersPage"></div>
</main>
${staticDialogs.join('\n')}
${adminLibraryManagerHtml}
<div id="traceReportsBanner" style="display:none"></div>
<script>
  window.t = value => value;
  window.I18N = { t: value => value, lang: 'zh' };
  function AdminApp() {}
  AdminApp.prototype.navigateTo = async function () {};
  AdminApp.prototype._parseAdminHash = function () { return {}; };
  AdminApp.prototype._buildAdminHash = function () { return ''; };
  AdminApp.prototype._writeAdminHash = function () {};
  AdminApp.prototype.loadPage = async function () {};
  AdminApp.prototype.loadTeams = async function () {};
  AdminApp.prototype._notifyModelsCatalogChanged = function () {};
</script>
<script src="/vendor/blora-2.1.0/blora.global.js"></script>
<script src="/js/model-series-rules.js"></script>
<script src="/js/model-icon.js"></script>
<script src="/js/blora-select-icons.js"></script>
<script src="/js/blora-foundation.js"></script>
<script src="/js/dom.js"></script>
<script src="/js/blora-dialog.js"></script>
<script src="/js/theme-runtime.js"></script>
<script src="/js/liquid-optics.js"></script>
<script src="/js/liquid-switch.js"></script>
<script src="/js/liquid-glass.js"></script>
<script src="/js/time-format.js"></script>
<script src="/js/provider-quota-overview.js"></script>
<script src="/js/provider-quota-stats.js"></script>
<script src="/js/quota-cycle-report.js"></script>
<script src="/js/provider-model-picker.js"></script>
<script src="/js/popup-notices.js"></script>
<script src="/js/app/core.js"></script>
<script src="/js/app/model-library-00-core.js"></script>
<script src="/js/admin/script-ai.js"></script>
<script src="/js/admin-library-integration.js"></script>
<script type="module" src="/js/model-trace.js"></script>
<script>
  window.__audit = {
    app: Object.assign({}, window.__CR_CONSOLE_PARTS),
    admin: Object.assign({ _SCRIPT_AI_MODEL_STORAGE_KEY: 'dialogAuditScriptAiModel' }, window.__CR_ADMIN_PARTS),
    adminLib: Object.assign(new AdminApp(), { loadProviders: async function () {}, loadModels: async function () {}, showTeamDetail: async function () {} }),
    picker: null,
    modalHandle: null,
    confirmPromise: null,
    confirmResult: undefined,
    lensCount: function () {
      let count = document.querySelectorAll('#lg-lens-defs filter').length;
      for (const host of document.querySelectorAll('blora-dialog, blora-drawer, blora-command')) {
        count += host.shadowRoot?.querySelectorAll('[data-lg-shadow-defs] filter').length || 0;
      }
      return count;
    },
    inspect: function (cfg) {
      const alpha = color => {
        if (!color || color === 'transparent') return 0;
        const slash = color.match(/\\/\\s*([\\d.]+%?)\\s*\\)/);
        if (slash) return slash[1].endsWith('%') ? parseFloat(slash[1]) / 100 : parseFloat(slash[1]);
        const rgba = color.match(/rgba?\\(([^)]+)\\)/);
        if (rgba) {
          const parts = rgba[1].split(/[,\\s/]+/).filter(Boolean);
          return parts.length >= 4 ? parseFloat(parts[3]) : 1;
        }
        return 1;
      };
      const visible = el => !!(el && el.isConnected && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
      const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
      const style = el => {
        if (!el) return null;
        const cs = getComputedStyle(el);
        return {
          background: cs.backgroundColor,
          backgroundAlpha: alpha(cs.backgroundColor),
          radius: parseFloat(cs.borderTopLeftRadius) || 0,
          radiusText: cs.borderTopLeftRadius,
          shadow: cs.boxShadow,
          backdrop: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
          color: cs.color,
          overflowY: cs.overflowY
        };
      };
      const host = cfg.kind === 'custom' || cfg.kind === 'native' ? null : document.querySelector('blora-dialog[open]');
      let surface = null;
      let panel = null;
      let overlay = null;
      let glassOwner = 'panel';
      if (cfg.kind === 'custom') {
        surface = document.querySelector(cfg.surface);
        overlay = document.querySelector(cfg.overlay);
      } else if (cfg.kind === 'native') {
        surface = document.querySelector(cfg.surface);
        overlay = document.querySelector(cfg.overlay);
      } else {
        const legacy = host?.querySelector(':scope > .modal-content');
        panel = host?.shadowRoot?.querySelector('[part="panel"]') || null;
        if (legacy) { surface = legacy; glassOwner = 'content'; }
        else surface = panel;
      }
      if (!surface) return { error: 'surface not found', host: !!host, cfg };
      const surfaceStyle = style(surface);
      const panelStyle = style(panel);
      const overlayStyle = style(overlay);
      let scrim = { found: false, backdrop: 'none', backdrops: [], background: '' };
      if (host) {
        const masks = [...(host.shadowRoot?.querySelectorAll('.blora-dialog__mask, .blora-dialog__backdrop, [part="backdrop"]') || [])];
        if (masks.length) {
          const styles = masks.map(mask => {
            const cs = getComputedStyle(mask);
            return { cls: mask.className || '', backdrop: cs.backdropFilter || cs.webkitBackdropFilter || 'none', background: cs.backgroundColor };
          });
          scrim = { found: true, backdrop: styles.map(s => s.backdrop).join(','), backdrops: styles.map(s => s.backdrop), background: styles.map(s => s.background).join(',') };
        }
      } else if (cfg.kind === 'native' && overlay) {
        const cs = getComputedStyle(overlay, '::backdrop');
        scrim = { found: true, backdrop: cs.backdropFilter || cs.webkitBackdropFilter || 'none', backdrops: [cs.backdropFilter || cs.webkitBackdropFilter || 'none'], background: cs.backgroundColor };
      } else if (overlay) {
        const cs = getComputedStyle(overlay);
        scrim = { found: true, backdrop: cs.backdropFilter || cs.webkitBackdropFilter || 'none', backdrops: [cs.backdropFilter || cs.webkitBackdropFilter || 'none'], background: cs.backgroundColor };
      }
      const skipNested = '[popover], .blora-select__popup, .blora-dropdown__menu, .blora-tooltip__bubble, .blora-popover__panel, .blora-datepicker__panel, .blora-timepicker__panel';
      const nestedSelectors = '.modal-content, .modal-header, .modal-footer, .provider-editor-header, .provider-editor-pages, .provider-editor-body, .provider-form-basics, .provider-form-section-body, .gc-body-pre, .gc-attempt, .quota-status, .quota-controls, .quota-history-chart-card, .provider-editor-alert, .cr-pn-hero, .cr-pn-hero-sheen, .cr-pn-card-body, .cr-pn-card-footer, .trace-report-dialog-head, .trace-report-actions, .trace-report-table-wrap, .script-ai-model-picker-head, .script-ai-model-picker-search, .script-ai-model-picker-foot, .script-ai-model-picker-list, .admin-library-manager-header, .admin-library-manager-body, .model-picker-toolbar, .model-picker-scroll, .provider-model-picker-footer';
      const nodes = new Set([...surface.querySelectorAll(nestedSelectors), ...(host ? host.querySelectorAll(nestedSelectors) : [])]);
      const nestedBlur = [];
      for (const el of nodes) {
        if (el === surface || !visible(el) || el.matches(skipNested)) continue;
        const cs = getComputedStyle(el);
        const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
        if (bf !== 'none') nestedBlur.push({ tag: el.tagName, cls: el.className || '', backdrop: bf });
      }
      const structural = surface.querySelectorAll('.modal-content, .modal-header, .modal-footer, .provider-editor-header, .provider-editor-pages, .provider-editor-body, .provider-form-basics, .provider-form-section-body, .gc-body-pre, .gc-attempt, .quota-status, .quota-controls, .quota-history-chart-card, .provider-editor-alert, .cr-pn-hero, .cr-pn-card-body, .cr-pn-card-footer, .trace-report-actions');
      const opaque = [];
      for (const el of structural) {
        if (!visible(el) || el === surface) continue;
        const cs = getComputedStyle(el);
        if (alpha(cs.backgroundColor) >= 0.95) opaque.push({ cls: el.className || el.tagName, background: cs.backgroundColor });
      }
      const headers = [...surface.querySelectorAll('.modal-header, .modal-footer, .provider-editor-header, .provider-editor-footer')]
        .filter(visible).map(el => ({ cls: el.className, background: getComputedStyle(el).backgroundColor, alpha: alpha(getComputedStyle(el).backgroundColor) }));
      const controls = [...surface.querySelectorAll('button, a.blora-button, input, select, textarea, blora-select, blora-switch')].filter(visible);
      const primary = controls.filter(el => el.matches('[data-variant="primary"], .blora-button[data-variant="primary"], button[type="submit"]'));
      const secondary = controls.filter(el => el.matches('[data-variant="secondary"], [data-variant="outline"], .blora-button[data-variant="secondary"]'));
      const focusables = controls.filter(el => !el.disabled && !el.hasAttribute('disabled'));
      const active = document.activeElement;
      const focusInside = !!(host && (active === host || host.contains(active) || host.shadowRoot?.contains(active))) || !!(surface && (active === surface || surface.contains(active)));
      const body = surface.querySelector('.modal-body');
      const longBody = body ? { scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, canScroll: body.scrollHeight > body.clientHeight + 2 } : null;
      return {
        cfg,
        host: !!host,
        glassOwner,
        surface: { tag: surface.tagName, cls: surface.className || '', ...surfaceStyle, rect: rect(surface) },
        panel: panelStyle,
        overlay: overlayStyle,
        scrim,
        nestedBlur,
        opaque,
        headers,
        controls: { total: controls.length, primary: primary.length, secondary: secondary.length, focusables: focusables.length },
        focusInside,
        longBody,
        viewport: { width: innerWidth, height: innerHeight },
        docOverflow: document.documentElement.scrollWidth - innerWidth,
        surfaceOverflow: surface.scrollWidth - surface.clientWidth,
        lensCount: window.__audit.lensCount(),
        lensVar: getComputedStyle(surface).getPropertyValue('--lens').trim() || host?.style.getPropertyValue('--lens').trim() || '',
        hostDebug: host ? { display: getComputedStyle(host).display, rect: rect(host), offset: [host.offsetWidth, host.offsetHeight], open: host.hasAttribute('open'), cls: host.className } : null,
        lensDebug: { host: host?.style.getPropertyValue('--lens') || '', surface: surface.style.getPropertyValue('--lens') || '', panel: panel?.style.getPropertyValue('--lens') || '', prepared: host?.dataset.legacyPrepared || '', direct: !!(host && host.querySelector(':scope > .modal-content') === surface) }
      };
    },
    cleanup: async function () {
      try { window.__audit.picker?.close?.(); } catch (_) {}
      try { window.__audit.modalHandle?.close?.(); } catch (_) {}
      try { window.CrewRouterPopupNotices?.destroy?.(); } catch (_) {}
      try { window.CrewRouterQuotaStats && document.getElementById('quotaHistoryDialog')?.close?.(); } catch (_) {}
      try { window.CrewRouterQuotaCycleReport && document.getElementById('quotaCycleDialog')?.close?.(); } catch (_) {}
      try { window.__audit.adminLib?.closeLibraryManager?.(false); } catch (_) {}
      document.querySelectorAll('.trace-report-modal, #scriptAiModelPickerOverlay').forEach(el => el.remove());
      document.querySelectorAll('blora-dialog[open]').forEach(el => { try { el.close('api'); } catch (_) { el.removeAttribute('open'); } });
      await new Promise(resolve => setTimeout(resolve, 280));
      window.CrewRouterLiquid?.scan?.();
      await new Promise(resolve => setTimeout(resolve, 160));
    }
  };
  window.__auditReady = true;
</script>
</body>
</html>`;

const activeJob = {
  id: 'job-1', status: 'running', created_at: '2026-12-30T12:53:17.569Z',
  valid_outputs: 1, attempted: 2, total_tokens: 3079, cost: 0, usage_unknown: true,
  target: { model_id: 'deepseek-v4', model_name: 'DeepSeek V4.1 Flash-1214', provider_name: 'DeepSeek', key_label: 'Key 1', icon_url: '/icons/series/deepseek.svg', model_series: 'deepseek' },
  probes: [{ status: 'completed', valid_numbers: 307 }, { status: 'reserved', valid_numbers: 0 }],
  result: null, version: 'bank-2026.12'
};
const completedJob = {
  ...activeJob, status: 'completed', valid_outputs: 3, attempted: 3, total_tokens: 4280, cost: 0.42, usage_unknown: false,
  probes: [{ status: 'completed', valid_numbers: 307 }, { status: 'completed', valid_numbers: 298 }, { status: 'completed', valid_numbers: 311 }],
  result: {
    results: [{ model: 'deepseek-v4', display_name: 'DeepSeek V4.1 Flash-1214', probability: 0.92, profile_similarity: 0.87 }, { model: 'other', display_name: 'Other Model', probability: 0.08, profile_similarity: 0.71 }],
    family_probabilities: [{ family: 'deepseek', display_name: 'DeepSeek', probability: 0.96 }],
    bank_version: 'bank-2026.12'
  }
};

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const apiRequests = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;
  if (pathname === '/__dialog-audit') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(harnessHtml);
    return;
  }
  if (pathname.startsWith('/api/')) {
    apiRequests.push(`${req.method} ${pathname}${url.search}`);
    if (pathname === '/api/csrf-token') return json(res, { token: 'audit-csrf' });
    if (pathname === '/api/user/model-trace/jobs' && req.method === 'GET') return json(res, { jobs: [activeJob] });
    if (pathname === '/api/user/model-trace/jobs/job-1') return json(res, activeJob);
    if (pathname === '/api/user/model-trace/jobs' && req.method === 'POST') return json(res, activeJob);
    if (pathname === '/api/user/model-trace/targets') return json(res, { targets: [] });
    if (pathname === '/api/user/model-trace/bank') return json(res, { model_count: 2, bank_version: 'bank-2026.12', candidates: [] });
    if (pathname === '/api/admin/models') return json(res, [{ id: 'm1', name: 'Model A', provider_name: 'Provider A', enabled: true, icon_url: '/icons/series/deepseek.svg' }]);
    if (pathname === '/api/admin/providers/p1/fetch-models') return json(res, { provider_name: 'Provider A', models: [{ id: 'm1', name: 'Model A', provider_name: 'Provider A', enabled: true, icon_url: '/icons/series/deepseek.svg' }], existingModels: [] });
    if (pathname === '/api/user/stats/provider-quota/history') return json(res, { rows: [], total: 0, page: 1, limit: 20 });
    if (pathname === '/api/user/stats/provider-quota/cycles') return json(res, { rows: [], total: 0, accounts: [], page: 1, limit: 20 });
    if (pathname === '/api/user/stats/provider-quota') return json(res, { accounts: [] });
    if (pathname === '/api/user/trace-sessions/sess-1') return json(res, { session: { public_id: 'sess-1', summary: { requests: 2, succeeded: 1, failed: 1, tokens: 1234 } }, events: [{ created_at: '2026-12-30T12:00:00Z', request_type: 'chat', semantics: { type: 'primary' }, model_id: 'm1', model_name: 'Model A', ok: true, tokens_used: 100, latency_ms: 42 }] });
    if (pathname === '/api/user/trace-sessions') return json(res, []);
    if (pathname === '/api/user/popup-notices') return json(res, []);
    return json(res, {});
  }
  if (pathname === '/favicon.ico' || pathname === '/favicon-32.png') { res.writeHead(204); res.end(); return; }
  let file = path.join(ROOT, 'public', decodeURIComponent(pathname));
  if (!file.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); res.end(); return; }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404); res.end('not found'); return; }
    const ext = path.extname(file);
    const types = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.html': 'text/html; charset=utf-8' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
});

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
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
        if (message.method === 'Runtime.exceptionThrown') this.errors.push(`exception: ${message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'unknown'}`);
        if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') this.errors.push(`console.error: ${message.params.args?.map(a => a.value ?? a.description ?? '').join(' ')}`);
        if (message.method === 'Log.entryAdded' && message.params.entry?.level === 'error') this.errors.push(`log: ${message.params.entry.text}`);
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
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, method === 'Page.captureScreenshot' ? 90000 : 45000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text + ': ' + (response.exceptionDetails.exception?.description || ''));
    return response.result.value;
  }
  async wait(expression, label, tries = 160) {
    for (let i = 0; i < tries; i++) {
      try { if (await this.evaluate(expression)) return; } catch (_) { /* navigation/eval race */ }
      await sleep(100);
    }
    throw new Error(`timeout waiting for ${label || expression}`);
  }
  async click(selector) {
    const point = await this.evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && !e.disabled);
      if (!el) return null;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight || !(hit === el || el.contains(hit))) return null;
      return { x, y };
    })()`);
    if (!point) throw new Error(`click target not hittable: ${selector}`);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    await sleep(280);
  }
  async key(key, code = key, windowsVirtualKeyCode = 27) {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
    await sleep(250);
  }
  async screenshot(name) {
    const result = await this.send('Page.captureScreenshot', { format: 'png' });
    const target = path.join(OUT, name);
    fs.writeFileSync(target, Buffer.from(result.data, 'base64'));
    return target;
  }
}

const CASES = [
  {
    id: 'confirm', kind: 'dialog', title: 'Dialog.confirm',
    open: `(() => { window.__audit.confirmResult = undefined; window.__audit.confirmPromise = Dialog.confirm('确认操作', '此操作会更新配置，是否继续？').then(v => { window.__audit.confirmResult = v; return v; }); return true; })()`,
    wait: `!!document.querySelector('blora-dialog[open] [data-dialog-confirm]')`,
    close: `document.querySelector('blora-dialog[open] [data-dialog-confirm]')?.click()`,
    closed: `!document.querySelector('blora-dialog[open]') && window.__audit.confirmResult === true`,
    expect: { controls: true, focusInside: true, lens: true }
  },
  {
    id: 'alert', kind: 'dialog', title: 'Dialog.alert',
    open: `(() => { window.__audit.confirmResult = undefined; window.__audit.confirmPromise = Dialog.alert('提示', '这是一个玻璃提示对话框。').then(v => { window.__audit.confirmResult = v; return v; }); return true; })()`,
    wait: `!!document.querySelector('blora-dialog[open] [data-dialog-confirm]')`,
    close: `document.querySelector('blora-dialog[open] [data-dialog-confirm]')?.click()`,
    closed: `!document.querySelector('blora-dialog[open]') && window.__audit.confirmResult === true`,
    expect: { controls: true, focusInside: true, lens: true }
  },
  {
    id: 'show-modal', kind: 'dialog', title: 'Dialog.showModal',
    open: `(() => { window.__audit.modalHandle = Dialog.showModal({ title: '编辑配置', width: 560, content: '<div class="audit-form" style="display:grid;gap:12px"><label class="blora-field"><span class="blora-field__label">名称</span><input class="blora-input" value="玻璃配置"></label><label class="blora-field"><span class="blora-field__label">备注</span><textarea class="blora-textarea" rows="3">保持晶液玻璃层级</textarea></label></div>', footer: '<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>取消</button><button type="button" class="blora-button" data-variant="primary" data-dialog-confirm>保存</button>' }); return true; })()`,
    wait: `!!document.querySelector('blora-dialog[open] .audit-form')`,
    close: `window.__audit.modalHandle?.close?.()`,
    closed: `!document.querySelector('blora-dialog[open]')`,
    expect: { controls: true, focusInside: true, lens: true }
  },
  {
    id: 'model-trace', kind: 'dialog', title: 'ModelTrace.view',
    open: `ModelTrace.view('job-1')`,
    wait: `!!document.querySelector('blora-dialog[open] .trace-dialog .trace-progress')`,
    close: `document.querySelector('blora-dialog[open] [data-trace-action="close"]')?.click()`,
    closed: `!document.querySelector('blora-dialog[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'static-legacy-summary', kind: 'dialog', title: '#sessionSummaryModal (legacy .modal-content)',
    open: `document.getElementById('sessionSummaryBody').innerHTML = Array.from({length: 40}, (_, i) => '<p>长内容段落 ' + (i + 1) + '：用于验证滚动状态仍保持玻璃面板与透明头尾。</p>').join(''); document.getElementById('sessionSummaryModal').show();`,
    wait: `!!document.querySelector('#sessionSummaryModal[open] .modal-content')`,
    close: `document.getElementById('sessionSummaryModal').close()`,
    closed: `!document.querySelector('#sessionSummaryModal[open]')`,
    expect: { controls: true, long: true, lens: true }
  },
  {
    id: 'static-legacy-admin-test', kind: 'dialog', title: '#adminTestResultModal (legacy)',
    open: `document.getElementById('adminTestResultBody').innerHTML = '<p>测试结果通过</p><pre class="gc-body-pre">model: demo\\nstatus: ok</pre>'; document.getElementById('adminTestResultModal').show();`,
    wait: `!!document.querySelector('#adminTestResultModal[open] .modal-content')`,
    close: `document.getElementById('adminTestResultModal').close()`,
    closed: `!document.querySelector('#adminTestResultModal[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'static-legacy-gateway', kind: 'dialog', title: '#gatewayRequestDetailModal (legacy)',
    open: `document.getElementById('gatewayRequestDetailBody').innerHTML = '<div class="gc-attempt"><div class="gc-attempt-head">attempt 1</div></div><pre class="gc-body-pre">{"ok":true}</pre>'; document.getElementById('gatewayRequestDetailModal').show();`,
    wait: `!!document.querySelector('#gatewayRequestDetailModal[open] .modal-content')`,
    close: `document.getElementById('gatewayRequestDetailModal').close()`,
    closed: `!document.querySelector('#gatewayRequestDetailModal[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'static-legacy-provider-editor', kind: 'dialog', title: '#addProviderModal (legacy provider editor)',
    open: `document.getElementById('addProviderModal').show();`,
    wait: `!!document.querySelector('#addProviderModal[open] .modal-content')`,
    close: `document.getElementById('addProviderModal').close()`,
    closed: `!document.querySelector('#addProviderModal[open]')`,
    expect: { controls: true, lens: true, mobileRadius: 0 }
  },
  {
    id: 'static-legacy-notice-editor', kind: 'dialog', title: '#popupNoticeEditorModal (legacy form)',
    open: `document.getElementById('popupNoticeEditorModal').show();`,
    wait: `!!document.querySelector('#popupNoticeEditorModal[open] .modal-content')`,
    close: `document.getElementById('popupNoticeEditorModal').close()`,
    closed: `!document.querySelector('#popupNoticeEditorModal[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'static-slot-key-signature', kind: 'dialog', title: '#keySignatureModal (slot panel)',
    open: `document.getElementById('keySignatureModal').show();`,
    wait: `!!document.querySelector('#keySignatureModal[open]')`,
    close: `document.getElementById('keySignatureModal').close()`,
    closed: `!document.querySelector('#keySignatureModal[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'static-slot-create-key', kind: 'dialog', title: '#createApiKeyModal (slot panel)',
    open: `document.getElementById('createApiKeyModal').show();`,
    wait: `!!document.querySelector('#createApiKeyModal[open]')`,
    close: `document.getElementById('createApiKeyModal').close()`,
    closed: `!document.querySelector('#createApiKeyModal[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'static-config-dialog', kind: 'dialog', title: '#configToolSelectModal (config glass)',
    open: `document.getElementById('configToolSelectModal').show();`,
    wait: `!!document.querySelector('#configToolSelectModal[open]')`,
    close: `document.getElementById('configToolSelectModal').close()`,
    closed: `!document.querySelector('#configToolSelectModal[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'static-slot-edit-user', kind: 'dialog', title: '#editUserModal (slot panel)',
    open: `document.getElementById('editUserModal').show();`,
    wait: `!!document.querySelector('#editUserModal[open]')`,
    close: `document.getElementById('editUserModal').close()`,
    closed: `!document.querySelector('#editUserModal[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'static-playground-history', kind: 'dialog', title: '#pgHistoryModal (playground)',
    precheck: `getComputedStyle(document.getElementById('pgHistoryModal')).display === 'none'`,
    open: `document.getElementById('pgHistoryModal').show();`,
    wait: `!!document.querySelector('#pgHistoryModal[open]')`,
    close: `document.getElementById('pgHistoryModal').close()`,
    closed: `!document.querySelector('#pgHistoryModal[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'dynamic-quota-history', kind: 'dialog', title: 'CrewRouterQuotaStats.open',
    open: `CrewRouterQuotaStats.open('user', 'p1', 'a1')`,
    wait: `!!document.querySelector('#quotaHistoryDialog[open] .modal-content')`,
    close: `document.getElementById('quotaHistoryDialog').close()`,
    closed: `!document.querySelector('#quotaHistoryDialog[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'dynamic-quota-cycle', kind: 'dialog', title: 'CrewRouterQuotaCycleReport.open',
    open: `CrewRouterQuotaCycleReport.open('user', new URLSearchParams({ days: '30' }), [])`,
    wait: `!!document.querySelector('#quotaCycleDialog[open]')`,
    close: `document.getElementById('quotaCycleDialog').close()`,
    closed: `!document.querySelector('#quotaCycleDialog[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'dynamic-model-picker', kind: 'dialog', title: 'ProviderModelPicker.open',
    open: `(async () => { window.__audit.picker = await ProviderModelPicker.open({ providerId: 'p1', providerName: 'Provider A', onAddedModels() {}, onChanged() {}, showToast() {} }); return true; })()`,
    wait: `!!document.querySelector('blora-dialog[open] .provider-model-picker')`,
    close: `window.__audit.picker?.close?.()`,
    closed: `!document.querySelector('blora-dialog[open]')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'custom-trace-report', kind: 'custom', title: 'trace-report overlay',
    surface: '.trace-report-dialog', overlay: '.trace-report-modal',
    open: `window.__audit.app.openTraceReport('sess-1')`,
    wait: `!!document.querySelector('.trace-report-modal .trace-report-dialog')`,
    close: `document.querySelector('.trace-report-dialog .blora-button')?.click()`,
    closed: `!document.querySelector('.trace-report-modal')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'custom-script-ai-picker', kind: 'custom', title: 'script-ai model picker overlay',
    surface: '.script-ai-model-picker', overlay: '.script-ai-model-picker-overlay',
    open: `window.__audit.admin._openScriptAiModelPicker(() => {})`,
    wait: `!!document.querySelector('#scriptAiModelPickerOverlay .script-ai-model-picker')`,
    close: `document.getElementById('scriptAiModelPickerClose')?.click()`,
    closed: `!document.getElementById('scriptAiModelPickerOverlay')`,
    expect: { controls: true, lens: true }
  },
  {
    id: 'custom-admin-library', kind: 'custom', title: 'admin library manager drawer',
    surface: '.admin-library-manager-panel', overlay: '.admin-library-manager', radius: 0,
    open: `window.__audit.adminLib.openLibraryManager('providers')`,
    wait: `!document.getElementById('adminLibraryManager').hidden`,
    close: `window.__audit.adminLib.closeLibraryManager(false)`,
    closed: `document.getElementById('adminLibraryManager').hidden === true`,
    expect: { controls: true, lens: true, radius: 0 }
  },
  {
    id: 'native-popup-notices', kind: 'native', title: 'native <dialog> popup notices',
    surface: '.cr-pn-card.is-active', overlay: '.cr-pn-overlay',
    open: `CrewRouterPopupNotices.open([{ id: 1, title: '系统通知', body: '这是一条使用原生 dialog 与晶液卡片的弹窗通知。' }])`,
    wait: `!!document.querySelector('.cr-pn-card.is-active')`,
    close: `CrewRouterPopupNotices.close({ immediate: true })`,
    closed: `!document.querySelector('.cr-pn-overlay')`,
    expect: { controls: true, lens: true, focusInside: false }
  }
];

const ONLY = (process.env.DIALOG_AUDIT_ONLY || '').split(',').map(s => s.trim()).filter(Boolean);
const ACTIVE_CASES = ONLY.length ? CASES.filter(cfg => ONLY.includes(cfg.id)) : CASES;
const SCREENSHOT_CASES = new Set(['confirm', 'model-trace', 'static-legacy-summary', 'static-legacy-provider-editor', 'static-slot-key-signature', 'custom-trace-report', 'custom-admin-library', 'native-popup-notices']);

function assertGlass(result, cfg, viewport, theme) {
  const label = `${cfg.id} @${viewport.width} ${theme}`;
  assert.ok(result && !result.error, `${label}: ${JSON.stringify(result)}`);
  const s = result.surface;
  const liveLens = viewport.width > 640;
  assert.ok(s.backgroundAlpha < 0.95, `${label}: surface must be translucent glass, got ${s.background}`);
  assert.ok(s.shadow && s.shadow !== 'none', `${label}: missing rim/shadow`);
  if (liveLens) assert.match(s.backdrop, /url\(/, `${label}: expected live liquid lens, got ${s.backdrop}; debug=${JSON.stringify(result.lensDebug)} host=${JSON.stringify(result.hostDebug)} lensCount=${result.lensCount} lensVar=${result.lensVar} owner=${result.glassOwner} panel=${JSON.stringify(result.panel)}`);
  else assert.match(s.backdrop, /(url\(|blur\()/, `${label}: expected lens or documented blur fallback, got ${s.backdrop}`);
  assert.ok(result.scrim.found, `${label}: missing scrim`);
  assert.ok(result.scrim.backdrops.every(value => value === 'none'), `${label}: scrim must not blur, got ${JSON.stringify(result.scrim.backdrops)}`);
  assert.deepEqual(result.nestedBlur, [], `${label}: nested backdrop-filter found`);
  assert.deepEqual(result.opaque, [], `${label}: opaque structural surface found`);
  for (const header of result.headers) assert.ok(header.alpha < 0.5, `${label}: solid header/footer ${header.cls} ${header.background}`);
  const expectedRadius = viewport.width <= 640 && cfg.expect.mobileRadius !== undefined
    ? cfg.expect.mobileRadius
    : (cfg.expect.radius !== undefined ? cfg.expect.radius : (cfg.radius !== undefined ? cfg.radius : 32));
  assert.equal(s.radius, expectedRadius, `${label}: expected radius ${expectedRadius}px, got ${s.radiusText}`);
  if (result.host && result.glassOwner === 'content') {
    assert.equal(result.panel.backdrop, 'none', `${label}: shadow panel must not blur behind legacy content`);
    assert.ok(result.panel.backgroundAlpha < 0.05, `${label}: legacy shadow panel must be transparent`);
  }
  assert.ok(s.rect.x >= -1 && s.rect.y >= -1 && s.rect.right <= viewport.width + 1 && s.rect.bottom <= viewport.height + 1, `${label}: dialog outside viewport ${JSON.stringify(s.rect)}`);
  assert.ok(result.docOverflow <= 1, `${label}: document horizontal overflow ${result.docOverflow}`);
  assert.ok(result.surfaceOverflow <= 1, `${label}: dialog horizontal overflow ${result.surfaceOverflow}`);
  if (cfg.expect.controls) {
    assert.ok(result.controls.total > 0, `${label}: no controls rendered`);
    assert.ok(result.controls.focusables > 0, `${label}: no focusable controls`);
  }
  if (cfg.expect.focusInside) assert.ok(result.focusInside, `${label}: focus did not move inside dialog`);
  if (cfg.expect.long) {
    assert.ok(result.longBody && result.longBody.canScroll, `${label}: long dialog body is not scrollable`);
  }
}

async function runCase(cdp, cfg, viewport, theme) {
  const baselineLens = await cdp.evaluate(`window.__audit.lensCount()`);
  console.log(`  baseline lens=${baselineLens}`);
  if (cfg.precheck) assert.ok(await cdp.evaluate(cfg.precheck), `${cfg.id}: precheck failed`);
  console.log(`  opening ${cfg.id}`);
  await cdp.evaluate(cfg.open);
  console.log(`  opened ${cfg.id}, waiting`);
  await cdp.wait(cfg.wait, `${cfg.id} open`);
  console.log(`  visible ${cfg.id}`);
  const surfaceExpr = cfg.kind === 'dialog'
    ? `(document.querySelector('blora-dialog[open] > .modal-content') || document.querySelector('blora-dialog[open]')?.shadowRoot?.querySelector('[part="panel"]'))`
    : `document.querySelector(${JSON.stringify(cfg.surface)})`;
  await cdp.wait(`(() => { const el = ${surfaceExpr}; if (!el) return false; const bf = getComputedStyle(el).backdropFilter || getComputedStyle(el).webkitBackdropFilter || ''; return ${viewport.width > 640 ? "/url\\(/.test(bf)" : "/(url|blur)\\(/.test(bf)"}; })()`, `${cfg.id} glass ready`);
  if (cfg.expect.focusInside) {
    await cdp.wait(`(() => { const h = document.querySelector('blora-dialog[open]'); const a = document.activeElement; return !!h && (a === h || h.contains(a) || !!h.shadowRoot?.contains(a)); })()`, `${cfg.id} focus inside`);
  }
  await cdp.wait(`(() => { const el = ${surfaceExpr}; if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= -1 && r.left >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; })()`, `${cfg.id} viewport settled`);
  await sleep(240);
  const result = await cdp.evaluate(`window.__audit.inspect(${JSON.stringify(cfg)})`);
  assertGlass(result, cfg, viewport, theme);
  if (viewport.width > 640 && cfg.expect.lens) assert.ok(result.lensCount > baselineLens, `${cfg.id}: lens was not registered on open (${baselineLens} -> ${result.lensCount})`);
  if (SCREENSHOT_CASES.has(cfg.id) && viewport.width === 1440 && theme === 'light') await cdp.screenshot(`desktop-light-${cfg.id}.png`);
  if (SCREENSHOT_CASES.has(cfg.id) && viewport.width === 390 && theme === 'dark') await cdp.screenshot(`mobile-dark-${cfg.id}.png`);
  if (cfg.id === 'static-legacy-summary') {
    const scrolled = await cdp.evaluate(`(() => { const b = document.querySelector('#sessionSummaryModal .modal-body'); if (!b) return false; b.scrollTop = b.scrollHeight; return b.scrollTop > 0; })()`);
    assert.ok(scrolled, `${cfg.id}: modal body did not scroll`);
    if (viewport.width === 1440 && theme === 'light') await cdp.screenshot(`scroll-${viewport.width}-${theme}.png`);
  }
  await cdp.evaluate(cfg.close);
  await cdp.wait(cfg.closed, `${cfg.id} close`);
  await cdp.wait(`window.__audit.lensCount() === ${baselineLens}`, `${cfg.id} lens cleanup`);
  const afterLens = await cdp.evaluate(`window.__audit.lensCount()`);
  if (viewport.width > 640 && cfg.expect.lens) assert.equal(afterLens, baselineLens, `${cfg.id}: lens was not released on close (${baselineLens} -> ${result.lensCount} -> ${afterLens})`);
  return result;
}

async function main() {
  const serverPort = await freePort();
  const debugPort = await freePort();
  await new Promise(resolve => server.listen(serverPort, '127.0.0.1', resolve));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crewrouter-dialog-chrome-'));
  const chromeBin = process.env.CHROME_BIN || 'google-chrome';
  const chrome = spawn(chromeBin, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank'
  ], { stdio: 'ignore' });
  const log = [];
  const say = line => { log.push(line); console.log(line); };
  try {
    let version = null;
    for (let i = 0; i < 300; i++) {
      try { version = await fetch(`http://127.0.0.1:${debugPort}/json/version`).then(r => r.json()); break; } catch (_) { await sleep(150); }
    }
    if (!version) throw new Error('Chrome remote debugging did not start');
    const target = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    const cdp = new CDP(target.webSocketDebuggerUrl);
    const results = [];
    try {
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Log.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      say('STEP navigate');
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${serverPort}/__dialog-audit` });
      say('STEP wait ready');
      try {
        await cdp.wait(`document.documentElement?.dataset?.skin === 'liquid' && !!window.ModelTrace && !!window.__audit && window.__auditReady === true`, 'audit harness ready', 600);
      } catch (error) {
        say('HARNESS STATE ' + JSON.stringify(await cdp.evaluate(`({ href: location.href, readyState: document.readyState, skin: document.documentElement?.dataset?.skin || '', modelTrace: !!window.ModelTrace, audit: !!window.__audit, readyFlag: window.__auditReady, body: (document.body?.innerText || '').slice(0, 120), title: document.title })`)));
        say('PAGE ERRORS ' + JSON.stringify(cdp.errors));
        throw error;
      }
      say('STEP ready');
      await sleep(900);

      const harnessUrl = `http://127.0.0.1:${serverPort}/__dialog-audit`;
      let firstCombo = true;
      for (const theme of ['light', 'dark']) {
        for (const viewport of [{ width: 1440, height: 900, mobile: false }, { width: 390, height: 844, mobile: true }]) {
          await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile });
          // Reload per theme/viewport so long audits never inherit accumulated SVG filters or dialog state.
          if (!firstCombo) {
            let reloaded = false;
            let lastError = null;
            for (let attempt = 0; attempt < 3 && !reloaded; attempt++) {
              try {
                const nav = await cdp.send('Page.navigate', { url: harnessUrl });
                say(`STEP reload ${viewport.width} ${theme} ${JSON.stringify(nav)}`);
                await cdp.wait(`document.documentElement?.dataset?.skin === 'liquid' && !!window.ModelTrace && !!window.__audit && window.__auditReady === true`, `harness reload ${viewport.width} ${theme}`, 600);
                reloaded = true;
              } catch (error) {
                lastError = error;
                await sleep(700);
              }
            }
            if (!reloaded) {
              say('RELOAD ERRORS ' + JSON.stringify(cdp.errors));
              throw lastError || new Error('harness reload failed');
            }
            await sleep(750);
          }
          firstCombo = false;
          await cdp.evaluate(`(() => { const dark = ${theme === 'dark'}; document.documentElement.classList.toggle('dark', dark); document.documentElement.classList.toggle('light', !dark); document.documentElement.dataset.theme = dark ? 'dark' : 'light'; document.documentElement.dataset.bloraColorScheme = dark ? 'dark' : 'light'; })()`);
          await sleep(550);
          for (const cfg of ACTIVE_CASES) {
            say(`CASE start ${cfg.id} @${viewport.width} ${theme}`);
            await cdp.evaluate(`window.__audit.cleanup()`);
            say(`CASE cleanup ${cfg.id}`);
            await sleep(180);
            const result = await runCase(cdp, cfg, viewport, theme);
            results.push({ viewport: `${viewport.width}x${viewport.height}`, theme, ...result });
            say(`PASS ${cfg.id} @${viewport.width} ${theme} :: radius=${result.surface.radiusText} alpha=${result.surface.backgroundAlpha.toFixed(2)} lens=${result.surface.backdrop}`);
          }
        }
      }

      // Dynamic lifecycle: repeated confirm open/close + Escape/focus restore + stacked dialog.
      say('STEP lifecycle');
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await cdp.evaluate(`document.documentElement.classList.remove('dark'); document.documentElement.dataset.theme = 'light'; document.documentElement.dataset.bloraColorScheme = 'light';`);
      await sleep(500);
      const baseline = await cdp.evaluate(`window.__audit.lensCount()`);
      say(`STEP lifecycle baseline=${baseline}`);
      for (let i = 0; i < 3; i++) {
        await cdp.evaluate(`(() => { window.__audit.confirmResult = undefined; window.__audit.confirmPromise = Dialog.confirm('重复开关', '生命周期验证').then(v => { window.__audit.confirmResult = v; return v; }); return true; })()`);
        await cdp.wait(`!!document.querySelector('blora-dialog[open] [data-dialog-confirm]')`, `repeat confirm ${i}`);
        await cdp.evaluate(`document.querySelector('blora-dialog[open] [data-dialog-confirm]').focus()`);
        await cdp.key('Escape');
        await cdp.wait(`!document.querySelector('blora-dialog[open]')`, `repeat confirm closed ${i}`);
        await sleep(320);
        assert.equal(await cdp.evaluate(`window.__audit.confirmResult`), false, 'Escape must resolve confirm false');
        assert.equal(await cdp.evaluate(`window.__audit.lensCount()`), baseline, 'repeat confirm lens cleanup');
      }
      say('PASS lifecycle repeat confirm + Escape + lens cleanup');

      await cdp.evaluate(`document.getElementById('sessionSummaryModal').show()`);
      await cdp.wait(`!!document.querySelector('#sessionSummaryModal[open]')`, 'stack base open');
      await sleep(350);
      say('STEP stack base open');
      const stackedBase = await cdp.evaluate(`window.__audit.lensCount()`);
      await cdp.evaluate(`(() => { window.__audit.confirmPromise = Dialog.confirm('叠加确认', '在已有对话框上打开确认框。'); return true; })()`);
      await cdp.wait(`!!document.querySelector('blora-dialog[open] [data-dialog-confirm]')`, 'stack top open');
      await sleep(350);
      const stackedInfo = await cdp.evaluate(`(() => {
        const open = [...document.querySelectorAll('blora-dialog[open]')];
        return { count: open.length, lenses: window.__audit.lensCount(), dialogs: open.map(d => { const legacy = d.querySelector(':scope > .modal-content'); const surface = legacy || d.shadowRoot?.querySelector('[part="panel"]'); const masks = [...(d.shadowRoot?.querySelectorAll('.blora-dialog__mask, .blora-dialog__backdrop, [part="backdrop"]') || [])].map(el => getComputedStyle(el).backdropFilter || getComputedStyle(el).webkitBackdropFilter || 'none'); return { id: d.id || '(confirm)', backdrop: getComputedStyle(surface).backdropFilter, alpha: getComputedStyle(surface).backgroundColor, masks }; }) };
      })()`);
      assert.equal(stackedInfo.count, 2, 'stacked dialogs should both stay open');
      assert.ok(stackedInfo.lenses >= stackedBase + 1, 'stacked top dialog should register its lens');
      assert.ok(stackedInfo.dialogs.every(d => /url\(/.test(d.backdrop)), 'stacked dialogs should both keep glass lens');
      assert.ok(stackedInfo.dialogs.every(d => d.masks.length > 0 && d.masks.every(v => v === 'none')), 'stacked dialog scrims must not blur');
      await cdp.screenshot('stacked-confirm-over-dialog.png');
      await cdp.click('blora-dialog[open] [data-dialog-confirm]');
      await cdp.wait(`document.querySelectorAll('blora-dialog[open]').length === 1`, 'stack top closed');
      assert.ok(await cdp.evaluate(`document.getElementById('sessionSummaryModal').hasAttribute('open')`), 'base dialog should remain open');
      await sleep(350);
      await cdp.evaluate(`document.getElementById('sessionSummaryModal').close()`);
      await cdp.wait(`!document.querySelector('blora-dialog[open]')`, 'stack base closed');
      await sleep(400);
      assert.equal(await cdp.evaluate(`window.__audit.lensCount()`), baseline, 'stacked dialogs must release all lenses');
      say('PASS stacked dialogs + non-blurred scrim + lens cleanup');

      // Page error gate.
      assert.deepEqual(cdp.errors, [], `page errors: ${cdp.errors.join(' | ')}`);
      say(`PASS zero page errors (${cdp.errors.length})`);
      fs.writeFileSync(path.join(OUT, 'dialog-audit-results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), viewports: ['1440x900', '390x844'], themes: ['light', 'dark'], cases: ACTIVE_CASES.map(c => c.id), results, stacked: stackedInfo, apiRequests }, null, 2));
      fs.writeFileSync(path.join(OUT, 'dialog-audit.log'), log.join('\n') + '\n');
      say(`PASS dialog glass audit: ${results.length} case runs`);
    } finally {
      cdp.ws.close();
      await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
    }
  } finally {
    try { chrome.kill('SIGTERM'); } catch (_) {}
    server.close();
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) { /* Chrome may still release its profile. */ }
  }
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
